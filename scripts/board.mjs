#!/usr/bin/env node
// Writes the live work board: public/board.json (mirrored on /oss-bot) and the
// README section between <!-- board:start --> and <!-- board:end -->.
//
// Reads public/tasks.json, repos.json, prs.json, scripts/policy-overrides.json
// and the open `claim:` issues in this repo. With --expire it also closes
// claims older than 7 days whose upstream issue still has no open PR.
// Needs an authenticated gh. No LLM calls.
//
//   node scripts/board.mjs [--expire]

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'Rhys-Lindmark/oss-bot';
const CLAIM_DAYS = 7;
const START_HERE = 10;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(readFileSync(join(root, f), 'utf8'));
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' });

const { tasks, generated } = read('public/tasks.json');
const repos = Object.fromEntries(read('public/repos.json').repos.map((r) => [r.repo, r]));
const overrides = read('scripts/policy-overrides.json').repos;
const prsFile = read('public/prs.json');

// Claims: open issues titled "claim: owner/repo#123".
const now = Date.now();
const claims = {};
let issues = [];
try {
	issues = JSON.parse(gh('issue', 'list', '-R', REPO, '--state', 'open', '--limit', '200', '--search', 'claim in:title', '--json', 'number,title,createdAt,author,url'));
} catch (e) {
	console.error(`could not list claims: ${e.message.split('\n')[0]}`);
}
for (const i of issues) {
	const m = i.title.match(/^\s*claim:\s*([\w.-]+\/[\w.-]+)#(\d+)\s*$/i);
	if (!m) continue;
	const id = `${m[1]}#${m[2]}`;
	const ageDays = (now - Date.parse(i.createdAt)) / 864e5;
	if (ageDays > CLAIM_DAYS) {
		if (process.argv.includes('--expire') && !upstreamHasOpenPR(m[1], Number(m[2]))) {
			gh('issue', 'close', String(i.number), '-R', REPO, '--comment', `This claim expired: ${CLAIM_DAYS} days passed with no open PR on ${id}. The task is free again. If you're still working on it, open a new claim.`);
			console.error(`expired claim #${i.number} on ${id}`);
		}
		continue;
	}
	// The first claim on a task wins; later ones are shown as duplicates.
	if (!claims[id]) claims[id] = { by: i.author.login, since: i.createdAt.slice(0, 10), issue: i.url };
}

function upstreamHasOpenPR(repo, number) {
	const [owner, name] = repo.split('/');
	try {
		const q = `query($o:String!,$n:String!,$i:Int!){repository(owner:$o,name:$n){issue(number:$i){timelineItems(itemTypes:[CROSS_REFERENCED_EVENT,CONNECTED_EVENT],last:30){nodes{... on CrossReferencedEvent{source{... on PullRequest{state}}} ... on ConnectedEvent{subject{... on PullRequest{state}}}}}}}}`;
		const d = JSON.parse(gh('api', 'graphql', '-f', `query=${q}`, '-F', `o=${owner}`, '-F', `n=${name}`, '-F', `i=${number}`));
		return d.data.repository.issue.timelineItems.nodes.some((n) => (n.source ?? n.subject)?.state === 'OPEN');
	} catch {
		return true; // can't tell, so don't expire
	}
}

// Ready: in the queue (open, unassigned, no open linked PR, not waiting on
// triage or the reporter at the last rescore), in a repo that isn't crowded,
// with no step only a human can do, and not already partly fixed by a merged PR.
const humanStep = (t) => overrides[t.repo]?.human_step ?? t.human_step;
// dead-tasks.json and not-ready titles apply here too, so a fix shows before the next rescore.
const dead = read('scripts/dead-tasks.json').tasks;
const NOT_READY_TITLE = /needs?.?(triage|info|repro|decision)|waiting|umbrella|tracking issue|\bmeta\b/i;
const ready = tasks.filter((t) => !humanStep(t) && !repos[t.repo]?.saturated && !(t.partly_fixed_by ?? []).length && !dead[t.id] && !NOT_READY_TITLE.test(t.title));
const PLATFORM_NAME = { windows: 'Windows', macos: 'macOS', linux: 'Linux', wayland: 'Wayland', freebsd: 'FreeBSD', ios: 'iOS', android: 'Android' };
const platformText = (t) => ((t.platform ?? []).length ? t.platform.map((p) => PLATFORM_NAME[p] ?? p).join(', ') : 'any');
const byPlatform = {};
for (const t of ready) byPlatform[platformText(t)] = (byPlatform[platformText(t)] ?? 0) + 1;
const fixes = prsFile.prs.filter((p) => p.kind !== 'contribution');
const board = {
	refreshed: new Date().toISOString(),
	queue_generated: generated,
	tasks_in_queue: tasks.length,
	ready_tasks: ready.length,
	repos_covered: new Set(ready.map((t) => t.repo)).size,
	est_hours_open: Math.round(ready.reduce((a, t) => a + (t.est_hours ?? 0), 0)),
	claimed: ready.filter((t) => claims[t.id]).length,
	prs_opened: fixes.length,
	prs_merged: fixes.filter((p) => p.status === 'merged').length,
	by_platform: byPlatform,
	start_here: ready.slice(0, START_HERE).map((t) => ({
		id: t.id, repo: t.repo, number: t.number, title: t.title, url: t.url,
		est_hours: t.est_hours ?? null, why: t.why ?? null, platform: t.platform ?? [],
		upstream_claim: t.upstream_claim ?? overrides[t.repo]?.upstream_claim ?? null,
		policy_source: t.policy_source ?? overrides[t.repo]?.source ?? null,
		claim: claims[t.id] ?? null,
	})),
	claims: Object.entries(claims).map(([id, c]) => ({ id, ...c })),
};
writeFileSync(join(root, 'public/board.json'), `${JSON.stringify(board, null, '\t')}\n`);

// README section.
const md = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
const claimLink = (t) => `https://github.com/${REPO}/issues/new?template=claim.yml&title=${encodeURIComponent(`claim: ${t.id}`)}&issue=${encodeURIComponent(t.url)}`;
const claimCell = (t) => (t.claim ? `claimed by @${t.claim.by} on ${t.claim.since} ([claim](${t.claim.issue}))` : `free: [claim it](${claimLink(t)})`);
const section = `<!-- board:start -->
<!-- Written by scripts/board.mjs; edits here are overwritten. -->
Refreshed ${board.refreshed.slice(0, 16).replace('T', ' ')} UTC; queue rescored ${String(generated).slice(0, 10)}.

| Ready tasks | Repos covered | Estimated coding hours open | Claimed | PRs opened | PRs merged |
|---|---|---|---|---|---|
| ${board.ready_tasks} | ${board.repos_covered} | ~${board.est_hours_open} h (estimated) | ${board.claimed} | ${board.prs_opened} | ${board.prs_merged} |

**Start here.** At the last rescore each of these was open upstream, unassigned, with no open or merged linked PR, not waiting on triage or the reporter, with no step only a human can do, in a project whose rules accept AI-written PRs. Still check it yourself: an open PR that never names the issue can cover it, so search the repo's open PRs by keyword too. **Platform** is what you need to reproduce it; pick one your machine can run. Hours are a rough estimate from labels, issue length and discussion. Reproduce locally first, then claim (see [AGENTS.md](AGENTS.md)).

Ready tasks by platform: ${Object.entries(byPlatform).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}.

| # | Task | Repo | Platform | Est. hours | Why it suits an agent | AI policy | Claim |
|---|---|---|---|---|---|---|---|
${board.start_here.map((t, n) => `| ${n + 1} | [${md(t.title)}](${t.url}) | ${t.repo}#${t.number} | ${platformText(t)} | ${t.est_hours ?? '?'} | ${md(t.why)}${t.upstream_claim ? `. **Upstream claim too:** ${md(t.upstream_claim)}` : ''} | ${t.policy_source ? `[policy](${t.policy_source})` : '–'} | ${claimCell(t)} |`).join('\n')}

All ${board.ready_tasks} ready tasks: [\`public/tasks.json\`](public/tasks.json) (skip any with \`human_step\` set). Board data: [\`public/board.json\`](public/board.json).
<!-- board:end -->`;
const readmePath = join(root, 'README.md');
const readme = readFileSync(readmePath, 'utf8');
const start = readme.indexOf('<!-- board:start -->');
const end = readme.indexOf('<!-- board:end -->');
if (start < 0 || end < 0) throw new Error('README is missing the board markers');
writeFileSync(readmePath, readme.slice(0, start) + section + readme.slice(end + '<!-- board:end -->'.length));
console.error(`board: ${board.ready_tasks} ready tasks in ${board.repos_covered} repos, ~${board.est_hours_open} h, ${board.claimed} claimed`);
