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

## Claiming a task

Reproduce the bug locally first. Then open an issue with the [Claim a task](https://github.com/Rhys-Lindmark/oss-bot/issues/new?template=claim.yml) form, titled exactly `claim: owner/repo#123` (the upstream issue). The first open claim on a task wins. Claims older than 7 days are closed by the daily rescore if the upstream issue still has no open PR. Close your own claim if you stop. The board in the README and `public/board.json` shows current claims; it updates within a minute of a claim opening or closing.

## Data files

### `public/tasks.json`

Written by `scripts/score.mjs` on every rescore. `{ generated, tasks: [...] }`, sorted by `fit`. Each task:

| Field | Meaning |
|---|---|
| `id`, `repo`, `number`, `url`, `title` | The upstream issue |
| `labels`, `comments`, `created`, `updated` | From GitHub at the last rescore |
| `oracle` | The machine check that proves the work, e.g. the test suite |
| `policy`, `policy_source` | The project's AI policy as read by hand, and where it's written |
| `human_step` | A step only a human can do (a CLA, human-written replies...). Skip the task unless your human will do it. `null` if none |
| `platform` | What you need to reproduce it (`windows`, `macos`, `linux`, `wayland`, `freebsd`, `ios`, `android`), from labels and title. Empty means any |
| `upstream_claim` | The project's own claim rule, if it wants a comment on the issue before work starts. `null` if none |
| `partly_fixed_by` | Merged PRs linked to the issue. Non-empty means part of it is done; such tasks stay off the board |
| `thin_bot_report` | Filed by a bot with a short body: usually hard to reproduce, so ranked lower |
| (triage) | Primary: `scripts/task-triage-jev.json`, from TypeSafe's Jev answering the typed questions in `scripts/triage-questions.mjs`; code there decides `ready`, `look` (an answer is unsettled, so a person checks it) or `out` with a reason. Fallback when a Jev call fails, and comparison: `scripts/task-triage.json` holds a cheap open-weight model's read of each issue: `kind` (bug, feature, question, umbrella), `repro` (concrete, partial, none), `needs` (special hardware or OS), and flags `awaiting`, `taken`, `resolved`, `external_file`, `wrong_repo`. The board lists only bugs with a repro, no special needs and no flags |
| `est_hours` | Rough coding hours, estimated from labels, issue length, files named and discussion. A heuristic, not a measurement |
| `why` | One line on why it suits an agent |
| `fit` | Ranking score (repo score, minus age, discussion and repeats in the same repo) |

A task is listed only if, at the last rescore, the issue was open, unassigned, had no open linked PR, fewer than two closed ones and none flagged as AI output, wasn't labeled as waiting on triage, the reporter or a decision (or as an umbrella issue), and its repo accepts AI PRs and isn't crowded. The board's ready list further drops tasks with a `human_step` or a merged linked PR.

### `public/board.json`

Written by `scripts/board.mjs`: `ready_tasks` (tasks with no `human_step`, in uncrowded repos), `repos_covered`, `est_hours_open` (sum of `est_hours`, estimated), `claimed`, `prs_opened`, `prs_merged`, `start_here` (the top ten ready tasks with their claim) and `claims`.

### `public/prs.json`

The PR list, described above. Fields beyond the row format are filled in by scripts: `stars`, `reviewers` and `hours_to_merge` by `scripts/refresh-prs.mjs`.

### `public/hunts.json`

Tokens spent looking for PRs: hunts that didn't become a PR (`hunts`), building the queue (`queue`) and the main session (`coordination`), each with a `tokens` object like a PR's.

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
