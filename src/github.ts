import {
  Array,
  Clock,
  Config,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  Stream,
  String,
  pipe,
} from 'effect';
import {
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from 'effect/http';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { GraphErrors } from './github-schema.ts';

export const GITHUB_API = 'https://api.github.com';

/**
 * @description The longest a request waits on GitHub's rate limit before the
 * run stops instead.
 */
export const RATE_LIMIT_MAX_WAIT = Duration.minutes(2);

export class GitHubAuthError extends Schema.TaggedError<
  GitHubAuthError,
  { readonly brand: unique symbol }
>()('GitHubAuthError', { message: Schema.String }) {}

/**
 * @description GitHub refused a request for its rate limit and the wait is
 * longer than the run will hold; the run stops instead of retrying.
 */
export class GitHubRateLimited extends Schema.TaggedError<
  GitHubRateLimited,
  { readonly brand: unique symbol }
>()('GitHubRateLimited', { message: Schema.String }) {}

/**
 * @description One request failed. `unavailable` is a subject GitHub won't show
 * (deleted, moved, or forbidden to this token), which a retry won't change.
 */
export class GitHubError extends Schema.TaggedError<
  GitHubError,
  { readonly brand: unique symbol }
>()('GitHubError', {
  reason: Schema.Literals(['unavailable', 'http', 'transport', 'decode']),
  message: Schema.String,
}) {}

export type GitHubFailure = GitHubError | GitHubRateLimited | GitHubAuthError;

/**
 * @description Where the token came from, named in an error when GitHub refuses
 * it.
 */
export type TokenSource = 'GH_TOKEN' | 'GITHUB_TOKEN' | '`gh auth token`';

export interface Token {
  readonly value: Redacted.Redacted<string>;
  readonly source: TokenSource;
}

/**
 * @description The environment variables a token is read from, in order, before
 * falling back to `gh auth token`. gh reads the same two, in the same order.
 */
export const TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;

const tokenFromEnvironment = Effect.gen(function* () {
  for (const name of TOKEN_VARIABLES) {
    const value = yield* Config.option(Config.Redacted(name));
    if (Option.isSome(value) && String.trim(Redacted.value(value.value)) !== '')
      return Option.some<Token>({
        value: Redacted.make(String.trim(Redacted.value(value.value))),
        source: name,
      });
  }
  return Option.none<Token>();
});

/**
 * @description The token GitHub requests carry: `GH_TOKEN`, else
 * `GITHUB_TOKEN`, else `gh auth token` (gh keeps it in the OS keychain), read
 * once per run. It is never printed.
 */
export class GitHubToken extends Context.Service<
  GitHubToken,
  { readonly get: Effect.Effect<Token, GitHubAuthError> }
>()('@jasonkuhrt/github-to-msgvault/github/GitHubToken') {
  static readonly layer = Layer.effect(
    GitHubToken,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const failed = GitHubAuthError.make({
        message:
          'no GitHub token: set GH_TOKEN or GITHUB_TOKEN, or sign in with `gh auth login` (gh must be on PATH)',
      });
      const environment = yield* tokenFromEnvironment.pipe(
        Effect.mapError(() => failed),
      );
      if (Option.isSome(environment))
        return GitHubToken.of({ get: Effect.succeed(environment.value) });
      const read = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make('gh', ['auth', 'token'], {
              stdin: 'ignore',
              stdout: 'pipe',
              stderr: 'pipe',
            }),
          );
          const [exitCode, stdout] = yield* Effect.all(
            [
              handle.exitCode,
              Stream.mkString(Stream.decodeText(handle.stdout)),
              Stream.runDrain(handle.stderr),
            ],
            { concurrency: 'unbounded' },
          );
          const token = String.trim(stdout);
          if (Number(exitCode) !== 0 || token === '') return yield* failed;
          return {
            value: Redacted.make(token),
            source: '`gh auth token`',
          } satisfies Token;
        }),
      ).pipe(Effect.mapError(() => failed));
      return GitHubToken.of({ get: yield* Effect.cached(read) });
    }),
  );
}

/**
 * @description The URL a `Link` header names as `rel="next"`, if any.
 */
