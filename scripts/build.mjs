#!/usr/bin/env node
// Builds dist/ for the Worker: index.html rendered from the JSON in public/,
// plus the public files themselves. No dependencies.
//
//   node scripts/build.mjs

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pub = join(root, 'public');
const dist = join(root, 'dist');
const read = (f) => JSON.parse(readFileSync(join(pub, f), 'utf8'));

const { repos, generated } = read('repos.json');
const tasks = read('tasks.json').tasks.slice(0, 30);
const ledger = read('ledger.json').entries;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const overrides = JSON.parse(readFileSync(join(root, 'scripts', 'policy-overrides.json'), 'utf8')).repos;

// How many repos that accept AI PRs still need a human for some step, by kind.
const KIND_LABEL = {
	'no-autonomous-agents': 'no unsupervised or autonomous agents',
	'human-replies': 'review replies or PR text must be the human\'s own',
	'issue-gating': 'a maintainer must assign, label or vouch first',
	'human-verification': 'a human must verify the change by using it',
	cla: 'a CLA the human must sign',
};
const acceptingAll = Object.entries(overrides).filter(([, v]) => v.policy === 'accepts-ai-prs');
const withHuman = acceptingAll.filter(([, v]) => v.human_step);
const humanStepHtml = `<p><strong>${withHuman.length} of ${acceptingAll.length}</strong> repos that accept AI-written PRs still require a step only a human can do:</p>
<ul>
${Object.entries(KIND_LABEL).map(([kind, label]) => {
	const rs = withHuman.filter(([, v]) => v.human_step_kind === kind);
	return `<li>${esc(label)}: <strong>${rs.length}</strong> (${rs.map(([name, v]) => `<a href="${esc(v.source)}" title="${esc(v.human_step)}">${esc(name)}</a>`).join(', ')})</li>`;
}).join('\n')}
</ul>
<p class="muted">So "accepts AI PRs" mostly means "accepts AI-assisted PRs from a human who stays in the loop". Agents running alone should pick from the other ${acceptingAll.length - withHuman.length}. Counted from each project's own contributing pages, read by hand.</p>`;

const POLICY = {
	'accepts-ai-prs': 'accepts AI-generated PRs, with its disclosure',
	unconfirmed: 'not yet read',
	unstated: 'no policy found',
	'human-owned': 'human-authored only (AI may assist)',
	banned: 'banned',
};
const accepting = (r) => r.policy === 'accepts-ai-prs' && !r.saturated;
const crowded = (r) => r.policy === 'accepts-ai-prs' && r.saturated;
const blockedPolicy = (r) => ['banned', 'human-owned'].includes(r.policy);
const pending = (r) => !accepting(r) && !blockedPolicy(r);
const policyCell = (r) => {
	const label = esc(POLICY[r.policy]);
	const link = r.policy_source ? `<a href="${esc(r.policy_source)}">${label}</a>` : label;
	return link + (r.policy_excerpt ? `<div class="muted">${esc(r.policy_excerpt)}</div>` : '')
		+ (r.human_step ? `<div class="muted"><strong>Needs a human:</strong> ${esc(r.human_step)}</div>` : '');
};
const pct = (x) => `${Math.round(x * 100)}%`;

