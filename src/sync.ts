import {
  Array,
  DateTime,
  Duration,
  Effect,
  Option,
  pipe,
  Runtime,
  Schema,
  String,
} from 'effect';
import { type Exclusion, excludes, parseExclusion } from './exclude.ts';
import { Notification, Viewer } from './github-schema.ts';
import { GitHub } from './github.ts';
import { messagesFor } from './messages.ts';
import { type ImportRequest, Msgvault } from './msgvault.ts';
import { parseSince } from './since.ts';
import { stateAt, StateStore } from './state.ts';
import { fetchThread, isoSeconds, subjectOf } from './thread.ts';

/**
 * @description How far before the last successful sync's start the next one
 * asks GitHub for threads, so a thread updated while that sync ran is still
 * seen.
 */
export const OVERLAP = Duration.minutes(10);

/**
 * @description The window a first sync, with no state and no `--since`, reads.
 */
export const FIRST_SYNC_DAYS = 30;

/**
 * @description Threads fetched and imported at once. GitHub asks clients to
 * keep concurrent requests low to stay under its secondary rate limit.
 */
const CONCURRENCY = 4;

export class InvalidOptions extends Schema.TaggedError<
  InvalidOptions,
  { readonly brand: unique symbol }
>()('InvalidOptions', { message: Schema.String }) {}

/**
 * @description The run finished, but some threads or messages failed; the
 * summary already named them, so the process only exits non-zero.
 */
export class SyncIncomplete extends Schema.TaggedError<
  SyncIncomplete,
  { readonly brand: unique symbol }
>()('SyncIncomplete', { failures: Schema.Int }) {
  override readonly [Runtime.errorReported] = false;
}

export interface SyncOptions {
  readonly since: Option.Option<string>;
  /**
   * @description `--exclude` values: `<owner>` or `<owner>/<repo>`.
   */
  readonly exclude: ReadonlyArray<string>;
  readonly accountEmail: Option.Option<string>;
  readonly dryRun: boolean;
}

export interface ThreadReport {
  readonly label: string;
  readonly messages: ReadonlyArray<ImportRequest>;
  readonly created: number;
  readonly updated: number;
  readonly unavailable: boolean;
  readonly failures: ReadonlyArray<string>;
}

export interface SyncReport {
  readonly startedAt: DateTime.Utc;
  readonly since: DateTime.Utc;
  readonly dryRun: boolean;
  readonly seen: number;
  readonly excluded: number;
  readonly threads: ReadonlyArray<ThreadReport>;
  readonly stateAdvanced: boolean;
}

const threadLabel = (notification: Notification) => {
  const subject = subjectOf(notification);
  const repository = notification.repository.full_name;
  return 'number' in subject
    ? `${repository}#${subject.number}`
    : `${repository} ${notification.subject.type} "${notification.subject.title}"`;
};

/**
 * @description Every `--exclude` value parsed, or the first one that is neither
 * `<owner>` nor `<owner>/<repo>`.
 */
export const parseExclusions = Effect.fnUntraced(function* (
  inputs: ReadonlyArray<string>,
) {
  const exclusions: Array<Exclusion> = [];
  for (const input of inputs) {
    const exclusion = parseExclusion(input);
    if (Option.isNone(exclusion))
      return yield* InvalidOptions.make({
        message: `--exclude ${input} is neither <owner> nor <owner>/<repo>`,
      });
    exclusions.push(exclusion.value);
  }
  return exclusions;
});

const resolveSince = Effect.fnUntraced(function* (
  option: Option.Option<string>,
  startedAt: DateTime.Utc,
) {
  if (Option.isSome(option)) {
    const parsed = parseSince(option.value, startedAt);
    if (Option.isNone(parsed))
      return yield* InvalidOptions.make({
        message: `--since ${option.value} is neither an ISO date-time nor an age like 30d, 12h or 90m`,
      });
    return parsed.value;
  }
  const state = yield* (yield* StateStore).read;
  return Option.isSome(state)
    ? DateTime.subtractDuration(
        state.value.lastSuccessfulSyncStartedAt,
        OVERLAP,
      )
    : DateTime.subtract(startedAt, { days: FIRST_SYNC_DAYS });
});

/**
 * @description Imports every thread GitHub updated since `since`, one message
 * per event. A failed thread or message is reported and the others go on;
 * GitHub's rate limit, a token GitHub refuses, or msgvault being unreachable
 * stops the run. State advances only when nothing failed.
 */
