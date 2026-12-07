# github-to-msgvault

Archives your GitHub notification threads into your local
[msgvault](https://msgvault.io), one message per event, through msgvault's
[message-import endpoint](https://msgvault.io/docs/usage/message-import.md).
Every issue, pull request, release and discussion you are notified about
becomes a searchable msgvault conversation, with each comment, review and
state change as its own message from its real author. It can replace GitHub's
notification email as the way GitHub activity reaches your archive.

It only reads GitHub. It never marks a notification read or changes a
subscription.

## Install

```sh
bun add -g @jasonkuhrt/github-to-msgvault
```

It needs [Bun](https://bun.sh) 1.4 or later, a running msgvault daemon, and a
GitHub token: `GH_TOKEN` or `GITHUB_TOKEN` when set, else the one
[`gh`](https://cli.github.com) holds (`gh auth login`).

## Quick start

```sh
# What a sync would import, without writing msgvault or state
github-to-msgvault sync --dry-run --since 3d

# Import threads updated since the last successful sync (first run: 30 days)
github-to-msgvault sync --account-email you@example.com --exclude acme

# Run that sync every 15 minutes (macOS)
github-to-msgvault schedule install --account-email you@example.com --exclude acme
github-to-msgvault schedule status
```

## Flags

`sync`:

| Flag                      | Meaning                                                                                                                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--since <time>`          | Read threads updated since an ISO date or date-time, or an age: `30d`, `12h`, `90m`, `2w`. Default: the start of the last successful sync less 10 minutes, else 30 days.                          |
| `--exclude <name>`        | Skip every thread in an account or org (`acme`) or one repository (`acme/secret`), case-insensitive. Repeatable. Such a thread is never fetched beyond the notification list, and never imported. |
| `--account-email <email>` | Your address: msgvault's identity for the source, and the sender address of your own messages. Required unless `--dry-run`.                                                                       |
| `--dry-run`               | Fetch and print each message that would be imported; write neither msgvault nor state.                                                                                                            |
| `--msgvault-url <url>`    | The daemon. Default `http://127.0.0.1:8377`.                                                                                                                                                      |

`schedule install` takes `--exclude`, `--account-email` (required) and
`--msgvault-url`, which it passes to the scheduled `sync`, and `--every <age>`
(default `15m`, at least `1m`). Running it again replaces the installed job.
`schedule uninstall` removes it; `schedule status` shows launchd's view.

A sync prints a summary: threads seen, skipped by `--exclude` and read,
messages created and updated, and each failure with its `owner/repo#number`
and reason. A failed thread or message doesn't stop the others; the run exits
non-zero and leaves state where it was, so the next run covers the same window
again. GitHub's rate limit is honored: a wait of up to 2 minutes is taken once,
a longer one stops the run. msgvault being unreachable stops the run too.

## Scheduling

`schedule` writes a LaunchAgent, `~/Library/LaunchAgents/com.jasonkuhrt.github-to-msgvault.sync.plist`,
and loads it. The job runs with the `bun` and `PATH` of the shell you install
it from, so `gh` resolves as it does there; it never stores a token, so it
reads yours through `gh auth token`. Logs go to
`~/Library/Logs/github-to-msgvault/`.

`schedule` is macOS only. Elsewhere, run `sync` from cron:

```cron
*/15 * * * * PATH=$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin github-to-msgvault sync --account-email you@example.com
```

## What becomes a message

One conversation per thread; all of a repository's releases share one. Each
message's `external_id` is GitHub's id for that node, so a re-run replaces a
message (an edited comment, say) instead of adding a second copy.

| GitHub                                              | `message_type`          | `external_id`                        | Conversation              |
| --------------------------------------------------- | ----------------------- | ------------------------------------ | ------------------------- |
| Issue (opening post)                                | `github_issue`          | `issue-<id>`                         | `<owner>/<repo>#<number>` |
| Pull request (opening post)                         | `github_pull_request`   | `pullrequest-<id>`                   | `<owner>/<repo>#<number>` |
| Issue or PR comment                                 | `github_comment`        | `issuecomment-<id>`                  | the thread's              |
| PR review with a body                               | `github_review`         | `pullrequestreview-<id>`             | the thread's              |
| PR review comment                                   | `github_review_comment` | `pullrequestreviewcomment-<id>`      | the thread's              |
| Closed, reopened, merged                            | `github_event`          | `issueevent-<id>`                    | the thread's              |
| Release                                             | `github_release`        | `release-<id>`                       | `<owner>/<repo> releases` |
| Discussion (opening post)                           | `github_discussion`     | `discussion-<id>`                    | `<owner>/<repo>#<number>` |
| Discussion comment or reply                         | `github_comment`        | `discussioncomment-<id>`             | the thread's              |
| Any other kind, or a subject GitHub no longer shows | `github_notification`   | `notification-<thread>-<updated_at>` | the thread's when known   |

- **Source:** `identifier: github`, `display_name: GitHub`, `account_email`
  from `--account-email`.
- **Sender:** the real author, `{ name: login, url: profile, id: login }`; a
  deleted account is `ghost`. A notification-only message, which names no
  author, uses the repository.
- **Body:** `body_markdown`, the post as written. Titles are cut to msgvault's
  4096-character limit; bodies never are. NUL characters, which msgvault
  rejects, become U+FFFD.
- **Metadata:** repository, number, subject type, notification reason and
  thread id, plus what the kind has: review state, file path and line, tag,
  event, the commit a close or merge names.
- **Window:** the opening post is always imported. Comments, reviews and
  events older than the run's `since` are left out; GitHub filters comments
  itself, the rest are filtered here.

## State

`$XDG_STATE_HOME/github-to-msgvault/state.json` (default
`~/.local/state/github-to-msgvault/state.json`) holds the start time of the
last sync that finished without a failure. Delete it, or pass `--since`, to
read a wider window again; re-importing is harmless.

## msgvault's daemon

Imports carry no credential. They work against a daemon that runs without an
API key and is bound to loopback, which authorizes every
request that reaches it on `127.0.0.1` or `localhost` without an `Origin`
header. A daemon that requires an API key isn't supported yet. When another
msgvault operation holds the daemon's write gate, an import is retried every 5
seconds, as msgvault's own client does.

## Development

```sh
bun install
bun run check   # oxfmt, oxlint, tsrs and the tests
```