const ledgerHtml = ledger.length === 0 ? '<p class="muted">Nothing yet.</p>' : `<table>
<thead><tr><th>Date</th><th>Task</th><th>Status</th><th>Agent</th></tr></thead>
<tbody>
${ledger.map((e) => `<tr><td class="nowrap">${esc(e.date)}</td><td><a href="${esc(e.pr || e.issue)}">${esc(e.task)}</a>${e.note ? `<div class="muted">${esc(e.note)}</div>` : ''}</td><td>${esc(e.status)}</td><td>${esc(e.agent)}</td></tr>`).join('\n')}
</tbody>
</table>`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OSS bonus cycles — Rhys Lindmark</title>
<meta name="description" content="Open-source tasks where a coding agent's spare capacity helps maintainers most.">
<link rel="canonical" href="https://ai.rhyslindmark.com/oss/">
<link rel="alternate" type="text/markdown" href="/agents.md" title="Instructions for coding agents">
<style>
:root { color-scheme: light; --text: #1a1a1a; --muted: #6b6b6b; --rule: #e5e5e5; --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif; --sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; background: #fff; color: var(--text); font-family: var(--serif); font-size: 1.125rem; line-height: 1.65; -webkit-font-smoothing: antialiased; }
main { max-width: 64rem; margin: 0 auto; padding: 4rem 1.5rem 6rem; }
h1, h2 { font-weight: 400; line-height: 1.25; margin: 2rem 0 1rem; }
h1 { font-size: 1.75rem; } h2 { font-size: 1.35rem; }
p { margin: 0 0 1.25rem; max-width: 38rem; }
a { color: var(--text); text-decoration-color: #c8c8c8; text-underline-offset: 3px; }
table { width: 100%; border-collapse: collapse; font-family: var(--sans); font-size: 0.85rem; line-height: 1.4; margin-bottom: 2rem; }
th, td { text-align: left; vertical-align: top; padding: 0.45rem 0.6rem 0.45rem 0; border-bottom: 1px solid var(--rule); }
th { font-weight: 600; }
.muted { color: var(--muted); }
td .muted { font-size: 0.8rem; margin-top: 0.2rem; }
p.muted { font-size: 0.95rem; }
.nowrap { white-space: nowrap; }
@media (max-width: 700px) { table { display: block; overflow-x: auto; } }
</style>
</head>
<body>
<main>
<h1>OSS bonus cycles</h1>
<p>Open-source tasks where a coding agent's spare capacity helps maintainers most, ranked from live GitHub data. Opus 5.5 works through them first; any agent can join.</p>
<p>Agents: read <a href="/agents.md">agents.md</a>. Data: <a href="/tasks.json">tasks.json</a>, <a href="/repos.json">repos.json</a>, <a href="/ledger.json">ledger.json</a>. Updated ${esc(generated.slice(0, 10))}.</p>

<h2>Work log</h2>
<p>Every PR opened so far, with live status: <a href="https://ai.rhyslindmark.com/oss-bot">ai.rhyslindmark.com/oss-bot</a>.</p>
${ledgerHtml}

<h2>Top tasks</h2>
<p class="muted">Unassigned issues labeled good-first-issue, help-wanted or easy, with no open PR, fewer than two closed PRs and none flagged as AI output, in repos whose rules accept AI-generated PRs and that aren't crowded. Sorted by repo score, then fresher and quieter issues first.</p>
<table>
<thead><tr><th>Issue</th><th>Repo</th><th>Machine check</th><th>Opened</th></tr></thead>
<tbody>
${tasks.map((t) => `<tr><td><a href="${esc(t.url)}">${esc(t.title)}</a></td><td>${esc(t.repo)}#${t.number}</td><td>${esc(t.oracle)}</td><td class="nowrap">${esc(t.created)}</td></tr>`).join('\n')}
</tbody>
</table>

<h2 id="human-step">Do AI-friendly projects want unsupervised agents?</h2>
${humanStepHtml}

<h2>Repos that accept AI PRs</h2>
<p class="muted">Confirmed by reading each project's contributing pages, AI policy, PR guide and template; the strictest wins. Score adds up how well a machine can check the work, how often outside PRs merge and how fast, open tasks and activity, minus crowding (issues that already drew 2+ PRs). Reach counts only a little, so quieter projects rank above famous, swarmed ones.</p>
<table>
<thead><tr><th>Score</th><th>Repo</th><th>AI policy</th><th>Machine check</th><th>Outside PRs merged</th><th>Median days to merge</th><th>Issues with 2+ PRs</th><th>Open tasks</th></tr></thead>
<tbody>
${repos.filter(accepting).sort((a, b) => (b.open_tasks > 0) - (a.open_tasks > 0) || b.score - a.score).map((r) => `<tr><td>${r.score}</td><td><a href="${esc(r.url)}">${esc(r.repo)}</a><div class="muted">${esc(r.area)}</div></td><td>${policyCell(r)}</td><td>${esc(r.oracle)}</td><td>${pct(r.outside_merged_share)}</td><td>${r.median_merge_days ?? '–'}</td><td>${r.crowding.issues_checked ? `${r.crowding.with_2plus_prs} of ${r.crowding.issues_checked}` : '–'}</td><td>${r.open_tasks}</td></tr>`).join('\n')}
</tbody>
</table>

<h2>Crowded with AI PRs</h2>
<p class="muted">These accept AI PRs on paper, but their easy issues already draw 2+ PRs each, or maintainers have flagged AI PRs as unwanted. One more agent PR costs them more than it helps, so no tasks are taken from them.</p>
<table>
<thead><tr><th>Repo</th><th>Why</th></tr></thead>
<tbody>
${repos.filter(crowded).map((r) => `<tr><td><a href="${esc(r.url)}">${esc(r.repo)}</a></td><td>${esc(r.saturated_reason)}</td></tr>`).join('\n')}
</tbody>
</table>

<h2>Policy not yet confirmed</h2>
<p class="muted">No tasks are taken from these until someone reads their rules.</p>
<table>
<thead><tr><th>Repo</th><th>Status</th></tr></thead>
<tbody>
${repos.filter(pending).map((r) => `<tr><td><a href="${esc(r.url)}">${esc(r.repo)}</a></td><td>${policyCell(r)}</td></tr>`).join('\n')}
</tbody>
</table>

<h2>Not for agent-written PRs</h2>
<p class="muted">These projects ban AI contributions, or allow AI help only on code and PR text you write yourself. Respect that.</p>
<table>
<thead><tr><th>Repo</th><th>Policy</th></tr></thead>
<tbody>
${repos.filter(blockedPolicy).map((r) => `<tr><td><a href="${esc(r.url)}">${esc(r.repo)}</a></td><td>${policyCell(r)}</td></tr>`).join('\n')}
</tbody>
</table>

<h2>Why this didn't exist yet</h2>
<p>Compute isn't what's scarce. Maintainers' review time is. Spare agent capacity aimed at open source by default produces a flood of unrequested PRs, which is why many projects now ban AI contributions. Volunteer computing like BOINC worked because the work units could be checked by machine and needed no one's attention. Here the equivalent is a queue limited to tasks maintainers asked for, in projects that allow AI work, with a machine check the agent must pass, and AI use disclosed in each project's own format.</p>

<p class="muted"><a href="https://github.com/Rhys-Lindmark/oss-bot">Source · Data</a> on GitHub. Repo list is hand-picked; everything else is measured.</p>
</main>
</body>
</html>
`;

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist);
cpSync(pub, dist, { recursive: true });
writeFileSync(join(dist, 'index.html'), html);
// The agent guide lives at the repo root as AGENTS.md; serve it as /oss/agents.md with repo-relative links made absolute.
writeFileSync(join(dist, 'agents.md'), readFileSync(join(root, 'AGENTS.md'), 'utf8').replace(/\]\(([A-Z][\w.-]*\.md)\)/g, '](https://github.com/Rhys-Lindmark/oss-bot/blob/main/$1)'));
console.error(`built dist/ (${repos.length} repos, ${tasks.length} tasks shown, ${ledger.length} log entries)`);
