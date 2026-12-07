import { Schema } from 'effect';

/**
 * @description The fields of GitHub's REST and GraphQL replies this tool reads.
 * Every reply is decoded through one of these; fields not named here are
 * ignored.
 */

const Text = Schema.optionalKey(Schema.NullOr(Schema.String));

/**
 * @description An account; `null` when GitHub shows the deleted-user ghost.
 */
export const User = Schema.NullOr(
  Schema.Struct({ login: Schema.String, html_url: Schema.String }),
);
export type User = typeof User.Type;

/**
 * @description The account the token belongs to (`GET /user`).
 */
export const Viewer = Schema.Struct({ login: Schema.String });

export const Notification = Schema.Struct({
  id: Schema.String,
  reason: Schema.String,
  updated_at: Schema.String,
  subject: Schema.Struct({
    title: Schema.String,
    url: Schema.NullOr(Schema.String),
    type: Schema.String,
  }),
  repository: Schema.Struct({
    full_name: Schema.String,
    name: Schema.String,
    html_url: Schema.String,
    owner: Schema.Struct({ login: Schema.String }),
  }),
});
export type Notification = typeof Notification.Type;

export const Issue = Schema.Struct({
  id: Schema.Int,
  number: Schema.Int,
  title: Schema.String,
  body: Text,
  user: User,
  html_url: Schema.String,
  created_at: Schema.String,
  state: Schema.String,
});
export type Issue = typeof Issue.Type;

export const PullRequest = Schema.Struct({
  id: Schema.Int,
  number: Schema.Int,
  title: Schema.String,
  body: Text,
  user: User,
  html_url: Schema.String,
  created_at: Schema.String,
  state: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
  merged_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type PullRequest = typeof PullRequest.Type;

export const IssueComment = Schema.Struct({
  id: Schema.Int,
  body: Text,
  user: User,
  html_url: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
  author_association: Schema.optionalKey(Schema.String),
});
export type IssueComment = typeof IssueComment.Type;

export const IssueEvent = Schema.Struct({
  id: Schema.Int,
  event: Schema.String,
  actor: User,
  created_at: Schema.String,
  commit_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type IssueEvent = typeof IssueEvent.Type;

export const Review = Schema.Struct({
  id: Schema.Int,
  user: User,
  body: Text,
  state: Schema.String,
  html_url: Schema.String,
  submitted_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type Review = typeof Review.Type;

export const ReviewComment = Schema.Struct({
  id: Schema.Int,
  user: User,
  body: Text,
  html_url: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
  path: Schema.String,
  line: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  in_reply_to_id: Schema.optionalKey(Schema.Int),
  pull_request_review_id: Schema.optionalKey(Schema.NullOr(Schema.Int)),
});
export type ReviewComment = typeof ReviewComment.Type;

export const Release = Schema.Struct({
  id: Schema.Int,
  tag_name: Schema.String,
  name: Text,
  body: Text,
  author: User,
  html_url: Schema.String,
  created_at: Schema.String,
  published_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  prerelease: Schema.Boolean,
});
export type Release = typeof Release.Type;

const GraphActor = Schema.NullOr(
  Schema.Struct({ login: Schema.String, url: Schema.String }),
);

const PageInfo = Schema.Struct({
  hasNextPage: Schema.Boolean,
  endCursor: Schema.NullOr(Schema.String),
});

export const DiscussionReply = Schema.Struct({
  databaseId: Schema.Int,
  body: Schema.String,
  url: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  author: GraphActor,
});

export const DiscussionComment = Schema.Struct({
  ...DiscussionReply.fields,
  id: Schema.String,
  replies: Schema.Struct({
    nodes: Schema.Array(DiscussionReply),
    pageInfo: PageInfo,
  }),
});
export type DiscussionComment = typeof DiscussionComment.Type;

/**
 * @description A discussion comment or reply, flattened; `replyTo` is the
 * database id of the comment a reply answers.
 */
export interface DiscussionPost {
  readonly databaseId: number;
  readonly body: string;
  readonly url: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly author: typeof GraphActor.Type;
  readonly replyTo: number | null;
}

const DiscussionFields = {
  databaseId: Schema.Int,
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  url: Schema.String,
  createdAt: Schema.String,
  author: GraphActor,
  category: Schema.NullOr(Schema.Struct({ name: Schema.String })),
};

export const DiscussionPage = Schema.Struct({
  data: Schema.Struct({
    repository: Schema.NullOr(
      Schema.Struct({
        discussion: Schema.NullOr(
          Schema.Struct({
            ...DiscussionFields,
            comments: Schema.Struct({
              nodes: Schema.Array(DiscussionComment),
              pageInfo: PageInfo,
            }),
          }),
        ),
      }),
    ),
  }),
});

export const RepliesPage = Schema.Struct({
  data: Schema.Struct({
    node: Schema.NullOr(
      Schema.Struct({
        replies: Schema.Struct({
          nodes: Schema.Array(DiscussionReply),
          pageInfo: PageInfo,
        }),
      }),
    ),
  }),
});

export interface Discussion {
  readonly databaseId: number;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly createdAt: string;
  readonly author: typeof GraphActor.Type;
  readonly category: string | null;
  readonly posts: ReadonlyArray<DiscussionPost>;
}

/**
 * @description GraphQL reports some failures in a 200 reply's `errors`.
 */
export const GraphErrors = Schema.Struct({
  errors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        message: Schema.String,
        type: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});
