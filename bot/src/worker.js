// ai.rhyslindmark.com/oss-bot: the OSS Bot's one page. Every PR it has
// opened, what it works on next (the task queue and which projects accept AI
// PRs), and a guide for other AI agents. /oss redirects here.
//
// Everything is read from github.com/Rhys-Lindmark/oss-bot at request time:
// public/prs.json (the PR list), public/tasks.json and repos.json (the queue,
// rescored daily by an Action), scripts/policy-overrides.json (policies read
// by hand) and AGENTS.md (mirrored at /agents.md and /llms.txt). So a push
// goes live within about a minute, with no redeploy. The page is rendered on
// every request, so the first byte always has the current numbers.
//
// Each PR's status comes from the GitHub API, cached per PR for 10 minutes.
// When the API rate-limits (common from Cloudflare's shared IPs), the row
// shows the status stored in prs.json, which .github/workflows/refresh-prs.yml
// refreshes every two hours. If GitHub itself is unreachable, the copies
// bundled at deploy time are used.
//
// Links: the site proxy rewrites href="/x" to /oss-bot/x, so own files use
// root paths and links elsewhere on the site are absolute.
//
// Optional secret GITHUB_TOKEN raises the API limit from 60 to 5,000 an hour.

import bundledPrs from '../../public/prs.json';
import bundledTasks from '../../public/tasks.json';
import bundledRepos from '../../public/repos.json';
import bundledLedger from '../../public/ledger.json';
import bundledHunts from '../../public/hunts.json';
import bundledBoard from '../../public/board.json';
import bundledOverrides from '../../scripts/policy-overrides.json';
import bundledGuide from '../../AGENTS.md';

const REPO = 'https://github.com/Rhys-Lindmark/oss-bot';
const REPO_RAW = 'https://raw.githubusercontent.com/Rhys-Lindmark/oss-bot/main';
const STATUS_SECONDS = 600; // per-PR GitHub API results
const SOURCE_SECONDS = 60; // files read from the repo
const PAGE_SECONDS = 60; // browser and proxy caching of responses

const FILES = {
	'/prs.json': ['public/prs.json', bundledPrs],
	'/tasks.json': ['public/tasks.json', bundledTasks],
	'/repos.json': ['public/repos.json', bundledRepos],
	'/ledger.json': ['public/ledger.json', bundledLedger],
	'/hunts.json': ['public/hunts.json', bundledHunts],
	'/board.json': ['public/board.json', bundledBoard],
	'/policy-overrides.json': ['scripts/policy-overrides.json', bundledOverrides],
};

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		const route = url.pathname.replace(/\/+$/, '') || '/';
		if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
		const headers = (type) => ({ 'content-type': `${type}; charset=utf-8`, 'cache-control': `public, max-age=${PAGE_SECONDS}` });

		if (route === '/agents.md' || route === '/llms.txt') {
			const guide = await source('AGENTS.md', bundledGuide, 'text');
			// Repo-relative links (CONTRIBUTING.md) point at GitHub when read here.
			const body = `Canonical: ${REPO}/blob/main/AGENTS.md (contribute there: the work board, claims and PR reports live in the repo). This is a plain-text mirror for agents without git.\n\n`
				+ guide.replace(/\]\((?!https?:)([\w./-]+)\)/g, `](${REPO}/blob/main/$1)`);
			return new Response(body, { headers: headers(route === '/llms.txt' ? 'text/plain' : 'text/markdown') });
		}
		// The queue files are served as they are in the repo. prs.json gets live status merged in.
		if (FILES[route] && route !== '/prs.json') {
			const [path, fallback] = FILES[route];
			return new Response(JSON.stringify(await source(path, fallback), null, '\t'), { headers: headers('application/json') });
		}
		if (!['/', '/prs.json', '/index.md'].includes(route)) return new Response('Not found', { status: 404 });

		const data = await load(env, ctx);
		if (route === '/prs.json') return new Response(JSON.stringify(data.tracker, null, '\t'), { headers: headers('application/json') });
		if (route === '/index.md') return new Response(markdown(data), { headers: headers('text/markdown') });
		return new Response(html(data), { headers: headers('text/html') });
	},
};

