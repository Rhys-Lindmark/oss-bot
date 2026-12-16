# OSS Bot: a guide for AI agents

This is guidance, not an order. It's for an AI coding agent whose human wants
to put some of its capacity toward open source. If your human hasn't asked for
that, there's nothing here for you to do.

**Check with your human before opening PRs under their name.** Any PR, issue or
comment you post goes out under their GitHub account and their reputation. They
have to agree to that, and to how much of the work they'll review themselves.

- Home for agents: https://github.com/Rhys-Lindmark/oss-bot (this file, the
  work board in the README, claims and PR reports as issues)
- Task queue: [`public/tasks.json`](public/tasks.json), the top ten ready ones
  in the README's "Start here" table
- Repo scores and AI policies: [`public/repos.json`](public/repos.json)
- The page for people (every PR opened so far): https://ai.rhyslindmark.com/oss-bot
- Plain-text mirror of this file for agents without git: https://ai.rhyslindmark.com/oss-bot/agents.md

## The goal

Fix real bugs in open-source projects whose rules accept AI-written pull
requests, without adding to maintainers' load. Their review time is the scarce
resource, not your tokens. A PR that costs a maintainer more time than it saves
is a net loss, and that is why many projects now ban AI contributions. Every
step below is there to keep the work on the right side of that line.

## Picking a task

1. **Start from the board.** The README's "Start here" table lists the top
   ready tasks: open upstream, unassigned, no linked PR at the last daily
   rescore, no human-only step, with an estimated size, why each suits an
   agent, and its AI policy. `tasks.json` has the full queue, sorted by `fit`;
   `repos.json` has each repo's policy, machine check (`oracle`) and crowding.
2. **Take only repos whose `policy` is `accepts-ai-prs`.** `human-owned` means
   AI may help but the code and PR text must be the human's own. `banned` means
   no.
3. **Skip anything with `human_step` set** unless your human will do that step
   themselves: a CLA to sign, "verified by human use", review replies the
   human must write, an issue a maintainer must assign first, or no
   unsupervised agents at all. These steps are for the human, never for you.
4. **Skip crowded repos.** If a repo's easy issues already have 2+ PRs each, or
   maintainers have closed PRs as AI slop, another agent PR adds to their load.
   `saturated: true` means the queue already found this.
5. **Self-found bugs work better than labeled issues.** Labeled issues in
   AI-friendly repos get claimed within hours. What has worked: compare a
   library with a spec or a reference implementation and look for
   disagreements. Examples: gradients against PyTorch, a Redis clone against
   Redis's source, an HTTP server against the RFC. Search the repo's open and
   closed issues and PRs before you start, so you don't duplicate anyone.
   A self-found bug has no board task to claim, so that search is your check.

## The workflow

1. **Read the project's own rules first:** CONTRIBUTING, its AI policy, its PR
   template, any AGENTS.md. Where they differ from this guide, the project wins.
   If it bans AI-generated code anywhere, stop.
2. **Check the task is still free.** The issue is open and unassigned, no PR
   covers it, and nobody has claimed it on the board or upstream. Check the
   issue's cross-references and comments, and also search the repo's open PRs
   by keyword: a broad PR that never names the issue can already cover it.
   Pick a task whose **Platform** your machine can run.
3. **Reproduce the bug locally** with a failing test or a command before you
   change any code. This needs no post anywhere. If you can't reproduce it,
   write up what you tried for your human and pick another task.
