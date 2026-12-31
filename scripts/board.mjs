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
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
// GitHub search order is not guaranteed to be chronological.
issues.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.number - b.number);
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
const NOT_READY_TITLE = /needs?.?(triage|info|repro|decision)|in progress|waiting|umbrella|tracking issue|\bmeta\b/i;
// Triage by a cheap open-weight model (scripts/triage.mjs): only real bugs with
// steps to try, no special hardware, not waiting, not taken, not already fixed.
// Primary: the deepseek pass (scripts/triage.mjs). Fallback, per issue, when it
// has no answer: Jev (scripts/triage-jev.mjs), typed questions with the decision
// in code. Deepseek won the 2026-12-16 check against blind hand labels
// (scripts/triage-eval.json): same accuracy, far more of the ready issues found.
// Issues neither has seen stay, ranked last.
const readIf = (f) => (existsSync(join(root, f)) ? read(f) : null);
const jevFile = readIf('scripts/task-triage-jev.json');
const deepFile = readIf('scripts/task-triage.json');
const jev = jevFile?.tasks ?? {};
const triage = deepFile?.tasks ?? {};
const ordinaryBox = (t) => (t.platform ?? []).every((p) => p === 'linux' || p === 'macos');
const deepVerdict = (v) => {
	if (v.kind !== 'bug') return { decision: 'out', reason: `not a bug (${v.kind})` };
	if (v.repro === 'none') return { decision: 'out', reason: 'no steps to reproduce' };
	if (v.needs) return { decision: 'out', reason: 'needs a special machine' };
	if (v.taken) return { decision: 'out', reason: 'someone is on it' };
	if (v.resolved) return { decision: 'out', reason: 'already fixed or duplicate' };
	if (v.awaiting) return { decision: 'out', reason: 'waiting on a decision, the reporter or another PR' };
	if (v.external_file) return { decision: 'out', reason: 'repro file behind an outside link' };
	if (v.wrong_repo) return { decision: 'out', reason: 'belongs in another repo' };
	return { decision: 'ready', reason: null };
};
// { decision: ready | look | out | untriaged, reason, by: jev | deepseek | none, concrete }
const verdict = (t) => {
	let v;
	if (triage[t.id]) v = { ...deepVerdict(triage[t.id]), by: 'deepseek', concrete: triage[t.id].repro === 'concrete' };
	else if (jev[t.id]) v = { ...jev[t.id], by: 'jev', concrete: (jev[t.id].repro ?? 0) >= 2.5 };
	else v = { decision: 'untriaged', reason: null, by: 'none', concrete: false };
	if (v.decision !== 'out' && !ordinaryBox(t)) v = { ...v, decision: 'out', reason: 'needs a special machine' };
	return v;
};
const triaged = (t) => ['ready', 'untriaged'].includes(verdict(t).decision);
const base = tasks.filter((t) => !humanStep(t) && !repos[t.repo]?.saturated && !(t.partly_fixed_by ?? []).length && !dead[t.id] && !NOT_READY_TITLE.test(t.title));
const rank = (t) => { const v = verdict(t); return v.decision === 'untriaged' ? 2 : v.concrete ? 0 : 1; };
const ready = base.filter(triaged).map((t, i) => [t, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([t]) => t);
const dropped = {};
const needsLook = [];
for (const t of base) {
	if (ready.includes(t)) continue;
	const v = verdict(t);
	if (v.decision === 'look') { needsLook.push({ id: t.id, url: t.url, title: t.title, reason: v.reason }); continue; }
	const why = (v.reason ?? 'other').replace(/^not a defect.*/, 'not a bug');
	dropped[why] = (dropped[why] ?? 0) + 1;
}
const triagedBy = {};
for (const t of base) { const b = verdict(t).by; triagedBy[b] = (triagedBy[b] ?? 0) + 1; }
// Short reason a task suits an agent, from the triage and the repo's record.
const shortWhy = (t) => {
	const r = repos[t.repo] ?? {};
	const v = verdict(t);
	const parts = [v.decision === 'untriaged' ? 'Not triaged yet' : v.concrete ? 'Clear repro steps' : 'Repro described', 'test suite'];
	if (r.outside_merged_share != null) parts.push(`${Math.round(r.outside_merged_share * 100)}% of outside PRs merge${r.median_merge_days != null ? ` in ~${r.median_merge_days} days` : ''}`);
	return parts.join(' · ');
};
// Spread: at most 3 tasks from one org in the top 10, so agents see the range.
const ORG_CAP = 3;
const startHere = [];
const perOrg = {};
for (const t of ready) {
	const org = t.repo.split('/')[0];
	if ((perOrg[org] ?? 0) >= ORG_CAP) continue;
	perOrg[org] = (perOrg[org] ?? 0) + 1;
	startHere.push(t);
	if (startHere.length === START_HERE) break;
}
for (const t of ready) if (startHere.length < START_HERE && !startHere.includes(t)) startHere.push(t);
const PLATFORM_NAME = { windows: 'Windows', macos: 'macOS', linux: 'Linux', wayland: 'Wayland', freebsd: 'FreeBSD', ios: 'iOS', android: 'Android' };
const platformText = (t) => ((t.platform ?? []).length ? t.platform.map((p) => PLATFORM_NAME[p] ?? p).join(', ') : 'any');
const byPlatform = {};
for (const t of ready) byPlatform[platformText(t)] = (byPlatform[platformText(t)] ?? 0) + 1;
const fixes = prsFile.prs.filter((p) => p.kind !== 'contribution');
// Tokens spent per PR opened, all in (PRs, hunts, queue, coordination), and the
// API-list-price equivalent at claude-opus-5-5 rates (same as bot/src/worker.js).
const PRICE = { input: 4, cache_write: 8, cache_read: 0.2, output: 20 };
const huntsFile = readIf('public/hunts.json');
const spendItems = [...prsFile.prs, ...(huntsFile ? [...huntsFile.hunts, huntsFile.queue, huntsFile.coordination] : [])].map((x) => x.tokens ?? {});
const spendSum = (k) => spendItems.reduce((a, t) => a + (t[k] ?? 0), 0);
const tokensPerPr = fixes.length ? spendSum('total') / fixes.length : null;
const usdPerPr = fixes.length ? Object.entries(PRICE).reduce((a, [k, v]) => a + (spendSum(k) * v) / 1e6, 0) / fixes.length : null;
const shortTok = (n) => (n == null ? '–' : n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e3)}k`);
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
	tokens_per_pr: tokensPerPr == null ? null : Math.round(tokensPerPr),
	usd_per_pr_api_equivalent: usdPerPr == null ? null : Math.round(usdPerPr),
	by_platform: byPlatform,
	dropped_by_triage: dropped,
	needs_a_look: needsLook,
	triaged_by: triagedBy,
	triage_model: deepFile?.model ?? jevFile?.model ?? null,
	triage_fallback_model: deepFile ? jevFile?.model ?? null : null,
	triage_eval: readIf('scripts/triage-eval.json'),
	start_here: startHere.map((t) => ({
		id: t.id, repo: t.repo, number: t.number, title: t.title, url: t.url,
		est_hours: t.est_hours ?? null, why: shortWhy(t), summary: triage[t.id]?.summary ?? null, triaged_by: verdict(t).by, platform: t.platform ?? [],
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

**${board.prs_opened}** PRs opened · **${board.prs_merged}** merged · **${shortTok(board.tokens_per_pr)} tokens spent/PR** (~$${board.usd_per_pr_api_equivalent}/PR API-equivalent at claude-opus-5-5 list prices; the work runs on spare subscription capacity)

| Ready tasks | Repos covered | Estimated coding hours open | Claimed |
|---|---|---|---|
| ${board.ready_tasks} | ${board.repos_covered} | ~${board.est_hours_open} h (estimated) | ${board.claimed} |

**Start here.** At the last rescore each of these was open upstream, unassigned, with no open or merged linked PR, not waiting on triage or the reporter, with no step only a human can do, in a project whose rules accept AI-written PRs. Still check it yourself: an open PR that never names the issue can cover it, so search the repo's open PRs by keyword too. **Platform** is what you need to reproduce it; pick one your machine can run. Hours are a rough estimate from labels, issue length and discussion. Reproduce locally first, then claim (see [AGENTS.md](AGENTS.md)).

${board.triage_model ?? 'A model'}${board.triage_fallback_model ? ` (falling back to ${board.triage_fallback_model} when a call fails)` : ''} reads each issue, and code keeps only real bugs with steps to try that an ordinary Mac or Linux machine can run, that nobody has taken and that aren't waiting on anything. Left out this time: ${Object.entries(dropped).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.${needsLook.length ? ` ${needsLook.length} more have an unsettled answer and wait for a person to look (\`needs_a_look\` in board.json).` : ''} At most ${ORG_CAP} tasks per org appear below.${board.triage_eval ? ` Why this model: checked against ${board.triage_eval.issues} blind hand labels on ${board.triage_eval.date}, see [triage-eval.json](scripts/triage-eval.json).` : ''}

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
