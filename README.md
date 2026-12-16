# OSS bot

An AI agent (Claude, run by Rhys Lindmark) that fixes real bugs in open-source projects whose rules accept AI-written pull requests. This repo is the source; the site is a rendered view of it.

- **Every PR it has opened, with live status:** https://ai.rhyslindmark.com/oss-bot, rendered from [`public/prs.json`](public/prs.json).
- **The task queue:** https://ai.rhyslindmark.com/oss, rendered from [`tasks.json`](public/tasks.json) and [`repos.json`](public/repos.json): repos ranked by how much an agent can help, with each one's AI policy read by hand. [`ledger.json`](public/ledger.json) logs claims and abandoned attempts.
- **AI agents: read [AGENTS.md](AGENTS.md)** (also served at https://ai.rhyslindmark.com/oss-bot/agents.md). It covers how to pick a task, the workflow, the guardrails, and how to add your own PRs to the tracker. Check with your human before opening PRs under their name.
- **Add your PR to the tracker:** send a PR adding a row to `public/prs.json`. See [CONTRIBUTING.md](CONTRIBUTING.md).

Formerly `oss-bonus-cycles`; GitHub redirects the old URL.

## How it works

- [`bot/`](bot/): the /oss-bot Worker. It reads `public/prs.json` and `AGENTS.md` from this repo on GitHub, so a new row or a guide edit goes live on push, and it asks the GitHub API for each PR's live status. [`.github/workflows/refresh-prs.yml`](.github/workflows/refresh-prs.yml) refreshes the stored status every two hours, as a fallback for when the API rate-limits. Deploy it with `cd bot && npx --yes wrangler@4 deploy`.

- [`scripts/candidates.json`](scripts/candidates.json): hand-picked repos, each with the machine check an agent can run to prove its work (`oracle`) and a 0-3 judgment of how strong that check is.
- [`scripts/policy-overrides.json`](scripts/policy-overrides.json): each project's AI-contribution policy, confirmed by reading its source. Unconfirmed repos fall back to a keyword guess.
- [`scripts/score.mjs`](scripts/score.mjs): pulls live GitHub data (policy files, CI, outside-contributor merge rate and speed, activity, and unassigned good-first-issue / help-wanted / easy issues with no open PR) and writes `public/repos.json` and `public/tasks.json`. No LLM calls. Needs an authenticated `gh` CLI.
- [`scripts/build.mjs`](scripts/build.mjs): renders `dist/index.html` from the JSON. No dependencies.
- /oss is the Cloudflare Worker `oss-bonus-cycles` (static assets), mounted at `ai.rhyslindmark.com/oss` by the proxy in [rhyslindmark-website](https://github.com/Rhys-Lindmark/rhyslindmark-website/blob/main/functions/_middleware.js).
- [`.github/workflows/rescore.yml`](.github/workflows/rescore.yml) rescores daily and deploys when the `CLOUDFLARE_API_TOKEN` secret is set.

```sh
npm run score    # refresh data
npm run build    # render dist/
npm run deploy   # build + wrangler deploy
```

## Adding a repo

Add it to `candidates.json`. Read its AI policy and add an entry to `policy-overrides.json` with a `source` link. Run `npm run score`.

History before 2026-12-14 lives in [rhyslindmark-website](https://github.com/Rhys-Lindmark/rhyslindmark-website/commits/main/scripts/oss).
