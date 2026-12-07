import { describe, expect, test } from 'bun:test';
import { ConfigProvider, Effect, Layer, PlatformError, Redacted } from 'effect';
import { ChildProcessSpawner } from 'effect/process';
import { GitHubToken } from '../src/github.ts';

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

/**
 * @description A spawner that counts spawns and fails each, as a missing `gh`
 * does.
 */
const ghMissing = () => {
  const box = { spawns: 0 };
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.suspend(() => {
        box.spawns++;
        return Effect.fail(
          PlatformError.badArgument({
            module: 'ChildProcess',
            method: 'spawn',
            description: 'gh: not found',
          }),
        );
      }),
    ),
  );
  return { box, layer };
};

const tokenWith = (
  environment: Readonly<Record<string, string>>,
  gh: ReturnType<typeof ghMissing>,
) =>
  GitHubToken.use((token) => token.get).pipe(
    Effect.provide(
      GitHubToken.layer.pipe(
        Layer.provide([
          gh.layer,
          ConfigProvider.layer(ConfigProvider.fromUnknown(environment)),
        ]),
      ),
    ),
  );

describe('GitHubToken', () => {
  test('GH_TOKEN wins over GITHUB_TOKEN, and neither runs gh', () =>
    run(
      Effect.gen(function* () {
        const gh = ghMissing();
        const token = yield* tokenWith(
          { GH_TOKEN: 'from-gh-token', GITHUB_TOKEN: 'from-github-token' },
          gh,
        );
        expect(Redacted.value(token.value)).toBe('from-gh-token');
        expect(token.source).toBe('GH_TOKEN');
        expect(gh.box.spawns).toBe(0);
      }),
    ));

  test('GITHUB_TOKEN is read when GH_TOKEN is unset or blank', () =>
    run(
      Effect.gen(function* () {
        const gh = ghMissing();
        const token = yield* tokenWith(
          { GH_TOKEN: '  ', GITHUB_TOKEN: 'from-github-token' },
          gh,
        );
        expect(Redacted.value(token.value)).toBe('from-github-token');
        expect(token.source).toBe('GITHUB_TOKEN');
        expect(gh.box.spawns).toBe(0);
      }),
    ));

  test('with neither set, gh is asked, and its failure names every route', () =>
    run(
      Effect.gen(function* () {
        const gh = ghMissing();
        const error = yield* tokenWith({}, gh).pipe(Effect.flip);
        expect(gh.box.spawns).toBe(1);
        expect(error._tag).toBe('GitHubAuthError');
        expect(error.message).toBe(
          'no GitHub token: set GH_TOKEN or GITHUB_TOKEN, or sign in with `gh auth login` (gh must be on PATH)',
        );
      }),
    ));
});
