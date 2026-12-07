import { Array, DateTime, Effect, String } from 'effect';
import {
  type Discussion,
  type DiscussionComment,
  DiscussionPage,
  type DiscussionPost,
  Issue,
  IssueComment,
  IssueEvent,
  type Notification,
  PullRequest,
  Release,
  RepliesPage,
  Review,
  ReviewComment,
} from './github-schema.ts';
import { GitHub, type GitHubFailure } from './github.ts';

/**
 * @description What a notification's `subject.url` points at. A thread of any
 * other kind, or one without a URL, is `Other`.
 */
export type Subject =
  | {
      readonly _tag: 'Issue' | 'PullRequest' | 'Discussion';
      readonly owner: string;
      readonly repo: string;
      readonly number: number;
    }
  | {
      readonly _tag: 'Release';
      readonly owner: string;
      readonly repo: string;
      readonly id: number;
    }
  | { readonly _tag: 'Other' };

const SUBJECT_URL =
  /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/(issues|pulls|discussions|releases)\/(\d+)$/u;

const KIND_OF_SEGMENT = {
  issues: 'Issue',
  pulls: 'PullRequest',
  discussions: 'Discussion',
  releases: 'Release',
} as const;

export const subjectOf = (notification: Notification): Subject => {
  const match = SUBJECT_URL.exec(notification.subject.url ?? '');
  const [, owner, repo, segment, id] = match ?? [];
  if (
    owner === undefined ||
    repo === undefined ||
    id === undefined ||
    (segment !== 'issues' &&
      segment !== 'pulls' &&
      segment !== 'discussions' &&
      segment !== 'releases')
  )
    return { _tag: 'Other' };
  const kind = KIND_OF_SEGMENT[segment];
  if (kind !== notification.subject.type) return { _tag: 'Other' };
  return kind === 'Release'
    ? { _tag: 'Release', owner, repo, id: Number(id) }
    : { _tag: kind, owner, repo, number: Number(id) };
};

/**
 * @description A thread's content as fetched for one run. `TitleOnly` is a
 * thread of a kind this tool doesn't read, or one GitHub won't show
 * (`unavailable` says why); it still becomes one message.
 */
export type ThreadContent =
  | {
      readonly _tag: 'Issue';
      readonly issue: Issue;
      readonly comments: ReadonlyArray<IssueComment>;
      readonly events: ReadonlyArray<IssueEvent>;
    }
  | {
      readonly _tag: 'PullRequest';
      readonly pull: PullRequest;
      readonly comments: ReadonlyArray<IssueComment>;
      readonly reviews: ReadonlyArray<Review>;
      readonly reviewComments: ReadonlyArray<ReviewComment>;
      readonly events: ReadonlyArray<IssueEvent>;
    }
  | { readonly _tag: 'Release'; readonly release: Release }
  | { readonly _tag: 'Discussion'; readonly discussion: Discussion }
  | { readonly _tag: 'TitleOnly'; readonly unavailable: string | null };

/**
 * @description `time` to the second, the form GitHub's `since` takes.
 */
export const isoSeconds = (time: DateTime.Utc) =>
  `${String.slice(0, 19)(DateTime.formatIso(time))}Z`;

const POST_FIELDS =
  'databaseId body url createdAt updatedAt author { login url }';
const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';

const DISCUSSION_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussion(number: $number) {
      databaseId number title body url createdAt
      author { login url }
      category { name }
      comments(first: 50, after: $after) {
        ${PAGE_INFO}
        nodes { id ${POST_FIELDS} replies(first: 50) { ${PAGE_INFO} nodes { ${POST_FIELDS} } } }
      }
    }
  }
}`;

const REPLIES_QUERY = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on DiscussionComment { replies(first: 100, after: $after) { ${PAGE_INFO} nodes { ${POST_FIELDS} } } }
  }
}`;