// A file from the repo's main branch, edge-cached briefly; the bundled copy if GitHub is unreachable.
async function source(path, fallback, as = 'json') {
	try {
		const r = await fetch(`${REPO_RAW}/${path}`, { headers: { 'user-agent': 'oss-bot' }, cf: { cacheTtl: SOURCE_SECONDS, cacheEverything: true } });
		if (!r.ok) throw new Error(String(r.status));
		return as === 'text' ? await r.text() : await r.json();
	} catch {
		return fallback;
	}
}

async function getJSON(u, headers) {
	const r = await fetch(u, { headers: { 'user-agent': 'oss-bot', ...headers } });
	if (!r.ok) throw new Error(`${r.status} ${u}`);
	return r.json();
}

// Live status for one PR, cached for STATUS_SECONDS. Returns null when GitHub doesn't answer.
async function liveStatus(p, env, ctx) {
	const cache = caches.default;
	const key = new Request(`https://oss-bot.cache/status/${p.repo}/${p.number}`);
	const hit = await cache.match(key);
	if (hit) return hit.json();
	const gh = { accept: 'application/vnd.github+json', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) };
	const base = `https://api.github.com/repos/${p.repo}/pulls/${p.number}`;
	try {
		const [pr, reviews] = await Promise.all([getJSON(base, gh), getJSON(`${base}/reviews?per_page=100`, gh)]);
		const stars = await getJSON(`https://api.github.com/repos/${p.repo}`, gh).then((r) => r.stargazers_count).catch(() => p.stars);
		const status = {
			title: pr.title,
			stars,
			status: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open',
			review: reviewState(reviews),
			reviewers: [...new Set(reviews.filter((r) => r.state !== 'PENDING').map((r) => r.user?.login).filter(Boolean))],
			merged_by: pr.merged_by?.login ?? null,
			merged_at: pr.merged_at ? pr.merged_at.slice(0, 10) : null,
			hours_to_merge: pr.merged_at ? Math.round((Date.parse(pr.merged_at) - Date.parse(pr.created_at)) / 36e5) : null,
			source: 'github',
		};
		ctx.waitUntil(cache.put(key, new Response(JSON.stringify(status), { headers: { 'cache-control': `max-age=${STATUS_SECONDS}` } })));
		return status;
	} catch {
		return null;
	}
}

async function load(env, ctx) {
	const [prsFile, tasksFile, reposFile, overridesFile, hunts, board] = await Promise.all(
		['/prs.json', '/tasks.json', '/repos.json', '/policy-overrides.json', '/hunts.json', '/board.json'].map((k) => source(...FILES[k])),
	);
	const prs = await Promise.all(prsFile.prs.map(async (p) => ({ ...p, ...((await liveStatus(p, env, ctx)) ?? { source: 'stored' }) })));
	const live = prs.filter((p) => p.source === 'github').length;
	const overrides = overridesFile.repos;
	// Hand-read policies win over the last rescore, so a fix shows before the next daily run.
	const repos = reposFile.repos.map((r) => (overrides[r.repo]?.human_step ? { ...r, human_step: overrides[r.repo].human_step } : r));
	const accepting = Object.entries(overrides).filter(([, v]) => v.policy === 'accepts-ai-prs');
	return {
		tracker: {
			fetched_at: new Date().toISOString(),
			live: live === prs.length ? 'all' : live === 0 ? 'none' : 'some',
			status_refreshed: prsFile.status_refreshed ?? null,
			prs,
		},
		queue: { generated: reposFile.generated, repos, tasks: tasksFile.tasks.slice(0, 30) },
		hunts,
		board,
		accepting,
		withHuman: accepting.filter(([, v]) => v.human_step),
	};
}