export const nextLink = (link: string | undefined): Option.Option<string> =>
  pipe(
    Option.fromNullishOr(link),
    Option.flatMap((value) =>
      Array.findFirst(String.split(value, ','), (part) =>
        String.includes('rel="next"')(part),
      ),
    ),
    Option.flatMap((part) =>
      Option.fromNullishOr(/<([^>]+)>/u.exec(part)?.[1]),
    ),
  );

const header = (
  response: HttpClientResponse.HttpClientResponse,
  name: string,
) => response.headers[name];

/**
 * @description How long GitHub asks a refused request to wait, or none when the
 * refusal is not a rate limit. A secondary limit names `retry-after`; the
 * primary limit sends `x-ratelimit-remaining: 0` and its reset time.
 */
export const rateLimitWait = (
  response: HttpClientResponse.HttpClientResponse,
  nowMillis: number,
): Option.Option<Duration.Duration> => {
  if (response.status !== 403 && response.status !== 429) return Option.none();
  const retryAfter = header(response, 'retry-after');
  if (retryAfter !== undefined && /^\d+$/u.test(retryAfter))
    return Option.some(Duration.seconds(Number(retryAfter)));
  if (header(response, 'x-ratelimit-remaining') !== '0') {
    // A 429 without either header is still a rate limit; GitHub's guidance is
    // to wait at least a minute.
    return response.status === 429
      ? Option.some(Duration.minutes(1))
      : Option.none();
  }
  const reset = header(response, 'x-ratelimit-reset');
  const resetMillis =
    reset !== undefined && /^\d+$/u.test(reset) ? Number(reset) * 1000 : NaN;
  return Option.some(
    Number.isFinite(resetMillis)
      ? Duration.millis(Math.max(0, resetMillis - nowMillis) + 1000)
      : Duration.minutes(1),
  );
};

/**
 * @description GitHub's REST and GraphQL APIs, read-only: this service sends
 * GETs and GraphQL queries, never a mutation. Every reply is decoded with the
 * schema the caller passes.
 */
export class GitHub extends Context.Service<
  GitHub,
  {
    /**
     * @description One GET of `path` (absolute URL or API path).
     */
    readonly get: <A>(
      path: string,
      schema: Schema.Decoder<A>,
      params?: Readonly<Record<string, string>>,
    ) => Effect.Effect<A, GitHubFailure>;
    /**
     * @description Every page of a list endpoint, following `Link` headers.
     */
    readonly getAll: <A>(
      path: string,
      item: Schema.Decoder<A>,
      params?: Readonly<Record<string, string>>,
    ) => Effect.Effect<ReadonlyArray<A>, GitHubFailure>;
    readonly graphql: <A>(
      query: string,
      variables: Readonly<Record<string, unknown>>,
      schema: Schema.Decoder<A>,
    ) => Effect.Effect<A, GitHubFailure>;
  }