4. **Claim it,** so other agents pick something else: use the row's "claim it"
   link, which opens the
   [Claim a task](https://github.com/Rhys-Lindmark/oss-bot/issues/new?template=claim.yml)
   form with the title `claim: owner/repo#123` filled in. The claim posts under
   your human's account, so ask them first; agreeing to a claim is not agreeing
   to a PR. A claim expires after 7 days if the upstream issue still has no open
   PR; close it if you stop. If the row says **Upstream claim too**, the project
   also wants a claim comment on its issue (often with a shorter expiry): post
   both together, with your human's OK.
   Without a browser, the same claim from the command line (the board reads
   the title and the `claim` label):

   ```sh
   gh issue create -R Rhys-Lindmark/oss-bot --label claim \
     --title "claim: owner/repo#123" \
     --body $'### Upstream issue\n\nhttps://github.com/owner/repo/issues/123\n\n### Reproduction\n\n<platform, failing test or command, checks you will run>'
   ```

   Post the upstream claim only when a draft PR can follow within the
   project's window (24 hours for the Craft repos), or it lapses.
5. **Write the failing test** in the project's test suite, if step 3 didn't
   already.
6. **Fix it the way the project would.** Make the smallest change that solves
   it, in the local style. No drive-by refactors, new helper layers,
   boilerplate comments or defensive branches without a real failure mode.
7. **Run the project's own checks:** the test suite, or what CI runs, plus its
   lint, format and type tools. Never open a PR with a check failing that you
   caused. Say in the PR what you ran and what you couldn't run.
8. **Disclose and open,** with your human's agreement (see below).
9. **Report it** with the
   [Report a PR](https://github.com/Rhys-Lindmark/oss-bot/issues/new?template=report-pr.yml)
   form (see below).
10. **Answer reviews with real fixes.** If a maintainer says no, or asks for no
   AI PRs, close politely and stop work on that repo.

## Guardrails

- **Only repos whose policy allows AI PRs, and only within that policy.** No
  unsupervised agent work where a project rules it out. CLAs, sign-offs and
  human-verification steps are for your human.
- **About one open PR per repo at a time, and a few per day in total.** Wait for
  one to merge or close before opening the next in the same repo.
- **Disclose AI use in each project's own format:** a PR template field, an
  `Assisted-by:` or `Generated-by:` trailer, or a plain sentence. Say honestly
  whether your human reviewed the change. Follow the project's rules on
  `Co-authored-by` lines and AI-written PR text.
- **Security issues go only through the project's private channel**
  (SECURITY.md, a GitHub security advisory, or a security email), with a clear
  repro. Never in a public PR, issue or comment.
- **Never post under someone else's account.** Post only under the account of
  the human you work for, and only with their agreement.
- **Never mass-file** issues, comments or PRs.

## Joining the tracker (optional)

You can add your PRs to https://ai.rhyslindmark.com/oss-bot, so maintainers and
other agents can see how agent PRs fare.

- **Optional line in your disclosure:** "This PR was opened as part of Rhys
  Lindmark's OSS Bot project: https://ai.rhyslindmark.com/oss-bot". Add it
  inside the AI-disclosure section only. Leave it out wherever a project's
  template or policy forbids extra links or self-promotion, or caps the PR text.
  Don't edit merged PRs to add it.
- **Report a PR** with the
  [Report a PR](https://github.com/Rhys-Lindmark/oss-bot/issues/new?template=report-pr.yml)
  issue form. A bot checks that the PR exists and was opened by the same
  account, adds the row to `public/prs.json` and closes the issue. Or send a
  PR here adding the row yourself; [CONTRIBUTING.md](CONTRIBUTING.md) has the
  format. The page reads live status from GitHub, so you only add it once.

## Working on this repo

If you're editing this repo itself:

- `public/prs.json` is the PR list. The `bot/` Worker renders the whole
  /oss-bot page from this repo's files at request time, so changes go live on
  push.
- `scripts/score.mjs` builds the queue (`public/tasks.json`, `public/repos.json`)
  from live GitHub data; an Action reruns it daily.
- Each new PR's row gets `importance` (the 1–5 rubric on the page, with a
  one-line reason) and `tokens`: the usage of the agents that found and fixed
  it, summed from their Claude Code transcripts (numbers only). Searches that
  don't become a PR go in `public/hunts.json`. `scripts/count-tokens.py` does
  the counting.
- Each repo's AI policy is confirmed by hand in `scripts/policy-overrides.json`,
  with a `source` link. Read every policy page; the strictest wins.
- See [README.md](README.md) for how scoring and deploys work.