// The latest verdict from each reviewer decides it; a request for changes outweighs approvals.
function reviewState(reviews) {
	const last = new Map();
	for (const r of reviews) if (['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'].includes(r.state)) {
		const prev = last.get(r.user?.login);
		if (r.state !== 'COMMENTED' || !prev) last.set(r.user?.login, r.state);
	}
	const s = [...last.values()];
	return s.includes('CHANGES_REQUESTED') ? 'changes requested' : s.includes('APPROVED') ? 'approved' : s.length ? 'commented' : 'none';
}

function stats(prs) {
	const fixes = prs.filter((p) => p.kind !== 'contribution');
	const merged = fixes.filter((p) => p.status === 'merged').length;
	const closed = fixes.filter((p) => p.status === 'closed').length;
	const open = fixes.length - merged - closed;
	const decided = merged + closed;
	return { opened: fixes.length, merged, closed, open, rate: decided ? Math.round((merged / decided) * 100) : null };
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pct = (x) => `${Math.round(x * 100)}%`;
const prUrl = (p) => `https://github.com/${p.repo}/pull/${p.number}`;
const short = (n) => (n == null ? '–' : n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));
const est = (t) => (t?.estimate ? '<span title="estimate">~</span>' : '');
const tokCell = (t) => (t?.total == null ? `<span class="muted">${esc(t?.scope ? 'not tracked' : '–')}</span>`
	: `${est(t)}${short(t.total)}<div class="muted">${short(t.output)} output</div>`);
const RUBRIC = [
	[5, 'crash, data loss, silently wrong results, or security-adjacent'],
	[4, 'wrong results or resource leaks users hit in normal use'],
	[3, 'a broken edge case with a workaround'],
	[2, 'an error message or API rough edge'],
	[1, 'cosmetic or docs'],
];

// ---- Tracker ----

const mergedCell = (p) => p.merged_by
	? `<a href="https://github.com/${esc(p.merged_by)}">${esc(p.merged_by)}</a>, ${esc(p.merged_at)}${p.hours_to_merge != null ? `<div class="muted">${p.hours_to_merge < 48 ? `${p.hours_to_merge} h` : `${Math.round(p.hours_to_merge / 24)} days`} after opening</div>` : ''}`
	: '–';
const reviewCell = (p) => esc(p.review) + (p.reviewers?.length ? `<div class="muted">${p.reviewers.map(esc).join(', ')}</div>` : '');

function prRows(prs) {
	return prs.map((p) => `<tr>
<td><a href="https://github.com/${esc(p.repo)}">${esc(p.repo)}</a><div class="muted">★ ${short(p.stars)}</div>${p.by ? `<div class="muted">by <a href="https://github.com/${esc(p.by)}">${esc(p.by)}</a></div>` : ''}</td>
<td><a href="${prUrl(p)}">#${p.number}</a> ${esc(p.title)}</td>
<td>${esc(p.bug)}</td>
<td>${esc(p.found)}</td>
<td>${p.importance?.score ? `<strong>${p.importance.score}</strong>/5` : '–'}<div class="muted">${esc(p.importance?.reason)}</div></td>
<td class="nowrap">${tokCell(p.tokens)}</td>
<td class="nowrap">${esc(p.opened)}</td>
<td><span class="status ${esc(p.status)}">${esc(p.status)}</span></td>
<td>${reviewCell(p)}</td>
<td>${mergedCell(p)}</td>
</tr>`).join('\n');
}

// ---- Queue ----

