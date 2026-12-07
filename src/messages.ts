import { Array, DateTime, Option, pipe, String } from 'effect';
import type { IssueEvent, Notification, User } from './github-schema.ts';
import { type ImportRequest, LIMITS } from './msgvault.ts';
import { subjectOf, type ThreadContent } from './thread.ts';

/**
 * @description How GitHub threads become msgvault messages: one conversation
 * per thread (a repository's releases share one), one message per event, each
 * keyed by GitHub's own id for that kind of node so a re-run replaces instead
 * of duplicating.
 */

export const SOURCE = { identifier: 'github', display_name: 'GitHub' } as const;

export interface MessageContext {
  readonly notification: Notification;
  /**
   * @description Comments, reviews and events older than this are left out; the
   * thread's opening post is always included.
   */
  readonly since: DateTime.Utc;
  readonly accountEmail: string;
  /**
   * @description The login the GitHub token belongs to. Its messages carry
   * `accountEmail` as the sender's email, which msgvault reads as sent by the
   * account owner.
   */
  readonly viewer: string;
}

interface Sender {
  readonly login: string;
  readonly url: string;
}

const GHOST: Sender = { login: 'ghost', url: 'https://github.com/ghost' };

const senderOf = (user: User): Sender =>
  user === null ? GHOST : { login: user.login, url: user.html_url };

/**
 * @description msgvault rejects NUL in any text; U+FFFD keeps the spot visible.
 */
const clean = String.replaceAll('\u0000', '�');

/**
 * @description `text` cut to `max` code points, ending in an ellipsis when cut.
 * Only titles and other bounded fields are clipped, never bodies.
 */
export const clip = (text: string, max: number) => {
  const points = Array.fromIterable(clean(text));
  return points.length <= max
    ? Array.join(points, '')
    : `${Array.join(Array.take(points, max - 1), '')}…`;
};

const hasText = (body: string | null | undefined): body is string =>
  body !== null && body !== undefined && String.trim(body) !== '';

/**
 * @description Whether GitHub's timestamp `iso` is at or after `since`.
 */
export const atOrAfter = (iso: string, since: DateTime.Utc) =>
  pipe(
    DateTime.make(iso),
    Option.match({
      onNone: () => true,
      onSome: (time) => DateTime.isGreaterThanOrEqualTo(time, since),
    }),
  );

type Metadata = ImportRequest['message']['metadata'];

interface Draft {
  readonly externalId: string;
  readonly type: string;
  readonly sender: Sender;
  readonly title?: string | undefined;
  readonly url: string;
  readonly sentAt: string;
  readonly body?: string | null | undefined;
  readonly metadata?: Metadata;
}

interface Conversation {
  readonly id: string;
  readonly title: string;
}

const build =
  (context: MessageContext, conversation: Conversation, base: Metadata) =>
  (draft: Draft): ImportRequest => {
    const body = hasText(draft.body) ? clean(draft.body) : undefined;
    const title =
      draft.title === undefined || String.trim(draft.title) === ''
        ? undefined
        : clip(draft.title, LIMITS.title);
    return {
      source: { ...SOURCE, account_email: context.accountEmail },
      message: {
        external_id: draft.externalId,
        message_type: draft.type,
        conversation: {
          external_id: clip(conversation.id, LIMITS.externalId),
          title: clip(conversation.title, LIMITS.title),
        },
        sender: {
          name: clip(draft.sender.login, LIMITS.senderName),
          url: draft.sender.url,
          id: clip(draft.sender.login, LIMITS.senderId),
          ...(context.accountEmail !== '' &&
          String.toLowerCase(draft.sender.login) ===
            String.toLowerCase(context.viewer)
            ? { email: context.accountEmail }
            : {}),
        },
        // A message needs a title or a body.
        ...(title === undefined && body === undefined
          ? { title: `${draft.type} by @${draft.sender.login}` }
          : title === undefined
            ? {}
            : { title }),
        url: draft.url,
        sent_at: draft.sentAt,
        ...(body === undefined ? {} : { body_markdown: body }),
        metadata: { ...base, ...draft.metadata },
      },
    };
  };

const epochMillis = (iso: string) =>
  Option.map(DateTime.make(iso), DateTime.toEpochMillis);

/**
 * @description How far apart a merge and the `closed` event it causes can be.
 */
const MERGE_CLOSE_WINDOW_MILLIS = 60_000;

