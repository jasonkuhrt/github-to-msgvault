import {
  Config,
  Context,
  type DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
} from 'effect';

/**
 * @description What a sync remembers between runs. A file written by an earlier
 * version also carries a `$schema` key, which decoding drops.
 */
export const State = Schema.Struct({
  lastSuccessfulSyncStartedAt: Schema.DateTimeUtcFromString.annotate({
    description:
      'When the last sync that imported every thread without a failure started; the next sync asks GitHub for threads updated since then, less a small overlap.',
  }),
});
export type State = typeof State.Type;

const StateJson = Schema.fromJsonString(State, { space: 2 });

/**
 * @description `XDG_STATE_HOME` when it is an absolute path, else
 * `~/.local/state`.
 */
export const stateDirectory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const configured = yield* Config.option(Config.String('XDG_STATE_HOME'));
  if (Option.isSome(configured) && path.isAbsolute(configured.value))
    return configured.value;
  const home = yield* Config.String('HOME');
  return path.join(home, '.local', 'state');
});

export class StateError extends Schema.TaggedError<
  StateError,
  { readonly brand: unique symbol }
>()('StateError', { message: Schema.String }) {}

/**
 * @description The state file, `$XDG_STATE_HOME/github-to-msgvault/state.json`;
 * with `XDG_STATE_HOME` unset, empty or relative, `~/.local/state` stands in
 * for it, as the XDG Base Directory spec says.
 */
export class StateStore extends Context.Service<
  StateStore,
  {
    readonly read: Effect.Effect<Option.Option<State>, StateError>;
    readonly write: (state: State) => Effect.Effect<void, StateError>;
  }
>()('@jasonkuhrt/github-to-msgvault/state/StateStore') {
  static readonly layer = Layer.effect(
    StateStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateHome = yield* stateDirectory.pipe(
        Effect.mapError(() => StateError.make({ message: 'HOME is not set' })),
      );
      const file = path.join(stateHome, 'github-to-msgvault', 'state.json');
      const failed =
        (action: string) => (cause: { readonly message: string }) =>
          StateError.make({
            message: `cannot ${action} ${file}: ${cause.message}`,
          });
      const read = Effect.gen(function* () {
        if (!(yield* fs.exists(file))) return Option.none<State>();
        const text = yield* fs.readFileString(file);
        const state = yield* Schema.decodeEffect(StateJson)(text);
        return Option.some(state);
      }).pipe(Effect.mapError(failed('read')));
      const write = Effect.fnUntraced(
        function* (state: State) {
          const text = yield* Schema.encodeEffect(StateJson)(state);
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(`${file}.staging`, `${text}\n`);
          yield* fs.rename(`${file}.staging`, file);
        },
        Effect.mapError(failed('write')),
      );
      return StateStore.of({ read, write });
    }),
  );
}

export const stateAt = (startedAt: DateTime.Utc): State => ({
  lastSuccessfulSyncStartedAt: startedAt,
});
