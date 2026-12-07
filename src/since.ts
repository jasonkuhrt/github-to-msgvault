import { DateTime, Duration, Option, pipe, String } from 'effect';

const UNITS = {
  m: 'minutes',
  h: 'hours',
  d: 'days',
  w: 'weeks',
} as const;

const MINUTES_PER_UNIT = { m: 1, h: 60, d: 1440, w: 10_080 } as const;

const isUnit = (unit: string): unit is keyof typeof UNITS => unit in UNITS;

/**
 * @description An age as written on the command line: a whole number and a
 * unit, `m`, `h`, `d` or `w` (`90m`, `12h`, `30d`, `2w`).
 */
const parseAge = (input: string) => {
  const age = /^(\d+)([mhdw])$/u.exec(String.trim(input));
  const amount = age?.[1];
  const unit = age?.[2];
  return amount !== undefined && unit !== undefined && isUnit(unit)
    ? Option.some({ amount: Number(amount), unit })
    : Option.none();
};

/**
 * @description `--since` as a time: an ISO date or date-time (`2026-11-01`,
 * `2026-11-01T09:00:00-05:00`), or an age before `now` (`90m`, `12h`, `30d`,
 * `2w`). A date-time without an offset is read as UTC.
 */
export const parseSince = (
  input: string,
  now: DateTime.Utc,
): Option.Option<DateTime.Utc> => {
  const age = parseAge(input);
  if (Option.isSome(age))
    return Option.some(
      DateTime.subtract(now, { [UNITS[age.value.unit]]: age.value.amount }),
    );
  const text = String.trim(input);
  if (!/^\d{4}-\d{2}-\d{2}/u.test(text)) return Option.none();
  return pipe(DateTime.make(text), Option.map(DateTime.toUtc));
};

/**
 * @description `--every` as an interval: an age of at least one minute (`15m`,
 * `1h`, `1d`).
 */
export const parseEvery = (input: string): Option.Option<Duration.Duration> =>
  pipe(
    parseAge(input),
    Option.filter(({ amount }) => amount >= 1),
    Option.map(({ amount, unit }) =>
      Duration.minutes(amount * MINUTES_PER_UNIT[unit]),
    ),
  );