export const sync = Effect.fnUntraced(function* (options: SyncOptions) {
  const startedAt = yield* DateTime.now;
  const exclusions = yield* parseExclusions(options.exclude);
  const since = yield* resolveSince(options.since, startedAt);
  const accountEmail = Option.getOrElse(options.accountEmail, () => '');
  if (!options.dryRun && accountEmail === '')
    return yield* InvalidOptions.make({
      message: '--account-email is required unless --dry-run',
    });
  const github = yield* GitHub;
  const msgvault = yield* Msgvault;
  const viewer = yield* github.get('/user', Viewer);
  const notifications = yield* github.getAll('/notifications', Notification, {
    all: 'true',
    since: isoSeconds(since),
    per_page: '50',
  });
  const isExcluded = excludes(exclusions);
  const excluded = Array.filter(notifications, isExcluded);
  const kept = Array.filter(notifications, (n) => !isExcluded(n));

  const thread = (notification: Notification) =>
    Effect.gen(function* () {
      const label = threadLabel(notification);
      const content = yield* fetchThread(notification, since);
      const messages = messagesFor(
        { notification, since, accountEmail, viewer: viewer.login },
        content,
      );
      const report = {
        label,
        messages,
        created: 0,
        updated: 0,
        unavailable:
          content._tag === 'TitleOnly' && content.unavailable !== null,
        failures: [] as Array<string>,
      };
      if (options.dryRun) return report;
      for (const message of messages) {
        const status = yield* msgvault
          .importMessage(message)
          .pipe(Effect.catchTag('MsgvaultRejected', Effect.succeed));
        if (status === 'created') report.created++;
        else if (status === 'updated') report.updated++;
        else report.failures.push(status.message);
      }
      return report;
    }).pipe(
      Effect.catchTag('GitHubError', (error) =>
        Effect.succeed({
          label: threadLabel(notification),
          messages: [],
          created: 0,
          updated: 0,
          unavailable: false,
          failures: [error.message],
        } satisfies ThreadReport),
      ),
    );

  const threads = yield* Effect.forEach(kept, thread, {
    concurrency: CONCURRENCY,
  });
  const failed = Array.some(threads, (report) => report.failures.length > 0);
  const stateAdvanced = !options.dryRun && !failed;
  if (stateAdvanced) yield* (yield* StateStore).write(stateAt(startedAt));
  return {
    startedAt,
    since,
    dryRun: options.dryRun,
    seen: notifications.length,
    excluded: excluded.length,
    threads,
    stateAdvanced,
  } satisfies SyncReport;
});

const preview = (message: ImportRequest['message']) =>
  pipe(
    message.title ?? message.body_markdown ?? '',
    String.replaceAll('\n', ' '),
    (text) => (text.length > 72 ? `${String.slice(0, 71)(text)}…` : text),
  );

/**
 * @description The messages a dry run would import, one line each under its
 * thread.
 */
export const formatPlan = (report: SyncReport) =>
  Array.join(
    Array.flatMap(report.threads, (thread) => [
      `${thread.label}${thread.unavailable ? ' (unavailable: title only)' : ''}`,
      ...Array.map(thread.messages, ({ message }) => {
        const size =
          message.body_markdown === undefined
            ? ''
            : ` [${message.body_markdown.length} chars]`;
        return `  ${message.sent_at} ${message.message_type} ${message.external_id} @${message.sender.name}${size} ${preview(message)}`;
      }),
      ...Array.map(thread.failures, (failure) => `  FAILED ${failure}`),
    ]),
    '\n',
  );

export const formatSummary = (report: SyncReport) => {
  const count = (pick: (thread: ThreadReport) => number) =>
    Array.reduce(report.threads, 0, (total, thread) => total + pick(thread));
  const failures = Array.flatMap(report.threads, (thread) =>
    Array.map(thread.failures, (failure) => `  ${thread.label}: ${failure}`),
  );
  const unavailable = count((thread) => (thread.unavailable ? 1 : 0));
  return Array.join(
    [
      `github-to-msgvault sync${report.dryRun ? ' (dry run)' : ''} started ${DateTime.formatIso(report.startedAt)}, threads updated since ${DateTime.formatIso(report.since)}`,
      `threads: ${report.seen} seen, ${report.excluded} skipped by --exclude, ${report.threads.length} read${unavailable === 0 ? '' : ` (${unavailable} unavailable, title only)`}`,
      report.dryRun
        ? `messages: ${count((thread) => thread.messages.length)} would be imported`
        : `messages: ${count((thread) => thread.created)} created, ${count((thread) => thread.updated)} updated or unchanged`,
      `failures: ${failures.length}`,
      ...failures,
      report.dryRun
        ? 'state: unchanged (dry run)'
        : report.stateAdvanced
          ? `state: next sync reads from ${DateTime.formatIso(DateTime.subtractDuration(report.startedAt, OVERLAP))}`
          : 'state: unchanged (failures)',
    ],
    '\n',
  );
};

export const failureCount = (report: SyncReport) =>
  Array.reduce(
    report.threads,
    0,
    (total, thread) => total + thread.failures.length,
  );
