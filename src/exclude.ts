import { Array, Option, String } from 'effect';
import type { Notification } from './github-schema.ts';
import { subjectOf } from './thread.ts';

/**
 * @description What `--exclude` names: every repository an account or org owns,
 * or one repository. Names are lowercase, since GitHub's are case-insensitive.
 */
export type Exclusion =
  | { readonly _tag: 'Owner'; readonly owner: string }
  | {
      readonly _tag: 'Repository';
      readonly owner: string;
      readonly repo: string;
    };

const NAME = /^[\w.-]+$/u;

/**
 * @description `<owner>` or `<owner>/<repo>`, or none when it is neither.
 */
export const parseExclusion = (input: string): Option.Option<Exclusion> => {
  const parts = String.split(String.toLowerCase(String.trim(input)), '/');
  const [owner, repo] = parts;
  if (!NAME.test(owner)) return Option.none();
  if (parts.length === 1) return Option.some({ _tag: 'Owner', owner });
  if (parts.length === 2 && repo !== undefined && NAME.test(repo))
    return Option.some({ _tag: 'Repository', owner, repo });
  return Option.none();
};

/**
 * @description Whether an exclusion covers a thread, by the repository GitHub
 * lists it under or the one its subject URL names: a thread moved between
 * repositories, or listed under one and pointing at another, is excluded if
 * either side matches.
 */
export const excludes =
  (exclusions: ReadonlyArray<Exclusion>) => (notification: Notification) => {
    const subject = subjectOf(notification);
    const repositories = [
      {
        owner: String.toLowerCase(notification.repository.owner.login),
        repo: String.toLowerCase(notification.repository.name),
      },
      ...('owner' in subject
        ? [
            {
              owner: String.toLowerCase(subject.owner),
              repo: String.toLowerCase(subject.repo),
            },
          ]
        : []),
    ];
    return Array.some(exclusions, (exclusion) =>
      Array.some(
        repositories,
        ({ owner, repo }) =>
          exclusion.owner === owner &&
          (exclusion._tag === 'Owner' || exclusion.repo === repo),
      ),
    );
  };