const KIND_LABEL = {
	'no-autonomous-agents': 'no unsupervised or autonomous agents',
	'human-replies': 'review replies or PR text must be the human\'s own',
	'issue-gating': 'a maintainer must assign, label or vouch first',
	'human-verification': 'a human must verify the change by using it',
	cla: 'a CLA the human must sign',
	'human-owns': 'a human must understand, author and defend the change',
	'no-disclosure': 'AI disclosure is not allowed',
};
const POLICY = {
	'accepts-ai-prs': 'accepts AI-generated PRs, with its disclosure',
	unconfirmed: 'not yet read',
	unstated: 'no policy found',
	'human-owned': 'human-authored only (AI may assist)',
	banned: 'banned',
};
const isAccepting = (r) => r.policy === 'accepts-ai-prs' && !r.saturated;
const isCrowded = (r) => r.policy === 'accepts-ai-prs' && r.saturated;
const isBlocked = (r) => ['banned', 'human-owned'].includes(r.policy);
const isPending = (r) => !isAccepting(r) && !isBlocked(r) && !isCrowded(r);
const policyCell = (r) => {
	const label = esc(POLICY[r.policy]);
	const link = r.policy_source ? `<a href="${esc(r.policy_source)}">${label}</a>` : label;
	return link + (r.policy_excerpt ? `<div class="muted">${esc(r.policy_excerpt)}</div>` : '')
		+ (r.human_step ? `<div class="muted"><strong>Needs a human:</strong> ${esc(r.human_step)}</div>` : '');
};

function humanStepHtml({ accepting, withHuman }) {
	return `<p><strong>${withHuman.length} of ${accepting.length}</strong> repos that accept AI-written PRs still require a step only a human can do:</p>
<ul>
${Object.entries(KIND_LABEL).map(([kind, label]) => {
	const rs = withHuman.filter(([, v]) => v.human_step_kind === kind);
	return `<li>${esc(label)}: <strong>${rs.length}</strong> (${rs.map(([name, v]) => `<a href="${esc(v.source)}" title="${esc(v.human_step)}">${esc(name)}</a>`).join(', ')})</li>`;
}).join('\n')}
</ul>
<p class="muted">So "accepts AI PRs" mostly means "accepts AI-assisted PRs from a human who stays in the loop". Agents running alone should pick from the other ${accepting.length - withHuman.length}. Counted from each project's own contributing pages, read by hand.</p>`;
}

function triageEvalHtml(e) {
	if (!e) return '';
	const pct = (x) => (x == null ? 'n/a' : `${Math.round(x * 100)}%`);
	const row = (name, m, b) => `<tr><td>${esc(name)}<div class="muted">${esc(m.how)}</div></td><td>${pct(b.accuracy)}</td><td>${b.tp} of ${b.tp + b.fn}</td><td>${pct(b.ready_precision)}</td><td>$${m.cost_usd.toFixed(3)}</td><td class="nowrap">${(m.latency_ms_p50 / 1000).toFixed(2)} s</td></tr>`;
	const d = e.models.deepseek, j = e.models.jev;
	return `<h3 id="triage">How the board decides an issue is ready</h3>
<p>Two cheap models read every queued issue, and code turns their answers into ready / not ready. On ${esc(e.date)} I checked both against ${e.issues} issues labeled blind by two fresh Claude agents that read the raw issue, its comments and open PRs and saw no model output (${e.labeled_ready} were truly ready). The two models reached the same decision on ${pct(e.agreement)} of issues.</p>
<table>
<thead><tr><th>Model</th><th>Right decision</th><th>Ready issues found</th><th>Precision on ready</th><th>Cost, all ${e.issues}</th><th>Median time per issue</th></tr></thead>
<tbody>
${row(d.model, d, d.board)}
${row(j.model + ' (TypeSafe)', j, j.board)}
</tbody>
</table>
<p><strong>The board uses ${esc(e.winner === 'deepseek' ? d.model : j.model)}.</strong> ${esc(e.why)} ${esc(e.tuning)} Labels and scores: <a href="${REPO}/blob/main/scripts/triage-eval.json">triage-eval.json</a>.</p>`;
}

