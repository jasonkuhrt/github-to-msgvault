import {
  Array,
  Effect,
  FileSystem,
  Option,
  Path,
  pipe,
  Record,
  Schema,
  Stream,
  String,
} from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { Host } from './host.ts';

/**
 * @description A per-user LaunchAgent that runs one command every so often: its
 * plist, and installing, removing and reading it through launchctl in the
 * `gui/<uid>` domain.
 */

export interface LaunchAgent {
  readonly label: string;
  readonly programArguments: ReadonlyArray<string>;
  readonly workingDirectory: string;
  readonly environment: Readonly<Record<string, string>>;
  /**
   * @description launchd runs the command every this many seconds, and once
   * when the agent loads. Its Background process class throttles the job.
   */
  readonly intervalSeconds: number;
  readonly stdoutLog: string;
  readonly stderrLog: string;
}

export class LaunchdError extends Schema.TaggedError<
  LaunchdError,
  { readonly brand: unique symbol }
>()('LaunchdError', {
  message: Schema.String,
}) {}

export const LAUNCHCTL = '/bin/launchctl';
export const PLUTIL = '/usr/bin/plutil';

export const plistPath = (home: string, label: string) =>
  `${home}/Library/LaunchAgents/${label}.plist`;

const xml = (value: string) =>
  pipe(
    value,
    String.replaceAll('&', '&amp;'),
    String.replaceAll('<', '&lt;'),
    String.replaceAll('>', '&gt;'),
    String.replaceAll('"', '&quot;'),
  );

export const renderPlist = (agent: LaunchAgent) => {
  const string = (value: string) => `<string>${xml(value)}</string>`;
  return Array.join(
    [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
      `<plist version="1.0">`,
      `<dict>`,
      `    <key>Label</key>`,
      `    ${string(agent.label)}`,
      `    <key>ProgramArguments</key>`,
      `    <array>`,
      ...Array.map(
        agent.programArguments,
        (argument) => `        ${string(argument)}`,
      ),
      `    </array>`,
      `    <key>WorkingDirectory</key>`,
      `    ${string(agent.workingDirectory)}`,
      `    <key>EnvironmentVariables</key>`,
      `    <dict>`,
      ...Array.flatMap(Record.toEntries(agent.environment), ([key, value]) => [
        `        <key>${xml(key)}</key>`,
        `        ${string(value)}`,
      ]),
      `    </dict>`,
      `    <key>StartInterval</key>`,
      `    <integer>${agent.intervalSeconds}</integer>`,
      `    <key>RunAtLoad</key>`,
      `    <true/>`,
      `    <key>ProcessType</key>`,
      `    ${string('Background')}`,
      `    <key>StandardOutPath</key>`,
      `    ${string(agent.stdoutLog)}`,
      `    <key>StandardErrorPath</key>`,
      `    ${string(agent.stderrLog)}`,
      `</dict>`,
      `</plist>`,
      ``,
    ],
    '\n',
  );
};

export interface LaunchdJob {
  readonly state: string | null;
  readonly pid: number | null;
  readonly runs: number | null;
  readonly lastExitCode: string | null;
  readonly runIntervalSeconds: number | null;
}

// `launchctl print` indents the job's own fields with one tab; nested sections use more.
export const parseLaunchctlPrint = (output: string): LaunchdJob => {
  const field = (name: string) => {
    const value = new RegExp(`^\\t${name} = (.+)$`, 'mu').exec(output)?.[1];
    return value === undefined ? null : String.trim(value);
  };
  const integer = (value: string | null) =>
    value !== null && /^\d+$/u.test(value) ? Number(value) : null;
  return {
    state: field('state'),
    pid: integer(field('pid')),
    runs: integer(field('runs')),
    lastExitCode: field('last exit code'),
    runIntervalSeconds: integer(
      Option.getOrNull(
        Option.map(
          Option.fromNullOr(field('run interval')),
          String.replace(/ seconds$/u, ''),
        ),
      ),
    ),
  };
};

// launchctl exits 113 when the domain holds no such service.
const NOT_FOUND = 113;

const exec = (tool: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(
        ChildProcess.make(tool, args, {
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      );
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [
          handle.exitCode,
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
        ],
        { concurrency: 'unbounded' },
      );
      return { exitCode: Number(exitCode), stdout, stderr };
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: '15 seconds',
      orElse: () =>
        Effect.fail(
          LaunchdError.make({ message: `${tool} ${args[0]} timed out` }),
        ),
    }),
    Effect.mapError((error) =>
      error.pipe(Schema.is(LaunchdError))
        ? error
        : LaunchdError.make({
            message: `${tool} ${args[0]}: ${error.toString()}`,
          }),
    ),
  );

