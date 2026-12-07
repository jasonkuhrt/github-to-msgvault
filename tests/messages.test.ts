import { describe, expect, test } from 'bun:test';
import { Array, DateTime, String } from 'effect';
import { clip, messagesFor } from '../src/messages.ts';
import type { ThreadContent } from '../src/thread.ts';
import { notification, user } from './support.ts';

const since = DateTime.makeUnsafe('2026-12-01T00:00:00Z');
const context = (n: ReturnType<typeof notification>) => ({
  notification: n,
  since,
  accountEmail: 'me@example.com',
  viewer: 'someone-else',
});

describe('messagesFor', () => {
  test('an issue: opening post, comments and state changes in one conversation', () => {
    const n = notification({ type: 'Issue', path: 'issues/7' });
    const content: ThreadContent = {
      _tag: 'Issue',
      issue: {
        id: 100,
        number: 7,
        title: 'Widgets break',
        body: 'Steps\u0000here',
        user: user('alice'),
        html_url: 'https://github.com/acme/widgets/issues/7',
        created_at: '2025-01-01T00:00:00Z',
        state: 'closed',
      },
      comments: [
        {
          id: 200,
          body: 'Same here',
          user: null,
          html_url: 'https://github.com/acme/widgets/issues/7#issuecomment-200',
          created_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:00:00Z',
        },
      ],
      events: [
        {
          id: 1,
          event: 'labeled',
          actor: user('bob'),
          created_at: '2026-12-03T00:00:00Z',
        },
        {
          id: 2,
          event: 'closed',
          actor: user('bob'),
          created_at: '2026-11-01T00:00:00Z',
        },
        {
          id: 3,
          event: 'closed',
          actor: user('bob'),
          created_at: '2026-12-03T00:00:00Z',
          commit_id: 'abcdef1234',
        },
      ],
    };
    const messages = messagesFor(context(n), content);
    expect(Array.map(messages, (m) => m.message.external_id)).toEqual([
      'issue-100',
      'issuecomment-200',
      'issueevent-3',
    ]);
    for (const m of messages) {
      expect(m.source).toEqual({
        identifier: 'github',
        display_name: 'GitHub',
        account_email: 'me@example.com',
      });
      expect(m.message.conversation).toEqual({
        external_id: 'acme/widgets#7',
        title: 'Widgets break',
      });
    }
    const [opening, comment, closed] = messages;
    expect(opening?.message).toMatchObject({
      message_type: 'github_issue',
      sender: { name: 'alice', url: 'https://github.com/alice', id: 'alice' },
      title: 'Widgets break',
      body_markdown: 'Steps�here',
      sent_at: '2025-01-01T00:00:00Z',
      metadata: {
        repository: 'acme/widgets',
        number: 7,
        subject_type: 'Issue',
      },
    });
    expect(comment?.message.sender.id).toBe('ghost');
    expect(comment?.message.title).toBeUndefined();
    expect(closed?.message).toMatchObject({
      message_type: 'github_event',
      body_markdown: '@bob closed this issue in abcdef1',
      url: 'https://github.com/acme/widgets/issues/7#event-3',
    });
  });

  test('a merged pull request: reviews with a body, review comments, and the merge without its echoing close', () => {
    const n = notification({ type: 'PullRequest', path: 'pulls/9' });
    const html = 'https://github.com/acme/widgets/pull/9';
    const content: ThreadContent = {
      _tag: 'PullRequest',
      pull: {
        id: 900,
        number: 9,
        title: 'Fix widgets',
        body: null,
        user: user('alice'),
        html_url: html,
        created_at: '2026-12-01T10:00:00Z',
        state: 'closed',
        merged_at: '2026-12-04T10:00:00Z',
      },
      comments: [],
      reviews: [
        {
          id: 1,
          user: user('bob'),
          body: '',
          state: 'APPROVED',
          html_url: `${html}#r1`,
          submitted_at: '2026-12-02T00:00:00Z',
        },
        {
          id: 2,
          user: user('bob'),
          body: 'Looks good',
          state: 'COMMENTED',
          html_url: `${html}#r2`,
          submitted_at: '2026-12-02T00:00:00Z',
        },
        {
          id: 3,
          user: user('bob'),
          body: 'Pending',
          state: 'PENDING',
          html_url: `${html}#r3`,
          submitted_at: null,
        },
      ],
      reviewComments: [
        {
          id: 4,
          user: user('bob'),
          body: 'nit',
          html_url: `${html}#d4`,
          created_at: '2026-12-02T00:00:00Z',
          updated_at: '2026-12-02T00:00:00Z',
          path: 'src/a.ts',
          line: 12,
          in_reply_to_id: 3,
        },
      ],
      events: [
        {
          id: 10,
          event: 'merged',
          actor: user('carol'),
          created_at: '2026-12-04T10:00:00Z',
          commit_id: '1234567890',
        },
        {
          id: 11,
          event: 'closed',
          actor: user('carol'),
          created_at: '2026-12-04T10:00:01Z',
        },
      ],
    };
    const messages = messagesFor(context(n), content);
    expect(
      Array.map(messages, (m) => [
        m.message.external_id,
        m.message.message_type,
      ]),
    ).toEqual([
      ['pullrequest-900', 'github_pull_request'],
      ['pullrequestreview-2', 'github_review'],
      ['pullrequestreviewcomment-4', 'github_review_comment'],
      ['issueevent-10', 'github_event'],
    ]);
    // No body: the title alone carries the opening post.
    expect(messages[0]?.message.body_markdown).toBeUndefined();
    expect(messages[0]?.message.metadata).toMatchObject({ merged: true });
    expect(messages[2]?.message).toMatchObject({
      title: 'src/a.ts:12',
      metadata: { path: 'src/a.ts', line: 12, in_reply_to_id: 3 },
    });
    expect(messages[3]?.message.body_markdown).toBe(
      '@carol merged this pull request in 1234567',
    );
  });

  test("a release joins its repository's releases conversation", () => {
    const n = notification({ type: 'Release', path: 'releases/55' });
    const [release, ...rest] = messagesFor(context(n), {
      _tag: 'Release',
      release: {
        id: 55,
        tag_name: 'v1.2.0',
        name: '',
        body: '## Changes',
        author: user('release-bot'),
        html_url: 'https://github.com/acme/widgets/releases/tag/v1.2.0',
        created_at: '2026-12-02T00:00:00Z',
        published_at: '2026-12-02T01:00:00Z',
        prerelease: false,
      },
    });
    expect(rest).toEqual([]);
    expect(release?.message).toMatchObject({
      external_id: 'release-55',
      message_type: 'github_release',
      conversation: {
        external_id: 'acme/widgets releases',
        title: 'acme/widgets releases',
      },
      title: 'v1.2.0',
      sent_at: '2026-12-02T01:00:00Z',
      metadata: { tag_name: 'v1.2.0', prerelease: false },
    });
  });

  test('a thread of an unread kind, or one GitHub no longer shows, still becomes one titled message', () => {
    const suite = notification({
      id: '42',
      type: 'CheckSuite',
      path: null,
      title: 'CI failed',
    });
    const [other] = messagesFor(context(suite), {
      _tag: 'TitleOnly',
      unavailable: null,
    });
    expect(other?.message).toMatchObject({
      external_id: 'notification-42-2026-12-05T12:00:00Z',
      message_type: 'github_notification',
      title: 'CI failed',
      conversation: { external_id: 'acme/widgets CheckSuite' },
      sender: { id: 'acme/widgets' },
    });
    const gone = notification({
      type: 'Issue',
      path: 'issues/8',
      title: 'Deleted',
    });
    const [stub] = messagesFor(context(gone), {
      _tag: 'TitleOnly',
      unavailable: 'GET /repos/acme/widgets/issues/8: HTTP 404',
    });
    expect(stub?.message).toMatchObject({
      conversation: { external_id: 'acme/widgets#8', title: 'Deleted' },
      url: 'https://github.com/acme/widgets/issues/8',
      metadata: { unavailable: 'GET /repos/acme/widgets/issues/8: HTTP 404' },
    });
  });

  test("the token owner's own posts carry the account email; others' don't", () => {
    const n = notification({ type: 'Issue', path: 'issues/7' });
    const [opening, comment] = messagesFor(
      { ...context(n), viewer: 'Alice' },
      {
        _tag: 'Issue',
        issue: {
          id: 1,
          number: 7,
          title: 'Mine',
          body: 'Body',
          user: user('alice'),
          html_url: 'https://github.com/acme/widgets/issues/7',
          created_at: '2026-12-02T00:00:00Z',
          state: 'open',
        },
        comments: [
          {
            id: 2,
            body: 'Reply',
            user: user('bob'),
            html_url: 'https://github.com/acme/widgets/issues/7#issuecomment-2',
            created_at: '2026-12-02T00:00:00Z',
            updated_at: '2026-12-02T00:00:00Z',
          },
        ],
        events: [],
      },
    );
    expect(opening?.message.sender).toEqual({
      name: 'alice',
      url: 'https://github.com/alice',
      id: 'alice',
      email: 'me@example.com',
    });
    expect(comment?.message.sender).toEqual({
      name: 'bob',
      url: 'https://github.com/bob',
      id: 'bob',
    });
  });

  test('titles are clipped to msgvault limits by code point; bodies never are', () => {
    expect(clip('ab😀cd', 4)).toBe('ab😀…');
    expect(clip('abc', 3)).toBe('abc');
    const long = String.repeat(5000)('x');
    const n = notification({ type: 'Issue', path: 'issues/7' });
    const [opening] = messagesFor(context(n), {
      _tag: 'Issue',
      issue: {
        id: 1,
        number: 7,
        title: long,
        body: long,
        user: user('alice'),
        html_url: 'https://github.com/acme/widgets/issues/7',
        created_at: '2026-12-02T00:00:00Z',
        state: 'open',
      },
      comments: [],
      events: [],
    });
    expect(opening?.message.title?.length).toBe(4096);
    expect(opening?.message.conversation.title.length).toBe(4096);
    expect(opening?.message.body_markdown?.length).toBe(5000);
  });
});