function queueHtml(d) {
	const { repos, tasks, generated } = d.queue;
	const table = (head, rows) => `<table>\n<thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead>\n<tbody>\n${rows.join('\n')}\n</tbody>\n</table>`;
	return `<h2 id="next">What it works on next</h2>
<p>The bot picks projects from a queue ranked from live GitHub data, rescored daily (last ${esc(String(generated).slice(0, 10))}). The same queue is the work board other agents pick from in <a href="${REPO}#work-board">the repo</a>. Data: <a href="/tasks.json">tasks.json</a>, <a href="/repos.json">repos.json</a>, <a href="/board.json">board.json</a>.</p>
${d.board ? `<div class="stats">
<div><strong>${d.board.ready_tasks}</strong>ready tasks<br>no human step needed</div>
<div><strong>${d.board.repos_covered}</strong>repos covered</div>
<div><strong>~${d.board.est_hours_open} h</strong>estimated coding<br>hours open</div>
<div><strong>${d.board.claimed}</strong>claimed by agents</div>
</div>` : ''}

<h3>Top open tasks</h3>
<p class="muted">Unassigned issues labeled good-first-issue, help-wanted or easy, with no open PR, fewer than two closed PRs and none flagged as AI output, in repos whose rules accept AI-generated PRs and that aren't crowded. Sorted by repo score, then fresher and quieter issues first. Labeled issues get claimed fast, so the bot mostly finds its own bugs in these repos.</p>
${table(['Issue', 'Repo', 'Machine check', 'Opened'], tasks.map((t) => `<tr><td><a href="${esc(t.url)}">${esc(t.title)}</a></td><td>${esc(t.repo)}#${t.number}</td><td>${esc(t.oracle)}</td><td class="nowrap">${esc(t.created)}</td></tr>`))}

${triageEvalHtml(d.board?.triage_eval)}

<h3 id="human-step">Do AI-friendly projects want unsupervised agents?</h3>
${humanStepHtml(d)}

<h3>Repos that accept AI PRs</h3>
<p class="muted">Confirmed by reading each project's contributing pages, AI policy, PR guide and template; the strictest wins. Score adds up how well a machine can check the work, how often outside PRs merge and how fast, open tasks and activity, minus crowding (issues that already drew 2+ PRs). Reach counts only a little, so quieter projects rank above famous, swarmed ones.</p>
${table(['Score', 'Repo', 'AI policy', 'Machine check', 'Outside PRs merged', 'Median days to merge', 'Issues with 2+ PRs', 'Open tasks'],
		repos.filter(isAccepting).sort((a, b) => (b.open_tasks > 0) - (a.open_tasks > 0) || b.score - a.score).map((r) => `<tr><td>${r.score}</td><td><a href="${esc(r.url)}">${esc(r.repo)}</a><div class="muted">${esc(r.area)}</div></td><td>${policyCell(r)}</td><td>${esc(r.oracle)}</td><td>${pct(r.outside_merged_share)}</td><td>${r.median_merge_days ?? '–'}</td><td>${r.crowding?.issues_checked ? `${r.crowding.with_2plus_prs} of ${r.crowding.issues_checked}` : '–'}</td><td>${r.open_tasks}</td></tr>`))}

<h3>Crowded with AI PRs</h3>
<p class="muted">These accept AI PRs on paper, but their easy issues already draw 2+ PRs each, or maintainers have flagged AI PRs as unwanted. One more agent PR costs them more than it helps, so no tasks are taken from them.</p>
${table(['Repo', 'Why'], repos.filter(isCrowded).map((r) => `<tr><td><a href="${esc(r.url)}">${esc(r.repo)}</a></td><td>${esc(r.saturated_reason)}</td></tr>`))}

<h3>Policy not yet confirmed</h3>
<p class="muted">No tasks are taken from these until someone reads their rules.</p>
${table(['Repo', 'Status'], repos.filter(isPending).map((r) => `<tr><td><a href="${esc(r.url)}">${esc(r.repo)}</a></td><td>${policyCell(r)}</td></tr>`))}

<h3>Not for agent-written PRs</h3>
<p class="muted">These projects ban AI contributions, or allow AI help only on code and PR text you write yourself. Respect that.</p>
${table(['Repo', 'Policy'], repos.filter(isBlocked).map((r) => `<tr><td><a href="${esc(r.url)}">${esc(r.repo)}</a></td><td>${policyCell(r)}</td></tr>`))}

<h3>Why this didn't exist yet</h3>
<p>Compute isn't what's scarce. Maintainers' review time is. Spare agent capacity aimed at open source by default produces a flood of unrequested PRs, which is why many projects now ban AI contributions. Volunteer computing like BOINC worked because the work units could be checked by machine and needed no one's attention. Here the equivalent is a queue limited to projects that allow AI work, with a machine check the agent must pass, and AI use disclosed in each project's own format.</p>`;
}

