import { describe, expect, test } from 'bun:test';
import { Array, DateTime, Effect, Option, Order, String } from 'effect';
import { type ImportRequest, MsgvaultRejected } from '../src/msgvault.ts';
import { stateAt } from '../src/state.ts';
import { failureCount, formatSummary, sync } from '../src/sync.ts';
import {
  type Call,
  encodeJson,
  fakeHttp,
  githubLayer,
  memoryState,
  notification,
  type Reply,
  recordingMsgvault,
  TOKEN,
  user,
} from './support.ts';

const threads = [
  notification({ id: 'n1', type: 'Issue', path: 'issues/7' }),
  notification({ id: 'n2', type: 'Release', path: 'releases/55' }),
  notification({
    id: 'n3',
    type: 'Issue',
    owner: 'globex',
    repo: 'secret',
    path: 'issues/1',
    title: 'Private thread',
  }),
  notification({ id: 'n4', type: 'Issue', path: 'issues/8', title: 'Broken' }),
];

const github = (options: { readonly brokenIssue?: boolean } = {}) =>
  fakeHttp((call: Call): Reply => {
    const path = call.url.pathname;
    if (path === '/user') return { body: { login: 'Bob' } };
    if (path === '/notifications') {
      // Two pages, so the Link header is followed.
      return call.url.searchParams.get('page') === '2'
        ? { body: Array.drop(threads, 2) }
        : {
            body: Array.take(threads, 2),
            headers: {
              link: '<https://api.github.com/notifications?all=true&page=2>; rel="next"',
            },
          };
    }
    if (path === '/repos/acme/widgets/issues/7')
      return {
        body: {
          id: 100,
          number: 7,
          title: 'Widgets break',
          body: 'Steps',
          user: user('alice'),
          html_url: 'https://github.com/acme/widgets/issues/7',
          created_at: '2025-01-01T00:00:00Z',
          state: 'open',
        },
      };
    if (path === '/repos/acme/widgets/issues/7/comments')
      return {
        body: [
          {
            id: 200,
            body: 'Same',
            user: user('bob'),
            html_url:
              'https://github.com/acme/widgets/issues/7#issuecomment-200',
            created_at: '2026-12-05T00:00:00Z',
            updated_at: '2026-12-05T00:00:00Z',
          },
        ],
      };
    if (path === '/repos/acme/widgets/issues/7/events') return { body: [] };
    if (path === '/repos/acme/widgets/releases/55')
      return {
        body: {
          id: 55,
          tag_name: 'v1',
          name: 'v1',
          body: 'notes',
          author: user('bot'),
          html_url: 'https://github.com/acme/widgets/releases/tag/v1',
          created_at: '2026-12-05T00:00:00Z',
          published_at: '2026-12-05T00:00:00Z',
          prerelease: false,
        },
      };
    if (String.startsWith('/repos/acme/widgets/issues/8')(path))
      return options.brokenIssue === true
        ? { status: 502 }
        : path === '/repos/acme/widgets/issues/8'
          ? {
              body: {
                id: 101,
                number: 8,
                title: 'Broken',
                body: null,
                user: user('alice'),
                html_url: 'https://github.com/acme/widgets/issues/8',
                created_at: '2025-01-01T00:00:00Z',
                state: 'open',
              },
            }
          : { body: [] };
    return { status: 404 };
  });

/**
 * @description Threads import concurrently, so the order is not fixed.
 */
const importedIds = (imported: ReadonlyArray<ImportRequest>) =>
  Array.sort(
    Array.map(imported, (r) => r.message.external_id),
    Order.String,
  );

const sinceOf = (calls: ReadonlyArray<Call>) =>
  Array.findFirst(calls, (call) => call.url.pathname === '/notifications').pipe(
    Option.flatMap((call) =>
      Option.fromNullishOr(call.url.searchParams.get('since')),
    ),
    Option.getOrElse(() => ''),
  );

const epoch = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso));

