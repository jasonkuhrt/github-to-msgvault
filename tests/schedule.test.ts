import { describe, expect, test } from 'bun:test';
import { BunServices } from '@effect/platform-bun';
import { Array, ConfigProvider, Duration, Effect, Layer, Option } from 'effect';
import { Host } from '../src/host.ts';
import { renderPlist } from '../src/launchd.ts';
import {
  requireLaunchd,
  SCHEDULE_LABEL,
  scheduleAgent,
  scheduleEnvironment,
} from '../src/schedule.ts';

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const environment = {
  bun: '/opt/homebrew/bin/bun',
  packageDirectory: '/pkg',
  home: '/Users/me',
  path: '/opt/homebrew/bin:/usr/bin:/bin',
  xdgStateHome: Option.none(),
};

const host = (overrides: Partial<Host['Service']> = {}) =>
  Layer.succeed(
    Host,
    Host.of({
      platform: 'darwin',
      uid: Option.some(501),
      execPath: '/versions/1.4.5/bin/bun',
      which: () => Option.none(),
      ...overrides,
    }),
  );

describe('schedule install', () => {
  test('the plist runs sync with the flags given, every interval, with the installing PATH', () => {
    const plist = renderPlist(
      scheduleAgent(environment, {
        exclude: ['globex', 'acme/secret'],
        accountEmail: 'you@example.com',
        msgvaultUrl: Option.some('http://127.0.0.1:9000'),
        every: Duration.minutes(30),
      }),
    );
    expect(plist).toContain(
      Array.join(
        [
          '    <key>Label</key>',
          `    <string>${SCHEDULE_LABEL}</string>`,
          '    <key>ProgramArguments</key>',
          '    <array>',
          '        <string>/opt/homebrew/bin/bun</string>',
          '        <string>/pkg/src/bin/github-to-msgvault.ts</string>',
          '        <string>sync</string>',
          '        <string>--exclude</string>',
          '        <string>globex</string>',
          '        <string>--exclude</string>',
          '        <string>acme/secret</string>',
          '        <string>--account-email</string>',
          '        <string>you@example.com</string>',
          '        <string>--msgvault-url</string>',
          '        <string>http://127.0.0.1:9000</string>',
          '    </array>',
        ],
        '\n',
      ),
    );
    expect(plist).toContain(
      Array.join(
        [
          '    <key>EnvironmentVariables</key>',
          '    <dict>',
          '        <key>HOME</key>',
          '        <string>/Users/me</string>',
          '        <key>PATH</key>',
          '        <string>/opt/homebrew/bin:/usr/bin:/bin</string>',
          '    </dict>',
          '    <key>StartInterval</key>',
          '    <integer>1800</integer>',
        ],
        '\n',
      ),
    );
    expect(plist).toContain(
      '<string>/Users/me/Library/Logs/github-to-msgvault/sync.log</string>',
    );
  });

  test('no --msgvault-url means the plist passes none, and XDG_STATE_HOME is carried when set', () => {
    const plist = renderPlist(
      scheduleAgent(
        { ...environment, xdgStateHome: Option.some('/Users/me/state') },
        {
          exclude: [],
          accountEmail: 'you@example.com',
          msgvaultUrl: Option.none(),
          every: Duration.minutes(15),
        },
      ),
    );
    expect(plist).not.toContain('--msgvault-url');
    expect(plist).not.toContain('--exclude');
    expect(plist).toContain(
      '        <key>XDG_STATE_HOME</key>\n        <string>/Users/me/state</string>',
    );
    expect(plist).toContain('<integer>900</integer>');
  });

  test('bun is the one on the installing PATH, else the running binary', () =>
    run(
      Effect.gen(function* () {
        const config = ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            HOME: '/Users/me',
            PATH: '/shims:/usr/bin',
            XDG_STATE_HOME: 'relative/is/ignored',
          }),
        );
        const onPath = yield* scheduleEnvironment.pipe(
          Effect.provide([
            host({
              which: (command, path) =>
                command === 'bun' && path === '/shims:/usr/bin'
                  ? Option.some('/shims/bun')
                  : Option.none(),
            }),
            config,
            BunServices.layer,
          ]),
        );
        expect(onPath.bun).toBe('/shims/bun');
        expect(onPath.path).toBe('/shims:/usr/bin');
        expect(onPath.xdgStateHome).toEqual(Option.none());
        const fallback = yield* scheduleEnvironment.pipe(
          Effect.provide([host(), config, BunServices.layer]),
        );
        expect(fallback.bun).toBe('/versions/1.4.5/bin/bun');
      }),
    ));

  test('off macOS, schedule fails with one line pointing at cron', () =>
    run(
      Effect.gen(function* () {
        const error = yield* requireLaunchd.pipe(
          Effect.provide(host({ platform: 'linux' })),
          Effect.flip,
        );
        expect(error._tag).toBe('ScheduleUnsupported');
        expect(error.message).toBe(
          "schedule needs macOS's launchd and this is linux; run `github-to-msgvault sync` from cron instead (see the README)",
        );
      }),
    ));
});