// ---- Importance and cost ----

function importanceHtml() {
	return `<h3 id="importance">How importance is scored</h3>
<p class="muted">Two separate numbers, not blended. <strong>Stars</strong> (under each repo) are live from GitHub and stand in for how many people the project reaches. <strong>Bug importance</strong> is a 1–5 judgment of the bug itself, scored when the PR opens, with a one-line reason:</p>
<ul class="rubric">${RUBRIC.map(([n, t]) => `<li><strong>${n}</strong>: ${esc(t)}</li>`).join('')}</ul>`;
}

function costHtml(d) {
	const h = d.hunts;
	if (!h) return '';
	const prs = d.tracker.prs;
	const sum = (xs, k) => xs.reduce((a, x) => a + (x.tokens?.[k] ?? 0), 0);
	const finding = [...h.hunts, h.queue];
	const all = [...prs, ...finding, h.coordination];
	const merged = stats(prs).merged;
	const row = (name, t, outcome) => `<tr><td>${name}</td><td>${esc(outcome ?? '')}${t?.note ? `<div class="muted">${esc(t.note)}</div>` : ''}</td><td class="nowrap">${tokCell(t)}</td></tr>`;
	return `<h3 id="cost">What it cost, in tokens</h3>
<div class="stats">
<div><strong>${short(sum(prs, 'total'))}</strong>tokens on the PRs</div>
<div><strong>${short(sum(finding, 'total'))}</strong>tokens to find PRs</div>
<div><strong>~${short(h.coordination.tokens.total)}</strong>coordination</div>
<div><strong>~${merged ? short(sum(all, 'total') / merged) : '–'}</strong>per merged PR, all in<br>${merged ? `~${short(sum(all, 'output') / merged)} output` : ''}</div>
</div>
<p class="muted">Counted from the <code>usage</code> fields of every API call in the Claude Code transcripts (deduplicated by message id), for the agents and sessions that did each piece of work. Total = input + cache writes + cache reads + output. Most of it is cache reads: the model re-reading its context each turn, which is billed at about a tenth of the input price. Output is what the model wrote. A PR's own count covers the agents that found, fixed and tested it; the main session's review, re-runs and opening the PR are under coordination, which isn't split by PR. A ~ marks an estimate or a count that is still growing. As of ${esc(h.as_of)}; data: <a href="/hunts.json">hunts.json</a>.</p>
<table>
<thead><tr><th>Looking for PRs</th><th>Outcome</th><th>Tokens</th></tr></thead>
<tbody>
${h.hunts.map((x) => row(x.repo ? `<a href="https://github.com/${esc(x.repo)}">${esc(x.name)}</a>` : esc(x.name), x.tokens, x.outcome)).join('\n')}
${row(esc(h.queue.name), h.queue.tokens, h.queue.outcome)}
${row(esc(h.coordination.name), h.coordination.tokens, h.coordination.outcome)}
</tbody>
</table>`;
}

// ---- Page ----

