import { describe, expect, test } from 'bun:test';
import { BunServices } from '@effect/platform-bun';
import {
  ConfigProvider,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  type Scope,
} from 'effect';
import { stateAt, StateStore } from '../src/state.ts';

const run = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

const storeIn = (environment: Readonly<Record<string, string>>) =>
  StateStore.layer.pipe(
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown(environment)),
    ),
  );

describe('StateStore', () => {
  test('reads a file an earlier version wrote with $schema, and writes it back without', () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const xdg = yield* fs.makeTempDirectoryScoped();
        const file = path.join(xdg, 'github-to-msgvault', 'state.json');
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(
          file,
          '{\n  "$schema": "https://jasonkuhrt.me/schemas/github-to-msgvault/state.json",\n  "lastSuccessfulSyncStartedAt": "2026-12-06T12:00:00.000Z"\n}\n',
        );
        const at = DateTime.makeUnsafe('2026-12-06T12:00:00Z');
        yield* Effect.gen(function* () {
          const store = yield* StateStore;
          const read = yield* store.read;
          expect(read).toEqual(Option.some(stateAt(at)));
          yield* store.write(stateAt(DateTime.add(at, { hours: 1 })));
        }).pipe(
          Effect.provide(
            storeIn({ HOME: '/nonexistent', XDG_STATE_HOME: xdg }),
          ),
        );
        const written = yield* fs.readFileString(file);
        expect(written).toBe(
          '{\n  "lastSuccessfulSyncStartedAt": "2026-12-06T13:00:00.000Z"\n}\n',
        );
      }),
    ));

  test('without XDG_STATE_HOME, the file is under ~/.local/state', () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        yield* StateStore.use((store) =>
          store.write(stateAt(DateTime.makeUnsafe('2026-12-06T12:00:00Z'))),
        ).pipe(Effect.provide(storeIn({ HOME: home })));
        const exists = yield* fs.exists(
          path.join(
            home,
            '.local',
            'state',
            'github-to-msgvault',
            'state.json',
          ),
        );
        expect(exists).toBe(true);
      }),
    ));
});