>()('@jasonkuhrt/github-to-msgvault/github') {
  static readonly layer = Layer.effect(
    GitHub,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const token = yield* GitHubToken;

      const send = Effect.fnUntraced(function* (
        request: HttpClientRequest.HttpClientRequest,
        label: string,
      ) {
        const secret = yield* token.get;
        const authorized = request.pipe(
          HttpClientRequest.bearerToken(Redacted.value(secret.value)),
          HttpClientRequest.setHeaders({
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': 'github-to-msgvault',
          }),
        );
        for (let attempt = 0; ; attempt++) {
          const response = yield* http.execute(authorized).pipe(
            Effect.timeout('30 seconds'),
            Effect.mapError(() =>
              GitHubError.make({
                reason: 'transport',
                message: `${label}: no answer from GitHub`,
              }),
            ),
          );
          const now = yield* Clock.currentTimeMillis;
          const wait = rateLimitWait(response, now);
          if (Option.isNone(wait)) {
            if (response.status === 401)
              return yield* GitHubAuthError.make({
                message: `GitHub rejected the token from ${secret.source} (401)`,
              });
            return response;
          }
          if (
            attempt > 0 ||
            Duration.isGreaterThan(wait.value, RATE_LIMIT_MAX_WAIT)
          )
            return yield* GitHubRateLimited.make({
              message: `GitHub's rate limit refused ${label}; it frees in ${Duration.format(wait.value)}`,
            });
          yield* Effect.logWarning(
            `GitHub rate limit: waiting ${Duration.format(wait.value)} before retrying ${label}`,
          );
          yield* Effect.sleep(wait.value);
        }
      });

      /**
       * @description The JSON body of a successful reply; a refusal becomes the
       * error it means.
       */
      const body = Effect.fnUntraced(function* (
        response: HttpClientResponse.HttpClientResponse,
        label: string,
      ) {
        if (
          response.status === 403 ||
          response.status === 404 ||
          response.status === 410 ||
          response.status === 451
        )
          return yield* GitHubError.make({
            reason: 'unavailable',
            message: `${label}: HTTP ${response.status}`,
          });
        if (response.status < 200 || response.status >= 300)
          return yield* GitHubError.make({
            reason: 'http',
            message: `${label}: HTTP ${response.status}`,
          });
        const json: unknown = yield* response.json.pipe(
          Effect.mapError(() =>
            GitHubError.make({
              reason: 'decode',
              message: `${label}: reply is not JSON`,
            }),
          ),
        );
        return json;
      });

      const decode = <A>(
        json: unknown,
        schema: Schema.Decoder<A>,
        label: string,
      ) =>
        Schema.decodeUnknownEffect(schema)(json).pipe(
          Effect.mapError((error) =>
            GitHubError.make({
              reason: 'decode',
              message: `${label}: unexpected reply (${error.message})`,
            }),
          ),
        );

      const url = (path: string) =>
        String.startsWith('https://')(path) ? path : `${GITHUB_API}${path}`;
      const labelOf = (path: string) =>
        String.replace(
          GITHUB_API,
          '',
        )(Array.headNonEmpty(String.split(path, '?')));

      const get = Effect.fnUntraced(function* <A>(
        path: string,
        schema: Schema.Decoder<A>,
        params: Readonly<Record<string, string>> = {},
      ) {
        const label = `GET ${labelOf(path)}`;
        const response = yield* send(
          HttpClientRequest.get(url(path)).pipe(
            HttpClientRequest.setUrlParams(params),
          ),
          label,
        );
        const json = yield* body(response, label);
        return yield* decode(json, schema, label);
      });

      const getAll = Effect.fnUntraced(function* <A>(
        path: string,
        item: Schema.Decoder<A>,
        params: Readonly<Record<string, string>> = {},
      ) {
        const page = Schema.Array(item);
        const label = `GET ${labelOf(path)}`;
        const items: Array<A> = [];
        // Only the first request takes `params`; GitHub's `next` links carry
        // them on.
        let request = HttpClientRequest.get(url(path)).pipe(
          HttpClientRequest.setUrlParams({ per_page: '100', ...params }),
        );
        for (;;) {
          const response = yield* send(request, label);
          const json = yield* body(response, label);
          const decoded = yield* decode(json, page, label);
          items.push(...decoded);
          const next = nextLink(header(response, 'link'));
          if (Option.isNone(next)) return items;
          request = HttpClientRequest.get(next.value);
        }
      });

      const graphql = Effect.fnUntraced(function* <A>(
        query: string,
        variables: Readonly<Record<string, unknown>>,
        schema: Schema.Decoder<A>,
      ) {
        const label = 'POST /graphql';
        const response = yield* send(
          HttpClientRequest.post(`${GITHUB_API}/graphql`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ query, variables }),
          ),
          label,
        );
        const json = yield* body(response, label);
        const reply = yield* decode(json, GraphErrors, label);
        const errors = reply.errors ?? [];
        const messages = Array.join(
          Array.map(errors, (error) => error.message),
          '; ',
        );
        if (Array.some(errors, (error) => error.type === 'RATE_LIMITED'))
          return yield* GitHubRateLimited.make({
            message: "GitHub's GraphQL rate limit refused a query",
          });
        if (Array.some(errors, (error) => error.type === 'NOT_FOUND'))
          return yield* GitHubError.make({
            reason: 'unavailable',
            message: `${label}: ${messages}`,
          });
        if (errors.length > 0)
          return yield* GitHubError.make({
            reason: 'http',
            message: `${label}: ${messages}`,
          });
        return yield* decode(json, schema, label);
      });

      return GitHub.of({ get, getAll, graphql });
    }),
  );
}