const reason = (output: {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}) =>
  pipe(
    String.split(output.stderr, '\n'),
    Array.map(String.trim),
    Array.findFirst(String.isNonEmpty),
    Option.getOrElse(() => `exit ${output.exitCode}`),
  );

const target = Effect.fnUntraced(function* (label: string) {
  const { uid } = yield* Host;
  if (Option.isNone(uid))
    return yield* LaunchdError.make({
      message: "cannot determine the user id for launchd's gui domain",
    });
  return {
    domain: `gui/${uid.value}`,
    target: `gui/${uid.value}/${label}`,
  };
});

/**
 * @description launchd's view of the job, or null when it isn't loaded.
 */
export const loadedJob = Effect.fnUntraced(function* (label: string) {
  const { target: service } = yield* target(label);
  const output = yield* exec(LAUNCHCTL, ['print', service]);
  if (output.exitCode === 0) return parseLaunchctlPrint(output.stdout);
  if (output.exitCode === NOT_FOUND) return null;
  return yield* LaunchdError.make({
    message: `launchctl print: ${reason(output)}`,
  });
});

const succeeded =
  (label: string) =>
  (output: {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  }) =>
    output.exitCode === 0
      ? Effect.void
      : Effect.fail(
          LaunchdError.make({ message: `${label} failed: ${reason(output)}` }),
        );

// bootout returns before launchd finishes tearing the job down.
const awaitUnloaded = Effect.fnUntraced(function* (label: string) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((yield* loadedJob(label)) === null) return;
    yield* Effect.sleep('250 millis');
  }
  return yield* LaunchdError.make({
    message: `${label} is still loaded 5 s after bootout`,
  });
});

/**
 * @description Writes the plist, lints it, and (re)bootstraps the job. A job
 * already loaded under the same label is booted out first, so a reinstall
 * replaces it in place.
 */
export const installAgent = Effect.fnUntraced(function* (
  agent: LaunchAgent,
  plist: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const io = (cause: unknown) =>
    LaunchdError.make({ message: globalThis.String(cause) });
  const { domain, target: service } = yield* target(agent.label);
  yield* fs
    .makeDirectory(path.dirname(agent.stdoutLog), { recursive: true })
    .pipe(Effect.mapError(io));
  yield* fs
    .makeDirectory(path.dirname(plist), { recursive: true })
    .pipe(Effect.mapError(io));
  const staging = `${plist}.staging`;
  yield* fs
    .writeFileString(staging, renderPlist(agent))
    .pipe(Effect.mapError(io));
  const lint = yield* exec(PLUTIL, ['-lint', staging]);
  if (lint.exitCode !== 0) {
    yield* fs.remove(staging).pipe(Effect.ignore);
    return yield* LaunchdError.make({
      message: `generated plist is invalid: ${String.trim(lint.stdout)}`,
    });
  }
  yield* fs.rename(staging, plist).pipe(Effect.mapError(io));
  const replaced = (yield* loadedJob(agent.label)) !== null;
  if (replaced) {
    yield* exec(LAUNCHCTL, ['bootout', service]).pipe(
      Effect.flatMap(succeeded('launchctl bootout')),
    );
    yield* awaitUnloaded(agent.label);
  }
  yield* exec(LAUNCHCTL, ['bootstrap', domain, plist]).pipe(
    Effect.flatMap(succeeded('launchctl bootstrap')),
  );
  return { plist, replaced, job: yield* loadedJob(agent.label) };
});

/**
 * @description Boots the job out and removes its plist; logs and data stay.
 */
export const uninstallAgent = Effect.fnUntraced(function* (
  label: string,
  plist: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { target: service } = yield* target(label);
  const wasLoaded = (yield* loadedJob(label)) !== null;
  if (wasLoaded) {
    yield* exec(LAUNCHCTL, ['bootout', service]).pipe(
      Effect.flatMap(succeeded('launchctl bootout')),
    );
    yield* awaitUnloaded(label);
  }
  const io = (cause: unknown) =>
    LaunchdError.make({ message: globalThis.String(cause) });
  const removedPlist = yield* fs.exists(plist).pipe(Effect.mapError(io));
  if (removedPlist) yield* fs.remove(plist).pipe(Effect.mapError(io));
  return { plist, wasLoaded, removedPlist };
});