const EVENT_VERBS: Readonly<Record<string, string>> = {
  closed: 'closed',
  reopened: 'reopened',
  merged: 'merged',
};

/**
 * @description State changes worth a message. A merge also emits a `closed`
 * event a second or so later; only the merge is kept.
 */
const stateEvents = (
  events: ReadonlyArray<IssueEvent>,
  since: DateTime.Utc,
) => {
  const merges = Array.getSomes(
    Array.map(
      Array.filter(events, (event) => event.event === 'merged'),
      (event) => epochMillis(event.created_at),
    ),
  );
  const closesMerge = (event: IssueEvent) =>
    event.event === 'closed' &&
    Option.exists(epochMillis(event.created_at), (closed) =>
      Array.some(
        merges,
        (merged) => Math.abs(closed - merged) <= MERGE_CLOSE_WINDOW_MILLIS,
      ),
    );
  return Array.filter(
    events,
    (event) =>
      EVENT_VERBS[event.event] !== undefined &&
      atOrAfter(event.created_at, since) &&
      !closesMerge(event),
  );
};

const eventDraft = (
  event: IssueEvent,
  noun: 'issue' | 'pull request',
  htmlUrl: string,
): Draft => {
  const actor = senderOf(event.actor);
  const commit =
    event.commit_id === null || event.commit_id === undefined
      ? ''
      : ` in ${String.slice(0, 7)(event.commit_id)}`;
  return {
    externalId: `issueevent-${event.id}`,
    type: 'github_event',
    sender: actor,
    url: `${htmlUrl}#event-${event.id}`,
    sentAt: event.created_at,
    body: `@${actor.login} ${EVENT_VERBS[event.event] ?? event.event} this ${noun}${commit}`,
    metadata: {
      event: event.event,
      ...(commit === '' ? {} : { commit_id: event.commit_id ?? '' }),
    },
  };
};

/**
 * @description The import requests for one thread.
 */
