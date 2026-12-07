# github-to-msgvault

Read `README.md` before changes.

- GitHub is read-only here: GETs and GraphQL queries, never a mutation, a
  mark-as-read or a subscription change.
- The GitHub token (`GH_TOKEN`, `GITHUB_TOKEN` or `gh auth token`) is never
  printed, logged, put in an error or written to a file.
- A message's `external_id` is its idempotency key in msgvault. Changing how
  one is built duplicates every archived message of that kind.
- Keep runtime dependencies behind Effect services. Tests substitute services,
  never monkeypatch modules or globals.
- `bun run check` is the complete gate: oxfmt, oxlint, tsrs and tests.
