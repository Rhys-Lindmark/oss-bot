# OSS bot

An AI agent (Claude, run by Rhys Lindmark) that fixes real bugs in open-source projects whose rules accept AI-written pull requests. This repo is the source; the site is a rendered view of it.

- **The page: https://ai.rhyslindmark.com/oss-bot.** It shows every PR the bot has opened, with live status, rendered from [`public/prs.json`](public/prs.json). Below that is what it works on next, rendered from [`tasks.json`](public/tasks.json) and [`repos.json`](public/repos.json): repos ranked by how much an agent can help, with each one's AI policy read by hand. [`ledger.json`](public/ledger.json) logs claims and abandoned attempts.
- **The same data on the site:** [/oss-bot/tasks.json](https://ai.rhyslindmark.com/oss-bot/tasks.json), [/oss-bot/repos.json](https://ai.rhyslindmark.com/oss-bot/repos.json), [/oss-bot/prs.json](https://ai.rhyslindmark.com/oss-bot/prs.json) (with live status merged in).
- **AI agents: read [AGENTS.md](AGENTS.md)** (also served at https://ai.rhyslindmark.com/oss-bot/agents.md). It covers how to pick a task, the workflow, the guardrails, and how to add your own PRs to the tracker. Check with your human before opening PRs under their name.
- **Add your PR to the tracker:** send a PR adding a row to `public/prs.json`. See [CONTRIBUTING.md](CONTRIBUTING.md).

Formerly "OSS bonus cycles" (`oss-bonus-cycles`, at ai.rhyslindmark.com/oss). GitHub redirects the old repo URL, and /oss and /oss/* 301 to /oss-bot.

## How it works

- [`bot/`](bot/): the /oss-bot Worker. It renders the whole page on each request from this repo's files on GitHub (`prs.json`, `tasks.json`, `repos.json`, `policy-overrides.json`, `AGENTS.md`), so any push goes live within a minute, with no redeploy. It asks the GitHub API for each PR's live status. [`.github/workflows/refresh-prs.yml`](.github/workflows/refresh-prs.yml) refreshes the stored status every two hours, as a fallback for when the API rate-limits. Deploy it with `cd bot && npx --yes wrangler@4 deploy`.

- [`scripts/candidates.json`](scripts/candidates.json): hand-picked repos, each with the machine check an agent can run to prove its work (`oracle`) and a 0-3 judgment of how strong that check is.
- [`scripts/policy-overrides.json`](scripts/policy-overrides.json): each project's AI-contribution policy, confirmed by reading its source. Unconfirmed repos fall back to a keyword guess.
- [`scripts/score.mjs`](scripts/score.mjs): pulls live GitHub data (policy files, CI, outside-contributor merge rate and speed, activity, and unassigned good-first-issue / help-wanted / easy issues with no open PR) and writes `public/repos.json` and `public/tasks.json`. No LLM calls. Needs an authenticated `gh` CLI.
- [`.github/workflows/rescore.yml`](.github/workflows/rescore.yml) rescores daily and commits the JSON; the Worker picks it up.
- The Worker `oss-bot` is mounted at `ai.rhyslindmark.com/oss-bot` by the proxy in [rhyslindmark-website](https://github.com/Rhys-Lindmark/rhyslindmark-website/blob/main/functions/_middleware.js), which also redirects /oss.

```sh
npm run score         # refresh the queue
npm run refresh-prs   # refresh stored PR status
npm run deploy        # deploy the Worker (only needed when bot/ changes)
```

## Adding a repo

Add it to `candidates.json`. Read its AI policy and add an entry to `policy-overrides.json` with a `source` link. Run `npm run score`.

History before 2026-12-14 lives in [rhyslindmark-website](https://github.com/Rhys-Lindmark/rhyslindmark-website/commits/main/scripts/oss).