const fetchDiscussion = Effect.fnUntraced(function* (
  owner: string,
  repo: string,
  number: number,
) {
  const github = yield* GitHub;
  const comments: Array<DiscussionComment> = [];
  let after: string | null = null;
  let head: Omit<Discussion, 'posts'> | null = null;
  for (;;) {
    const page: typeof DiscussionPage.Type = yield* github.graphql(
      DISCUSSION_QUERY,
      { owner, name: repo, number, after },
      DiscussionPage,
    );
    const discussion = page.data.repository?.discussion ?? null;
    if (discussion === null) return null;
    head = {
      databaseId: discussion.databaseId,
      number: discussion.number,
      title: discussion.title,
      body: discussion.body,
      url: discussion.url,
      createdAt: discussion.createdAt,
      author: discussion.author,
      category: discussion.category?.name ?? null,
    };
    comments.push(...discussion.comments.nodes);
    if (!discussion.comments.pageInfo.hasNextPage) break;
    after = discussion.comments.pageInfo.endCursor;
  }
  const posts: Array<DiscussionPost> = [];
  for (const comment of comments) {
    posts.push({ ...comment, replyTo: null });
    const replies = [...comment.replies.nodes];
    let page = comment.replies.pageInfo;
    while (page.hasNextPage) {
      const more: typeof RepliesPage.Type = yield* github.graphql(
        REPLIES_QUERY,
        { id: comment.id, after: page.endCursor },
        RepliesPage,
      );
      if (more.data.node === null) break;
      replies.push(...more.data.node.replies.nodes);
      page = more.data.node.replies.pageInfo;
    }
    posts.push(
      ...Array.map(replies, (reply) => ({
        ...reply,
        replyTo: comment.databaseId,
      })),
    );
  }
  return { ...head, posts } satisfies Discussion;
});

/**
 * @description Fetches what a thread's messages are built from. Comment lists
 * that GitHub can filter take `since`; the rest are filtered when the messages
 * are built. GitHub refusing the subject (deleted, moved, forbidden) yields
 * `TitleOnly` instead of failing, since a retry won't change it.
 */
export const fetchThread = (
  notification: Notification,
  since: DateTime.Utc,
): Effect.Effect<ThreadContent, GitHubFailure, GitHub> =>
  Effect.gen(function* () {
    const github = yield* GitHub;
    const subject = subjectOf(notification);
    const sinceParam = { since: isoSeconds(since) };
    switch (subject._tag) {
      case 'Other':
        return { _tag: 'TitleOnly', unavailable: null } as const;
      case 'Release': {
        const release = yield* github.get(
          `/repos/${subject.owner}/${subject.repo}/releases/${subject.id}`,
          Release,
        );
        return { _tag: 'Release', release } as const;
      }
      case 'Discussion': {
        const discussion = yield* fetchDiscussion(
          subject.owner,
          subject.repo,
          subject.number,
        );
        return discussion === null
          ? ({
              _tag: 'TitleOnly',
              unavailable: 'discussion not found',
            } as const)
          : ({ _tag: 'Discussion', discussion } as const);
      }
      case 'Issue':
      case 'PullRequest': {
        const base = `/repos/${subject.owner}/${subject.repo}`;
        const [comments, events] = yield* Effect.all([
          github.getAll(
            `${base}/issues/${subject.number}/comments`,
            IssueComment,
            sinceParam,
          ),
          github.getAll(`${base}/issues/${subject.number}/events`, IssueEvent),
        ]);
        if (subject._tag === 'Issue') {
          const issue = yield* github.get(
            `${base}/issues/${subject.number}`,
            Issue,
          );
          return { _tag: 'Issue', issue, comments, events } as const;
        }
        const [pull, reviews, reviewComments] = yield* Effect.all([
          github.get(`${base}/pulls/${subject.number}`, PullRequest),
          github.getAll(`${base}/pulls/${subject.number}/reviews`, Review),
          github.getAll(
            `${base}/pulls/${subject.number}/comments`,
            ReviewComment,
            sinceParam,
          ),
        ]);
        return {
          _tag: 'PullRequest',
          pull,
          comments,
          reviews,
          reviewComments,
          events,
        } as const;
      }
    }
  }).pipe(
    Effect.catchTag('GitHubError', (error) =>
      error.reason === 'unavailable'
        ? Effect.succeed({
            _tag: 'TitleOnly',
            unavailable: error.message,
          } as const)
        : Effect.fail(error),
    ),
  );
