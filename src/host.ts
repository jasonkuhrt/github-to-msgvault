import { Context, Layer, Option } from 'effect';

/**
 * @description Facts about the machine and the running process that installing
 * a scheduled sync needs, read once when the layer is built.
 */
export class Host extends Context.Service<
  Host,
  {
    /**
     * @description Node's name for the OS: `darwin` on macOS, `linux`, `win32`.
     */
    readonly platform: string;
    /**
     * @description The user id, which names launchd's per-user domain; none on
     * Windows.
     */
    readonly uid: Option.Option<number>;
    /**
     * @description The absolute path of the Bun binary running this process.
     */
    readonly execPath: string;
    /**
     * @description Where `command` resolves on `path`, the way a shell would.
     */
    readonly which: (command: string, path: string) => Option.Option<string>;
  }
>()('@jasonkuhrt/github-to-msgvault/host') {
  static readonly layer = Layer.sync(Host, () =>
    Host.of({
      platform: process.platform,
      uid: Option.fromUndefinedOr(process.getuid?.()),
      execPath: process.execPath,
      which: (command, path) =>
        Option.fromNullOr(Bun.which(command, { PATH: path })),
    }),
  );
}