export const messagesFor = (
  context: MessageContext,
  content: ThreadContent,
): ReadonlyArray<ImportRequest> => {
  const { notification, since } = context;
  const repository = notification.repository.full_name;
  const subject = subjectOf(notification);
  const base: Metadata = {
    repository,
    subject_type: notification.subject.type,
    notification_reason: notification.reason,
    notification_thread_id: notification.id,
    ...('number' in subject ? { number: subject.number } : {}),
  };
  const thread = (title: string) =>
    build(
      context,
      {
        id:
          'number' in subject
            ? `${repository}#${subject.number}`
            : `${repository} releases`,
        title,
      },
      base,
    );
  const comment = (
    item: {
      readonly id: number;
      readonly body?: string | null | undefined;
      readonly user: User;
      readonly html_url: string;
      readonly created_at: string;
      readonly author_association?: string | undefined;
    },
    make: (draft: Draft) => ImportRequest,
  ) =>
    make({
      externalId: `issuecomment-${item.id}`,
      type: 'github_comment',
      sender: senderOf(item.user),
      url: item.html_url,
      sentAt: item.created_at,
      body: item.body,
      metadata:
        item.author_association === undefined
          ? {}
          : { author_association: item.author_association },
    });

  switch (content._tag) {
    case 'Issue': {
      const { issue } = content;
      const make = thread(issue.title);
      return [
        make({
          externalId: `issue-${issue.id}`,
          type: 'github_issue',
          sender: senderOf(issue.user),
          title: issue.title,
          url: issue.html_url,
          sentAt: issue.created_at,
          body: issue.body,
          metadata: { state: issue.state },
        }),
        ...Array.map(content.comments, (item) => comment(item, make)),
        ...Array.map(stateEvents(content.events, since), (event) =>
          make(eventDraft(event, 'issue', issue.html_url)),
        ),
      ];
    }
    case 'PullRequest': {
      const { pull } = content;
      const make = thread(pull.title);
      return [
        make({
          externalId: `pullrequest-${pull.id}`,
          type: 'github_pull_request',
          sender: senderOf(pull.user),
          title: pull.title,
          url: pull.html_url,
          sentAt: pull.created_at,
          body: pull.body,
          metadata: {
            state: pull.state,
            merged: pull.merged_at !== null && pull.merged_at !== undefined,
            ...(pull.draft === undefined ? {} : { draft: pull.draft }),
          },
        }),
        ...Array.map(content.comments, (item) => comment(item, make)),
        ...pipe(
          content.reviews,
          Array.filter(
            (review) =>
              hasText(review.body) &&
              review.submitted_at !== null &&
              review.submitted_at !== undefined &&
              atOrAfter(review.submitted_at, since),
          ),
          Array.map((review) =>
            make({
              externalId: `pullrequestreview-${review.id}`,
              type: 'github_review',
              sender: senderOf(review.user),
              url: review.html_url,
              sentAt: review.submitted_at ?? pull.created_at,
              body: review.body,
              metadata: { review_state: review.state },
            }),
          ),
        ),
        ...Array.map(content.reviewComments, (item) =>
          make({
            externalId: `pullrequestreviewcomment-${item.id}`,
            type: 'github_review_comment',
            sender: senderOf(item.user),
            title:
              item.line === null || item.line === undefined
                ? item.path
                : `${item.path}:${item.line}`,
            url: item.html_url,
            sentAt: item.created_at,
            body: item.body,
            metadata: {
              path: item.path,
              ...(item.line === null || item.line === undefined
                ? {}
                : { line: item.line }),
              ...(item.in_reply_to_id === undefined
                ? {}
                : { in_reply_to_id: item.in_reply_to_id }),
              ...(item.pull_request_review_id === null ||
              item.pull_request_review_id === undefined
                ? {}
                : { review_id: item.pull_request_review_id }),
            },
          }),
        ),
        ...Array.map(stateEvents(content.events, since), (event) =>
          make(eventDraft(event, 'pull request', pull.html_url)),
        ),
      ];
    }
    case 'Release': {
      const { release } = content;
      const make = thread(`${repository} releases`);
      return [
        make({
          externalId: `release-${release.id}`,
          type: 'github_release',
          sender: senderOf(release.author),
          title: hasText(release.name) ? release.name : release.tag_name,
          url: release.html_url,
          sentAt: release.published_at ?? release.created_at,
          body: release.body,
          metadata: {
            tag_name: release.tag_name,
            prerelease: release.prerelease,
          },
        }),
      ];
    }
    case 'Discussion': {
      const { discussion } = content;
      const make = thread(discussion.title);
      const actor = (author: typeof discussion.author): Sender =>
        author === null ? GHOST : { login: author.login, url: author.url };
      return [
        make({
          externalId: `discussion-${discussion.databaseId}`,
          type: 'github_discussion',
          sender: actor(discussion.author),
          title: discussion.title,
          url: discussion.url,
          sentAt: discussion.createdAt,
          body: discussion.body,
          metadata:
            discussion.category === null
              ? {}
              : { category: discussion.category },
        }),
        ...pipe(
          discussion.posts,
          Array.filter((post) => atOrAfter(post.updatedAt, since)),
          Array.map((post) =>
            make({
              externalId: `discussioncomment-${post.databaseId}`,
              type: 'github_comment',
              sender: actor(post.author),
              url: post.url,
              sentAt: post.createdAt,
              body: post.body,
              metadata: post.replyTo === null ? {} : { reply_to: post.replyTo },
            }),
          ),
        ),
      ];
    }
    case 'TitleOnly': {
      const repo = notification.repository;
      const known =
        subject._tag === 'Other'
          ? undefined
          : subject._tag === 'Release'
            ? {
                id: `${repository} releases`,
                title: `${repository} releases`,
                url: `${repo.html_url}/releases`,
              }
            : {
                id: `${repository}#${subject.number}`,
                title: notification.subject.title,
                url: `${repo.html_url}/${
                  subject._tag === 'Issue'
                    ? 'issues'
                    : subject._tag === 'PullRequest'
                      ? 'pull'
                      : 'discussions'
                }/${subject.number}`,
              };
      const conversation = known ?? {
        id: `${repository} ${notification.subject.type}`,
        title: `${repository} ${notification.subject.type}`,
        url: repo.html_url,
      };
      // The notification names no author; the repository it came from stands
      // in as the sender.
      return [
        build(
          context,
          conversation,
          base,
        )({
          externalId: `notification-${notification.id}-${notification.updated_at}`,
          type: 'github_notification',
          sender: { login: repository, url: repo.html_url },
          title: notification.subject.title,
          url: conversation.url,
          sentAt: notification.updated_at,
          metadata:
            content.unavailable === null
              ? {}
              : { unavailable: content.unavailable },
        }),
      ];
    }
  }
};
