import { describe, expect, test } from 'bun:test';
import {
  DateTime,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
  String,
} from 'effect';
import { TestClock } from 'effect/testing';
import { GitHub } from '../src/github.ts';
import { Msgvault, MAX_REQUEST_BYTES } from '../src/msgvault.ts';
import { parseEvery, parseSince } from '../src/since.ts';
import { fetchThread } from '../src/thread.ts';
import {
  decodeJson,
  fakeHttp,
  githubLayer,
  notification,
  TOKEN,
} from './support.ts';

const Ok = Schema.Struct({ ok: Schema.Boolean });

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe('GitHub', () => {
  test('a rate limit that frees later than the run will wait stops it after one request', () =>
    run(
      Effect.gen(function* () {
        const http = fakeHttp(() => ({
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': '3600',
          },
        }));
        // The test clock starts at the epoch, so the limit frees an hour later.
        const error = yield* GitHub.use((github) =>
          github.get('/user', Ok),
        ).pipe(
          Effect.provide([githubLayer(http.layer), TestClock.layer()]),
          Effect.flip,
        );
        expect(error._tag).toBe('GitHubRateLimited');
        expect(error.message).not.toContain(TOKEN);
        expect(http.calls.length).toBe(1);
      }),
    ));

  test('a short secondary-limit wait is honored once, then the request goes through', () =>
    run(
      Effect.gen(function* () {
        let calls = 0;
        const http = fakeHttp(() =>
          ++calls === 1
            ? { status: 429, headers: { 'retry-after': '30' } }
            : { body: { ok: true } },
        );
        const result = yield* Effect.gen(function* () {
          const fiber = yield* GitHub.use((github) =>
            github.get('/user', Ok),
          ).pipe(Effect.forkChild);
          yield* TestClock.adjust('30 seconds');
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide([githubLayer(http.layer), TestClock.layer()]));
        expect(result).toEqual({ ok: true });
        expect(http.calls.length).toBe(2);
      }),
    ));

  test('a subject GitHub no longer shows becomes a title-only thread, not a failure', () =>
    run(
      Effect.gen(function* () {
        const http = fakeHttp(() => ({ status: 404 }));
        const content = yield* fetchThread(
          notification({ type: 'Release', path: 'releases/9' }),
          DateTime.makeUnsafe('2026-12-01T00:00:00Z'),
        ).pipe(Effect.provide(githubLayer(http.layer)));
        expect(content).toEqual({
          _tag: 'TitleOnly',
          unavailable: 'GET /repos/acme/widgets/releases/9: HTTP 404',
        });
      }),
    ));
});

const request = {
  source: {
    identifier: 'github',
    display_name: 'GitHub',
    account_email: 'me@example.com',
  },
  message: {
    external_id: 'issue-1',
    message_type: 'github_issue',
    conversation: { external_id: 'acme/widgets#1', title: 'T' },
    sender: { name: 'alice', url: 'https://github.com/alice', id: 'alice' },
    title: 'T',
    url: 'https://github.com/acme/widgets/issues/1',
    sent_at: '2026-12-01T00:00:00Z',
    body_markdown: 'Body',
    metadata: { repository: 'acme/widgets' },
  },
};

const importOnce = (
  http: ReturnType<typeof fakeHttp>,
  message: typeof request = request,
) =>
  Msgvault.use((msgvault) => msgvault.importMessage(message)).pipe(
    Effect.provide(
      Msgvault.layer('http://127.0.0.1:8377').pipe(Layer.provide(http.layer)),
    ),
  );

describe('Msgvault', () => {
  test('posts the message as JSON to the import endpoint without a credential', () =>
    run(
      Effect.gen(function* () {
        const http = fakeHttp(() => ({
          status: 201,
          body: { status: 'created' },
        }));
        const status = yield* importOnce(http);
        expect(status).toBe('created');
        const [call] = http.calls;
        expect(call?.method).toBe('POST');
        expect(call?.url.href).toBe(
          'http://127.0.0.1:8377/api/v1/import/message',
        );
        expect(call?.headers['authorization']).toBeUndefined();
        const sent = yield* decodeJson(call?.body ?? '');
        expect(sent).toEqual(request);
      }),
    ));

  test('waits out another operation holding the write gate', () =>
    run(
      Effect.gen(function* () {
        let calls = 0;
        const http = fakeHttp(() =>
          ++calls === 1
            ? {
                status: 503,
                body: {
                  error: 'operation_in_progress',
                  message: 'sync running',
                },
              }
            : { status: 200, body: { status: 'updated' } },
        );
        const status = yield* Effect.gen(function* () {
          const fiber = yield* importOnce(http).pipe(Effect.forkChild);
          yield* TestClock.adjust('5 seconds');
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer()));
        expect(status).toBe('updated');
        expect(calls).toBe(2);
      }),
    ));

  test('a validation refusal fails the message; a server failure stops the run', () =>
    run(
      Effect.gen(function* () {
        const rejected = yield* importOnce(
          fakeHttp(() => ({
            status: 422,
            body: {
              error: 'validation_failed',
              message: 'message.url must be an absolute URL',
            },
          })),
        ).pipe(Effect.flip);
        expect(rejected._tag).toBe('MsgvaultRejected');
        expect(rejected.message).toBe(
          'issue-1: msgvault HTTP 422: message.url must be an absolute URL',
        );
        const down = yield* importOnce(fakeHttp(() => ({ status: 500 }))).pipe(
          Effect.flip,
        );
        expect(down._tag).toBe('MsgvaultUnavailable');
      }),
    ));

  test('a request over the daemon cap fails before it is sent', () =>
    run(
      Effect.gen(function* () {
        const http = fakeHttp(() => ({
          status: 201,
          body: { status: 'created' },
        }));
        const error = yield* importOnce(http, {
          ...request,
          message: {
            ...request.message,
            body_markdown: String.repeat(MAX_REQUEST_BYTES)('x'),
          },
        }).pipe(Effect.flip);
        expect(error._tag).toBe('MsgvaultRejected');
        expect(http.calls).toEqual([]);
      }),
    ));
});

describe('parseSince', () => {
  const now = DateTime.makeUnsafe('2026-12-06T12:00:00Z');
  test('ages and ISO times', () => {
    const iso = (input: string) =>
      Option.map(parseSince(input, now), DateTime.formatIso);
    expect(iso('30d')).toEqual(Option.some('2026-11-06T12:00:00.000Z'));
    expect(iso('90m')).toEqual(Option.some('2026-12-06T10:30:00.000Z'));
    expect(iso('2026-11-01')).toEqual(Option.some('2026-11-01T00:00:00.000Z'));
    expect(iso('2026-11-01T09:00:00-05:00')).toEqual(
      Option.some('2026-11-01T14:00:00.000Z'),
    );
    expect(iso('yesterday')).toEqual(Option.none());
  });
});

describe('parseEvery', () => {
  test('an age of at least one minute', () => {
    const minutes = (input: string) =>
      Option.map(parseEvery(input), Duration.toMinutes);
    expect(minutes('15m')).toEqual(Option.some(15));
    expect(minutes('1h')).toEqual(Option.some(60));
    expect(minutes('1d')).toEqual(Option.some(1440));
    expect(minutes('2w')).toEqual(Option.some(20_160));
    expect(minutes('0m')).toEqual(Option.none());
    expect(minutes('30s')).toEqual(Option.none());
    expect(minutes('2026-11-01')).toEqual(Option.none());
  });
});
