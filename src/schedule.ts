import { Array, Config, Duration, Effect, Option, Path, Schema } from 'effect';
import { Host } from './host.ts';
import { type LaunchAgent, plistPath } from './launchd.ts';

/**
 * @description The scheduled sync's launchd label. A reinstall replaces the job
 * loaded under it.
 */
export const SCHEDULE_LABEL = 'com.jasonkuhrt.github-to-msgvault.sync';

export const DEFAULT_EVERY = '15m';

/**
 * @description What the scheduled sync runs with: the `sync` flags it passes,
 * and how often it runs.
 */
export interface ScheduleOptions {
  readonly exclude: ReadonlyArray<string>;
  readonly accountEmail: string;
  readonly msgvaultUrl: Option.Option<string>;
  readonly every: Duration.Duration;
}

/**
 * @description `schedule` runs on launchd, so only on macOS.
 */
export class ScheduleUnsupported extends Schema.TaggedError<
  ScheduleUnsupported,
  { readonly brand: unique symbol }
>()('ScheduleUnsupported', { message: Schema.String }) {}

export const requireLaunchd = Effect.gen(function* () {
  const { platform } = yield* Host;
  if (platform !== 'darwin')
    return yield* ScheduleUnsupported.make({
      message: `schedule needs macOS's launchd and this is ${platform}; run \`github-to-msgvault sync\` from cron instead (see the README)`,
    });
});

/**
 * @description The `sync` command line the scheduled job runs.
 */
export const syncArguments = (options: ScheduleOptions) => [
  'sync',
  ...Array.flatMap(options.exclude, (exclusion) => ['--exclude', exclusion]),
  '--account-email',
  options.accountEmail,
  ...Option.match(options.msgvaultUrl, {
    onNone: () => [],
    onSome: (url) => ['--msgvault-url', url],
  }),
];

export interface ScheduleEnvironment {
  /**
   * @description The Bun binary the job runs.
   */
  readonly bun: string;
  /**
   * @description This package's directory.
   */
  readonly packageDirectory: string;
  readonly home: string;
  /**
   * @description The installing shell's PATH. launchd starts a job with a
   * minimal PATH, so the job carries this one, where `gh` resolves as it did at
   * install.
   */
  readonly path: string;
  /**
   * @description Carried into the job when set, so the job reads and writes the
   * same state file as a sync run by hand.
   */
  readonly xdgStateHome: Option.Option<string>;
}

/**
 * @description The LaunchAgent that runs `sync` with `options` every
 * `options.every`.
 */
export const scheduleAgent = (
  environment: ScheduleEnvironment,
  options: ScheduleOptions,
): LaunchAgent => ({
  label: SCHEDULE_LABEL,
  programArguments: [
    environment.bun,
    `${environment.packageDirectory}/src/bin/github-to-msgvault.ts`,
    ...syncArguments(options),
  ],
  workingDirectory: environment.packageDirectory,
  environment: {
    HOME: environment.home,
    PATH: environment.path,
    ...Option.match(environment.xdgStateHome, {
      onNone: () => ({}),
      onSome: (value) => ({ XDG_STATE_HOME: value }),
    }),
  },
  intervalSeconds: Math.round(Duration.toSeconds(options.every)),
  stdoutLog: `${environment.home}/Library/Logs/github-to-msgvault/sync.log`,
  stderrLog: `${environment.home}/Library/Logs/github-to-msgvault/sync.error.log`,
});

/**
 * @description The installing host's facts for the job. Bun is the one the
 * installing shell's PATH resolves, since a version manager's or Homebrew's
 * `bun` on PATH survives an upgrade where the versioned binary running this
 * process may not; the running binary stands in when PATH has no `bun`.
 */
export const scheduleEnvironment = Effect.gen(function* () {
  const host = yield* Host;
  const path = yield* Path.Path;
  const home = yield* Config.String('HOME');
  const shellPath = yield* Config.String('PATH');
  const xdgStateHome = yield* Config.option(Config.String('XDG_STATE_HOME'));
  const packageUrl = yield* path.fromFileUrl(new URL('..', import.meta.url));
  const packageDirectory = path.resolve(packageUrl);
  return {
    bun: Option.getOrElse(host.which('bun', shellPath), () => host.execPath),
    packageDirectory,
    home,
    path: shellPath,
    xdgStateHome: Option.filter(xdgStateHome, path.isAbsolute),
  } satisfies ScheduleEnvironment;
});

export const schedulePlist = Effect.map(Config.String('HOME'), (home) =>
  plistPath(home, SCHEDULE_LABEL),
);
