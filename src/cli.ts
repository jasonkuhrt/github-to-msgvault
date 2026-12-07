import { BunHttpClient, BunServices } from '@effect/platform-bun';
import { Array, Console, Effect, Layer, Option } from 'effect';
import { Command, Flag } from 'effect/cli';
import packageJson from '../package.json' with { type: 'json' };
import { GitHub, GitHubToken } from './github.ts';
import { Host } from './host.ts';
import { installAgent, loadedJob, uninstallAgent } from './launchd.ts';
import { DEFAULT_MSGVAULT_URL, Msgvault } from './msgvault.ts';
import { runMain } from './run-main.ts';
import {
  DEFAULT_EVERY,
  requireLaunchd,
  SCHEDULE_LABEL,
  scheduleAgent,
  scheduleEnvironment,
  schedulePlist,
  syncArguments,
} from './schedule.ts';
import { parseEvery } from './since.ts';
import { StateStore } from './state.ts';
import {
  failureCount,
  formatPlan,
  formatSummary,
  InvalidOptions,
  parseExclusions,
  SyncIncomplete,
  sync,
} from './sync.ts';

export const VERSION = packageJson.version;

const excludeFlag = Flag.String('exclude').pipe(
  Flag.withDescription(
    'Skip every thread in this account or org (<owner>) or repository (<owner>/<repo>); repeatable. Such a thread is never fetched beyond the notification list.',
  ),
  Flag.atLeast(0),
);

const accountEmailDescription =
  "Your address; msgvault's identity for the source, and the sender address of your own messages.";

const msgvaultUrlDescription = `The msgvault daemon's base URL. Default ${DEFAULT_MSGVAULT_URL}.`;

const syncCommand = Command.make(
  'sync',
  {
    since: Flag.String('since').pipe(
      Flag.withDescription(
        'Read threads updated since this ISO date-time or age (30d, 12h, 90m, 2w). Default: the last successful sync, else 30d.',
      ),
      Flag.optional,
    ),
    exclude: excludeFlag,
    accountEmail: Flag.String('account-email').pipe(
      Flag.withDescription(
        `${accountEmailDescription} Required unless --dry-run.`,
      ),
      Flag.optional,
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDescription(
        'Fetch and print what would be imported; write neither msgvault nor state.',
      ),
      Flag.withDefault(false),
    ),
    msgvaultUrl: Flag.String('msgvault-url').pipe(
      Flag.withDescription(msgvaultUrlDescription),
      Flag.withDefault(DEFAULT_MSGVAULT_URL),
    ),
  },
  Effect.fnUntraced(function* (options) {
    const report = yield* sync({
      since: options.since,
      exclude: options.exclude,
      accountEmail: options.accountEmail,
      dryRun: options.dryRun,
    }).pipe(
      Effect.provide([
        GitHub.layer.pipe(Layer.provide(GitHubToken.layer)),
        Msgvault.layer(options.msgvaultUrl),
        StateStore.layer,
      ]),
    );
    if (report.dryRun) yield* Console.log(formatPlan(report));
    yield* Console.log(formatSummary(report));
    const failures = failureCount(report);
    if (failures > 0) return yield* SyncIncomplete.make({ failures });
  }),
).pipe(
  Command.withDescription(
    'Import GitHub notification threads into msgvault, one message per event. Read-only on GitHub.',
  ),
);

const installCommand = Command.make(
  'install',
  {
    exclude: excludeFlag,
    accountEmail: Flag.String('account-email').pipe(
      Flag.withDescription(accountEmailDescription),
    ),
    msgvaultUrl: Flag.String('msgvault-url').pipe(
      Flag.withDescription(msgvaultUrlDescription),
      Flag.optional,
    ),
    every: Flag.String('every').pipe(
      Flag.withDescription(
        `How often the sync runs: an age of at least 1m (15m, 1h, 1d). Default ${DEFAULT_EVERY}.`,
      ),
      Flag.withDefault(DEFAULT_EVERY),
    ),
  },
  Effect.fnUntraced(function* (options) {
    yield* requireLaunchd;
    yield* parseExclusions(options.exclude);
    const every = parseEvery(options.every);
    if (Option.isNone(every))
      return yield* InvalidOptions.make({
        message: `--every ${options.every} is not an age of at least 1m, like 15m, 1h or 1d`,
      });
    const scheduleOptions = {
      exclude: options.exclude,
      accountEmail: options.accountEmail,
      msgvaultUrl: options.msgvaultUrl,
      every: every.value,
    };
    const environment = yield* scheduleEnvironment;
    const plist = yield* schedulePlist;
    const result = yield* installAgent(
      scheduleAgent(environment, scheduleOptions),
      plist,
    );
    yield* Console.log(
      `${result.replaced ? 'Reinstalled' : 'Installed'} ${result.plist}, running \`${Array.join(syncArguments(scheduleOptions), ' ')}\` every ${options.every}; launchd ${result.job === null ? "doesn't list it yet" : 'lists it'}. Logs in ~/Library/Logs/github-to-msgvault.`,
    );
  }),
).pipe(
  Command.withDescription(
    'Install the scheduled sync with these flags, or replace the one installed',
  ),
);

const uninstallCommand = Command.make(
  'uninstall',
  {},
  Effect.fnUntraced(function* () {
    yield* requireLaunchd;
    const plist = yield* schedulePlist;
    const result = yield* uninstallAgent(SCHEDULE_LABEL, plist);
    yield* Console.log(
      `${result.wasLoaded ? 'Booted out' : "Wasn't loaded"}; plist ${result.removedPlist ? 'removed' : 'was absent'}. State and logs stay.`,
    );
  }),
).pipe(Command.withDescription('Remove the scheduled sync'));

const statusCommand = Command.make(
  'status',
  {},
  Effect.fnUntraced(function* () {
    yield* requireLaunchd;
    const job = yield* loadedJob(SCHEDULE_LABEL);
    yield* Console.log(
      job === null
        ? 'Not loaded.'
        : `Loaded: state ${job.state ?? '?'}, every ${job.runIntervalSeconds ?? '?'} s, runs ${job.runs ?? '?'}, last exit ${job.lastExitCode ?? '?'}`,
    );
  }),
).pipe(Command.withDescription("launchd's view of the scheduled sync"));

const scheduleCommand = Command.make('schedule').pipe(
  Command.withDescription(
    'Run sync on a schedule with launchd (macOS): install, uninstall, status',
  ),
  Command.withSubcommands([installCommand, uninstallCommand, statusCommand]),
);

export const command = Command.make('github-to-msgvault').pipe(
  Command.withDescription(
    'Archive GitHub notification threads into a local msgvault through its message-import endpoint.',
  ),
  Command.withSubcommands([syncCommand, scheduleCommand]),
);

export const runCli = () => {
  Command.run(command, { version: VERSION }).pipe(
    Effect.provide([BunServices.layer, BunHttpClient.layer, Host.layer]),
    runMain,
  );
};
