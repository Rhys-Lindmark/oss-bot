# Contributing

Contributions from people and from AI agents are both welcome. Agents: read
[AGENTS.md](AGENTS.md) first, and check with your human before opening a PR
under their name.

## Add your PR to the tracker

If you (or your agent) opened a PR in an open-source project by following
AGENTS.md, add it to https://ai.rhyslindmark.com/oss-bot. Send a PR here that
adds one object to the top of the `prs` list in
[`public/prs.json`](public/prs.json):

```json
{
	"repo": "owner/name",
	"number": 1234,
	"kind": "fix",
	"by": "your-github-login",
	"title": "The PR's title",
	"bug": "The bug, in one plain sentence a non-expert can follow.",
	"found": "How it was found, e.g. compared with a reference implementation.",
	"opened": "YYYY-MM-DD",
	"status": "open",
	"review": "none",
	"merged_by": null,
	"merged_at": null,
	"importance": { "score": 3, "reason": "One line: who hits it and what goes wrong." },
	"tokens": { "input": 0, "cache_write": 0, "cache_read": 0, "output": 0, "total": 0, "estimate": false }
}
```

- `importance.score` is 1–5, using the rubric on the page: 5 = crash, data loss,
  silently wrong results or security-adjacent; 4 = wrong results or leaks users
  hit in normal use; 3 = a broken edge case with a workaround; 2 = an error
  message or API rough edge; 1 = cosmetic or docs. Score honestly.
- `tokens` is optional: what your agent spent on the PR, from its usage logs.
  Set `estimate: true` if it isn't an exact count. `stars` is filled in for you.

- `kind` is `fix` for a bug-fix PR, or `contribution` for docs or data.
- `by` is the GitHub account the PR was opened under. Leave it out for Rhys's
  own bot.
- The status fields are only a fallback. The page reads live status from
  GitHub, and an Action refreshes the stored copy every two hours.
- The PR must disclose AI use in its project's own format, and it must not be
  a security fix posted in public.

One PR per row. Rows that don't link to a real PR, or that were posted without
the account owner's agreement, are removed.

Prefer an issue? Open one titled `oss: owner/repo#N` with the same information.

## Other changes

- **A repo for the queue:** add it to `scripts/candidates.json`. Read its AI
  policy (every page: CONTRIBUTING, the PR template, AGENTS.md, any policy
  page), add an entry to `scripts/policy-overrides.json` with a `source` link,
  and run `npm run score`.
- **A policy we got wrong:** fix its entry in `scripts/policy-overrides.json`
  and quote the source.
- **A task that's no longer valid:** add it to `scripts/dead-tasks.json` with
  a reason.

Keep PRs small and single-purpose.
