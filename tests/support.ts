import { Effect, Layer, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import type { Notification } from '../src/github-schema.ts';
import { GitHub, GitHubToken } from '../src/github.ts';
import {
  type ImportRequest,
  type ImportStatus,
  Msgvault,
  type MsgvaultRejected,
} from '../src/msgvault.ts';
import { type State, StateStore } from '../src/state.ts';

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
export const encodeJson = Schema.encodeEffect(UnknownJson);
export const decodeJson = Schema.decodeEffect(UnknownJson);

export interface Call {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * @description An HttpClient that answers every request with `handler` and
 * records each call.
 */
export const fakeHttp = (handler: (call: Call) => Reply) => {
  const calls: Array<Call> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const body =
        request.body._tag === 'Uint8Array'
          ? new TextDecoder().decode(request.body.body)
          : '';
      const call = {
        method: request.method,
        url,
        headers: request.headers,
        body,
      };
      calls.push(call);
      const reply = handler(call);
      return encodeJson(reply.body ?? {}).pipe(
        Effect.orDie,
        Effect.map((text) =>
          HttpClientResponse.fromWeb(
            request,
            new Response(text, {
              status: reply.status ?? 200,
              headers: { 'content-type': 'application/json', ...reply.headers },
            }),
          ),
        ),
      );
    }),
  );
  return { calls, layer };
};

export const TOKEN = 'ghp_test-token-never-printed';

export const githubLayer = (http: Layer.Layer<HttpClient.HttpClient>) =>
  GitHub.layer.pipe(
    Layer.provide([
      http,
      Layer.succeed(
        GitHubToken,
        GitHubToken.of({
          get: Effect.succeed({
            value: Redacted.make(TOKEN),
            source: 'GH_TOKEN',
          }),
        }),
      ),
    ]),
  );

/**
 * @description A msgvault that records each import and answers `created` the
 * first time an external id is seen, `updated` after.
 */
export const recordingMsgvault = (
  answer?: (
    request: ImportRequest,
  ) => Effect.Effect<ImportStatus, MsgvaultRejected> | undefined,
) => {
  const imported: Array<ImportRequest> = [];
  const seen = new Set<string>();
  const layer = Layer.succeed(
    Msgvault,
    Msgvault.of({
      importMessage: Effect.fnUntraced(function* (request: ImportRequest) {
        const custom = answer?.(request);
        if (custom !== undefined) return yield* custom;
        imported.push(request);
        const id = request.message.external_id;
        const status: ImportStatus = seen.has(id) ? 'updated' : 'created';
        seen.add(id);
        return status;
      }),
    }),
  );
  return { imported, layer };
};

export const memoryState = (initial: Option.Option<State> = Option.none()) => {
  const box = { state: initial, writes: 0 };
  const layer = Layer.succeed(
    StateStore,
    StateStore.of({
      read: Effect.sync(() => box.state),
      write: Effect.fnUntraced(function* (state: State) {
        yield* Effect.sync(() => {
          box.state = Option.some(state);
          box.writes++;
        });
      }),
    }),
  );
  return { box, layer };
};

const API = 'https://api.github.com';

export const notification = (overrides: {
  readonly id?: string;
  readonly type: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly path?: string | null;
  readonly title?: string;
  readonly updatedAt?: string;
}): Notification => {
  const owner = overrides.owner ?? 'acme';
  const repo = overrides.repo ?? 'widgets';
  return {
    id: overrides.id ?? '1',
    reason: 'subscribed',
    updated_at: overrides.updatedAt ?? '2026-12-05T12:00:00Z',
    subject: {
      title: overrides.title ?? 'A thread',
      url:
        overrides.path === null
          ? null
          : `${API}/repos/${owner}/${repo}/${overrides.path ?? 'issues/7'}`,
      type: overrides.type,
    },
    repository: {
      full_name: `${owner}/${repo}`,
      name: repo,
      html_url: `https://github.com/${owner}/${repo}`,
      owner: { login: owner },
    },
  };
};

export const user = (login: string) => ({
  login,
  html_url: `https://github.com/${login}`,
});