const options = {
  since: Option.none(),
  exclude: ['Globex'],
  accountEmail: Option.some('me@example.com'),
  dryRun: false,
};

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe('sync', () => {
  test("an excluded owner's thread is never fetched nor imported", () =>
    run(
      Effect.gen(function* () {
        const http = github();
        const msgvault = recordingMsgvault();
        const state = memoryState();
        const report = yield* sync(options).pipe(
          Effect.provide([
            githubLayer(http.layer),
            msgvault.layer,
            state.layer,
          ]),
        );
        expect(report.seen).toBe(4);
        expect(report.excluded).toBe(1);
        expect(
          Array.filter(http.calls, (call) =>
            String.includes('globex')(call.url.pathname),
          ),
        ).toEqual([]);
        // The token's owner (bob) is marked as the sender by email.
        const senders = Array.map(msgvault.imported, (r) => [
          r.message.external_id,
          r.message.sender.email,
        ]);
        expect(senders).toContainEqual(['issuecomment-200', 'me@example.com']);
        expect(senders).toContainEqual(['issue-100', undefined]);
        const imported = yield* encodeJson(msgvault.imported);
        expect(imported).not.toContain('globex');
        expect(importedIds(msgvault.imported)).toEqual([
          'issue-100',
          'issue-101',
          'issuecomment-200',
          'release-55',
        ]);
        // Read-only on GitHub: every request is a GET, carrying the token.
        expect(Array.every(http.calls, (call) => call.method === 'GET')).toBe(
          true,
        );
        expect(http.calls[0]?.headers['authorization']).toBe(`Bearer ${TOKEN}`);
        expect(formatSummary(report)).not.toContain(TOKEN);
      }),
    ));

  test('a first sync reads 30 days; a successful one records its start and the next reads from there less the overlap', () =>
    run(
      Effect.gen(function* () {
        const state = memoryState();
        const first = github();
        const report = yield* sync(options).pipe(
          Effect.provide([
            githubLayer(first.layer),
            recordingMsgvault().layer,
            state.layer,
          ]),
        );
        const firstSince = sinceOf(first.calls);
        expect(
          Math.round(
            (DateTime.toEpochMillis(report.startedAt) - epoch(firstSince)) /
              86_400_000,
          ),
        ).toBe(30);
        expect(report.stateAdvanced).toBe(true);
        expect(state.box.state).toEqual(Option.some(stateAt(report.startedAt)));

        const second = github();
        yield* sync(options).pipe(
          Effect.provide([
            githubLayer(second.layer),
            recordingMsgvault().layer,
            state.layer,
          ]),
        );
        const secondSince = sinceOf(second.calls);
        expect(
          DateTime.toEpochMillis(report.startedAt) - epoch(secondSince),
        ).toBeGreaterThanOrEqual(10 * 60_000);
        expect(
          DateTime.toEpochMillis(report.startedAt) - epoch(secondSince),
        ).toBeLessThan(10 * 60_000 + 1000);
      }),
    ));

  test('a failed thread is reported, the others still import, and state stays put', () =>
    run(
      Effect.gen(function* () {
        const msgvault = recordingMsgvault();
        const state = memoryState();
        const report = yield* sync(options).pipe(
          Effect.provide([
            githubLayer(github({ brokenIssue: true }).layer),
            msgvault.layer,
            state.layer,
          ]),
        );
        expect(failureCount(report)).toBe(1);
        expect(formatSummary(report)).toContain(
          'acme/widgets#8: GET /repos/acme/widgets/issues/8',
        );
        expect(importedIds(msgvault.imported)).toEqual([
          'issue-100',
          'issuecomment-200',
          'release-55',
        ]);
        expect(report.stateAdvanced).toBe(false);
        expect(state.box.writes).toBe(0);
      }),
    ));

  test('a message msgvault rejects fails only itself', () =>
    run(
      Effect.gen(function* () {
        const rejecting = recordingMsgvault((request) =>
          request.message.external_id === 'issuecomment-200'
            ? Effect.fail(
                MsgvaultRejected.make({
                  message: 'issuecomment-200: msgvault HTTP 422',
                }),
              )
            : undefined,
        );
        const state = memoryState();
        const report = yield* sync(options).pipe(
          Effect.provide([
            githubLayer(github().layer),
            rejecting.layer,
            state.layer,
          ]),
        );
        expect(failureCount(report)).toBe(1);
        expect(rejecting.imported.length).toBe(3);
        expect(state.box.writes).toBe(0);
      }),
    ));

  test('a dry run imports nothing and leaves state alone', () =>
    run(
      Effect.gen(function* () {
        const msgvault = recordingMsgvault();
        const state = memoryState(
          Option.some(stateAt(DateTime.makeUnsafe('2026-12-01T00:00:00Z'))),
        );
        const report = yield* sync({
          ...options,
          accountEmail: Option.none(),
          dryRun: true,
        }).pipe(
          Effect.provide([
            githubLayer(github().layer),
            msgvault.layer,
            state.layer,
          ]),
        );
        expect(msgvault.imported).toEqual([]);
        expect(state.box.writes).toBe(0);
        expect(Array.flatMap(report.threads, (t) => t.messages).length).toBe(4);
      }),
    ));

  test('--exclude <owner>/<repo> skips that repository alone, matched on the listed repository or the subject URL', () =>
    run(
      Effect.gen(function* () {
        const listedElsewhere = notification({
          id: 'n3',
          type: 'Issue',
          repo: 'widgets',
          path: 'issues/9',
        });
        const notifications = [
          notification({ id: 'n1', type: 'Issue', repo: 'widgets' }),
          notification({ id: 'n2', type: 'Issue', repo: 'gadgets' }),
          // Listed under acme/widgets, but its subject is in acme/gadgets.
          {
            ...listedElsewhere,
            subject: {
              ...listedElsewhere.subject,
              url: 'https://api.github.com/repos/acme/gadgets/issues/9',
            },
          },
        ];
        const http = fakeHttp((call: Call): Reply => {
          if (call.url.pathname === '/user') return { body: { login: 'Bob' } };
          if (call.url.pathname === '/notifications')
            return { body: notifications };
          return { status: 404 };
        });
        const report = yield* sync({
          ...options,
          exclude: ['ACME/Gadgets'],
          dryRun: true,
        }).pipe(
          Effect.provide([
            githubLayer(http.layer),
            recordingMsgvault().layer,
            memoryState().layer,
          ]),
        );
        expect(report.excluded).toBe(2);
        expect(Array.map(report.threads, (thread) => thread.label)).toEqual([
          'acme/widgets#7',
        ]);
        expect(
          Array.filter(http.calls, (call) =>
            String.includes('gadgets')(call.url.pathname),
          ),
        ).toEqual([]);
        expect(formatSummary(report)).toContain('2 skipped by --exclude');
      }),
    ));

  test('an --exclude that is neither <owner> nor <owner>/<repo> fails before GitHub is read', () =>
    run(
      Effect.gen(function* () {
        const http = github();
        const error = yield* sync({
          ...options,
          exclude: ['acme/widgets/x'],
        }).pipe(
          Effect.provide([
            githubLayer(http.layer),
            recordingMsgvault().layer,
            memoryState().layer,
          ]),
          Effect.flip,
        );
        expect(error._tag).toBe('InvalidOptions');
        expect(error.message).toBe(
          '--exclude acme/widgets/x is neither <owner> nor <owner>/<repo>',
        );
        expect(http.calls).toEqual([]);
      }),
    ));

  test('an import needs --account-email', () =>
    run(
      Effect.gen(function* () {
        const result = yield* sync({
          ...options,
          accountEmail: Option.none(),
        }).pipe(
          Effect.provide([
            githubLayer(github().layer),
            recordingMsgvault().layer,
            memoryState().layer,
          ]),
          Effect.flip,
        );
        expect(result._tag).toBe('InvalidOptions');
      }),
    ));
});
