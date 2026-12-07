import { BunRuntime } from '@effect/platform-bun';
import {
  Cause,
  Console,
  Effect,
  Logger,
  Option,
  Predicate,
  Runtime,
} from 'effect';

/**
 * @description The text of an expected failure: its `message` when it has one.
 */
const messageOf = (error: unknown) =>
  Predicate.hasProperty(error, 'message') && Predicate.isString(error.message)
    ? Option.some(error.message)
    : Option.none();

/**
 * @description Runs a program as the process. stdout carries the CLI's output,
 * so every log line and the report of an uncaught failure go to stderr. An
 * expected failure with a message (a bad flag, a refused token, an unsupported
 * platform) is reported as one `error:` line; a defect gets Effect's full
 * report. A failure marked as already reported (`Runtime.errorReported`) is not
 * reported again. Exit codes and teardown are `BunRuntime.runMain`'s.
 */
export const runMain = <A, E>(program: Effect.Effect<A, E>): void => {
  BunRuntime.runMain(
    program.pipe(
      Effect.tapCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        const error = Cause.squash(cause);
        if (!Runtime.getErrorReported(error)) return Effect.void;
        const message = messageOf(error);
        return Cause.hasFails(cause) &&
          !Cause.hasDies(cause) &&
          Option.isSome(message)
          ? Console.error(`error: ${message.value}`)
          : Effect.logError(cause);
      }),
      Effect.provideService(Logger.LogToStderr, true),
    ),
    { disableErrorReporting: true },
  );
};