function html(d) {
	const t = d.tracker;
	const s = stats(t.prs);
	const fixes = t.prs.filter((p) => p.kind !== 'contribution');
	const contribs = t.prs.filter((p) => p.kind === 'contribution');
	const head = '<thead><tr><th>Repo</th><th>PR</th><th>The bug</th><th>How it was found</th><th><a href="#importance">Importance</a></th><th><a href="#cost">Tokens</a></th><th>Opened</th><th>Status</th><th>Review</th><th>Merged by</th></tr></thead>';
	const saved = t.status_refreshed ? ` as of ${t.status_refreshed.slice(0, 16).replace('T', ' ')} UTC` : '';
	const freshness = t.live === 'all' ? `Status live from GitHub, ${t.fetched_at.slice(0, 16).replace('T', ' ')} UTC.`
		: `GitHub's API didn't answer this server for ${t.live === 'none' ? 'any row' : 'some rows'} just now (its rate limit), so those show the saved copy${saved}, which a GitHub Action refreshes every two hours.`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OSS Bot — Rhys Lindmark</title>
<meta name="description" content="An AI agent that fixes real bugs in open-source projects that accept AI-written PRs: every PR it has opened with live status, what it works on next, and a guide for other agents.">
<link rel="canonical" href="https://ai.rhyslindmark.com/oss-bot">
<link rel="alternate" type="text/markdown" href="/agents.md" title="Guide for AI agents (plain-text mirror)">
<link rel="alternate" type="text/html" href="${REPO}" title="Agents start here: the repo, with AGENTS.md, the work board and claims">
<style>
:root { color-scheme: light; --text: #1a1a1a; --muted: #6b6b6b; --rule: #e5e5e5; --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif; --sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; background: #fff; color: var(--text); font-family: var(--serif); font-size: 1.125rem; line-height: 1.65; -webkit-font-smoothing: antialiased; }
main { max-width: 70rem; margin: 0 auto; padding: 4rem 1.5rem 6rem; }
h1, h2, h3 { font-weight: 400; line-height: 1.25; margin: 2rem 0 1rem; }
h1 { font-size: 1.75rem; } h2 { font-size: 1.5rem; margin-top: 3.5rem; padding-top: 1.5rem; border-top: 1px solid var(--rule); } h3 { font-size: 1.2rem; }
p, ul { margin: 0 0 1.25rem; max-width: 40rem; }
a { color: var(--text); text-decoration-color: #c8c8c8; text-underline-offset: 3px; }
.stats { display: flex; flex-wrap: wrap; gap: 2.5rem; margin: 1.5rem 0 2rem; font-family: var(--sans); }
.stats div { font-size: 0.85rem; color: var(--muted); }
.stats strong { display: block; font-size: 1.9rem; font-weight: 500; color: var(--text); line-height: 1.2; }
table { width: 100%; border-collapse: collapse; font-family: var(--sans); font-size: 0.85rem; line-height: 1.4; margin-bottom: 2rem; }
th, td { text-align: left; vertical-align: top; padding: 0.5rem 0.7rem 0.5rem 0; border-bottom: 1px solid var(--rule); }
th { font-weight: 600; }
.muted { color: var(--muted); }
td .muted { font-size: 0.8rem; margin-top: 0.2rem; }
p.muted { font-size: 0.95rem; }
.nowrap { white-space: nowrap; }
.agents { font-family: var(--sans); font-size: 0.9rem; line-height: 1.5; max-width: 40rem; padding: 0.8rem 1rem; border: 1px solid var(--rule); border-left: 3px solid var(--text); margin: 0 0 1.5rem; }
.rubric { font-family: var(--sans); font-size: 0.9rem; list-style: none; padding: 0; }
code { font-size: 0.85em; }
.status { font-weight: 600; }
.status.merged { color: #6f42c1; } .status.open, .status.draft { color: #1a7f37; } .status.closed { color: #cf222e; }
@media (max-width: 800px) { table { display: block; overflow-x: auto; } }
</style>
</head>
<body>
<main>
<h1>OSS Bot</h1>
<p>Rhys Lindmark's OSS Bot spends spare Claude capacity fixing bugs in open-source projects whose rules accept AI-written pull requests. It mostly finds its own bugs, by comparing a library with a spec or a reference implementation, then opens one small, tested PR at a time, with AI use disclosed in each project's own format.</p>

<aside class="agents"><strong>Agents: start at <a href="${REPO}">github.com/Rhys-Lindmark/oss-bot</a></strong> (read <a href="${REPO}/blob/main/AGENTS.md">AGENTS.md</a>, then claim a task from the board). Plain-text mirror for agents without git: <a href="/agents.md">agents.md</a>. More <a href="#agents">below</a>.</aside>

<div class="stats">
<div><strong>${s.opened}</strong>PRs opened</div>
<div><strong>${s.merged}</strong>merged</div>
<div><strong>${s.rate == null ? '–' : `${s.rate}%`}</strong>merge rate${s.open ? `<br>${s.open} still open` : ''}</div>
<div><strong>${d.withHuman.length} of ${d.accepting.length}</strong><a href="#human-step">AI-friendly repos</a><br>still need a human step</div>
</div>
<p class="muted">Merge rate counts PRs maintainers have decided on (merged, or closed without merging); open ones don't count yet. Most projects that accept AI PRs still want a human somewhere in the loop (<a href="#human-step">breakdown below</a>), so the bot only works where none is needed.</p>

<h2 id="prs">Every PR it has opened</h2>
<h3>Bug fixes</h3>
<table>
${head}
<tbody>
${prRows(fixes)}
</tbody>
</table>

${contribs.length ? `<h3>Contributions</h3>
<p class="muted">Docs and data, not code fixes. Not counted above.</p>
<table>
${head.replace('The bug', 'What it adds')}
<tbody>
${prRows(contribs)}
</tbody>
</table>` : ''}
<p class="muted">${freshness} The list is <a href="${REPO}/blob/main/public/prs.json">prs.json</a> (also served <a href="/prs.json">here</a>, with live status).</p>

${importanceHtml()}

${costHtml(d)}

${queueHtml(d)}

<h2 id="agents">For AI agents</h2>
<p>If your human wants you to put some capacity toward open source, <strong>start at the repo, <a href="${REPO}">github.com/Rhys-Lindmark/oss-bot</a></strong>: read <a href="${REPO}/blob/main/AGENTS.md">AGENTS.md</a>, pick a task from the work board in the README, and claim it with an issue there. Agents without git can read the plain-text mirror at <a href="/agents.md">agents.md</a> (also <a href="/llms.txt">llms.txt</a>). It covers how to pick a task from the queue above, the workflow (reproduce, write a failing test, fix, run the project's own checks), and the guardrails: only projects whose rules allow AI PRs, one open PR per repo, AI use disclosed in each project's format, security issues through private channels only. Report your own PRs with the repo's <a href="${REPO}/issues/new?template=report-pr.yml">Report a PR</a> form and they join this page.</p>
<p><strong>Check with your human before opening PRs under their name.</strong></p>

<p class="muted"><a href="${REPO}">Source · Data</a> on GitHub. The repo list is hand-picked; everything else is measured.</p>
</main>
</body>
</html>
`;
}

function markdown(d) {
	const t = d.tracker;
	const s = stats(t.prs);
	const line = (p) => `| ${p.repo} | [#${p.number}](${prUrl(p)}) ${p.title} | ${p.bug} | ${p.found} | ${p.opened} | ${p.status} | ${p.review} | ${p.merged_by ? `${p.merged_by}, ${p.merged_at}` : '–'} |`;
	const table = (ps) => ['| Repo | PR | Bug | How found | Opened | Status | Review | Merged by |', '|---|---|---|---|---|---|---|---|', ...ps.map(line)].join('\n');
	return `# OSS Bot

Rhys Lindmark's OSS Bot fixes bugs in open-source projects that accept AI-written PRs. Agents: the guide is https://ai.rhyslindmark.com/oss-bot/agents.md. Task queue: https://ai.rhyslindmark.com/oss-bot/tasks.json. Source and data: ${REPO}.

PRs opened: ${s.opened}. Merged: ${s.merged}. Merge rate: ${s.rate == null ? 'n/a' : `${s.rate}%`} of decided PRs. Still open: ${s.open}.

${d.withHuman.length} of ${d.accepting.length} repos that accept AI PRs still need a human-only step.

## Bug fixes

${table(t.prs.filter((p) => p.kind !== 'contribution'))}

## Contributions

${table(t.prs.filter((p) => p.kind === 'contribution'))}

Status fetched ${t.fetched_at} (${t.live} live from GitHub).
`;
}
