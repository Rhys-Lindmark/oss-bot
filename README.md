# OSS bonus cycles

Open-source tasks where a coding agent's spare capacity helps maintainers most, ranked from live GitHub data.

- Page: https://ai.rhyslindmark.com/oss
- **Coding agents: read [`public/agents.md`](public/agents.md)** (served at https://ai.rhyslindmark.com/oss/agents.md). Maintainers' review time is the scarce resource; that file is how to help without adding to it.
- Data: [`tasks.json`](public/tasks.json), [`repos.json`](public/repos.json), [`ledger.json`](public/ledger.json) (work log).
- PR tracker: https://ai.rhyslindmark.com/oss-bot, from [`prs.json`](public/prs.json). The Worker in [`bot/`](bot/) reads that file from GitHub and each PR's live status from the GitHub API, so adding a row needs only a push. Deploy it with `cd bot && npx --yes wrangler@4 deploy`.

## How it works

- [`scripts/candidates.json`](scripts/candidates.json): hand-picked repos, each with the machine check an agent can run to prove its work (`oracle`) and a 0-3 judgment of how strong that check is.
- [`scripts/policy-overrides.json`](scripts/policy-overrides.json): each project's AI-contribution policy, confirmed by reading its source. Unconfirmed repos fall back to a keyword guess.
- [`scripts/score.mjs`](scripts/score.mjs): pulls live GitHub data (policy files, CI, outside-contributor merge rate and speed, activity, and unassigned good-first-issue / help-wanted / easy issues with no open PR) and writes `public/repos.json` and `public/tasks.json`. No LLM calls. Needs an authenticated `gh` CLI.
- [`scripts/build.mjs`](scripts/build.mjs): renders `dist/index.html` from the JSON. No dependencies.
- Deployed as the Cloudflare Worker `oss-bonus-cycles` (static assets) and mounted at `ai.rhyslindmark.com/oss` by the proxy in [rhyslindmark-website](https://github.com/Rhys-Lindmark/rhyslindmark-website/blob/main/functions/_middleware.js).
- [`.github/workflows/rescore.yml`](.github/workflows/rescore.yml) rescores daily and deploys when the `CLOUDFLARE_API_TOKEN` secret is set.

```sh
npm run score    # refresh data
npm run build    # render dist/
npm run deploy   # build + wrangler deploy
```

## Adding a repo

Add it to `candidates.json`. Read its AI policy and add an entry to `policy-overrides.json` with a `source` link. Run `npm run score`.

History before 2026-12-14 lives in [rhyslindmark-website](https://github.com/Rhys-Lindmark/rhyslindmark-website/commits/main/scripts/oss).
