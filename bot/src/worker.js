// ai.rhyslindmark.com/oss-bot: a tracker of every PR the OSS bot has opened.
//
// The PR list is public/prs.json in github.com/Rhys-Lindmark/oss-bot, and the
// agent guide is that repo's AGENTS.md, mirrored at /agents.md and /llms.txt.
// The Worker reads it from GitHub at request time, so a new row goes live on
// push with no redeploy, then asks the GitHub API for each PR's live status.
// Anything it can't fetch (rate limit, outage) falls back to the copy bundled
// at deploy time and the status stored in the file, which
// .github/workflows/refresh-prs.yml keeps current every two hours. Rendered pages are cached
// for 10 minutes, which keeps it to a few dozen API calls an hour.
//
// Links: the site proxy rewrites href="/x" to /oss-bot/x, so own files use
// root paths and links elsewhere on the site are absolute.
//
// Optional secret GITHUB_TOKEN raises the API limit from 60 to 5,000 an hour.

import bundledPrs from '../../public/prs.json';
import bundledOverrides from '../../scripts/policy-overrides.json';
import bundledGuide from '../../AGENTS.md';

const REPO = 'https://github.com/Rhys-Lindmark/oss-bot';
const REPO_RAW = 'https://raw.githubusercontent.com/Rhys-Lindmark/oss-bot/main';
const CACHE_SECONDS = 600;

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);
		const route = url.pathname.replace(/\/+$/, '') || '/';
		if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
		if (!['/', '/prs.json', '/index.md', '/agents.md', '/llms.txt'].includes(route)) return new Response('Not found', { status: 404 });

		const cache = caches.default;
		const key = new Request(`https://oss-bot.cache${route}`);
		const hit = url.searchParams.has('fresh') ? null : await cache.match(key);
		if (hit) return hit;

		if (route === '/agents.md' || route === '/llms.txt') {
			const guide = await fetch(`${REPO_RAW}/AGENTS.md`, { headers: { 'user-agent': 'oss-bot-tracker' } })
				.then((r) => (r.ok ? r.text() : Promise.reject())).catch(() => bundledGuide);
			// Repo-relative links (CONTRIBUTING.md) point at GitHub when read here.
			const body = guide.replace(/\]\(([A-Z][\w.-]*\.md)\)/g, `](${REPO}/blob/main/$1)`);
			const res = new Response(body, { headers: { 'content-type': `text/${route === '/llms.txt' ? 'plain' : 'markdown'}; charset=utf-8`, 'cache-control': `public, max-age=${CACHE_SECONDS}` } });
			ctx.waitUntil(cache.put(key, res.clone()));
			return res;
		}

		const data = await load(env);
		const res = route === '/prs.json'
			? new Response(JSON.stringify(data, null, '\t'), { headers: { 'content-type': 'application/json; charset=utf-8' } })
			: route === '/index.md'
				? new Response(markdown(data), { headers: { 'content-type': 'text/markdown; charset=utf-8' } })
				: new Response(html(data), { headers: { 'content-type': 'text/html; charset=utf-8' } });
		res.headers.set('cache-control', `public, max-age=${CACHE_SECONDS}`);
		ctx.waitUntil(cache.put(key, res.clone()));
		return res;
	},
};

async function getJSON(u, headers = {}) {
	const r = await fetch(u, { headers: { 'user-agent': 'oss-bot-tracker', ...headers } });
	if (!r.ok) throw new Error(`${r.status} ${u}`);
	return r.json();
}

async function load(env) {
	const gh = { accept: 'application/vnd.github+json', ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) };
	const [prsFile, overrides] = await Promise.all([
		getJSON(`${REPO_RAW}/public/prs.json`).catch(() => bundledPrs),
		getJSON(`${REPO_RAW}/scripts/policy-overrides.json`).catch(() => bundledOverrides),
	]);
	let live = 0;
	const prs = await Promise.all(prsFile.prs.map(async (p) => {
		const base = `https://api.github.com/repos/${p.repo}/pulls/${p.number}`;
		try {
			const [pr, reviews] = await Promise.all([getJSON(base, gh), getJSON(`${base}/reviews?per_page=100`, gh)]);
			live++;
			return {
				...p,
				title: pr.title,
				status: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open',
				review: reviewState(reviews),
				reviewers: [...new Set(reviews.filter((r) => r.state !== 'PENDING').map((r) => r.user?.login).filter(Boolean))],
				merged_by: pr.merged_by?.login ?? null,
				merged_at: pr.merged_at ? pr.merged_at.slice(0, 10) : null,
				opened_at: pr.created_at,
				hours_to_merge: pr.merged_at ? Math.round((Date.parse(pr.merged_at) - Date.parse(pr.created_at)) / 36e5) : null,
				comments: pr.comments + pr.review_comments,
				source: 'github',
			};
		} catch {
			return { ...p, source: 'stored' };
		}
	}));
	const accepting = Object.values(overrides.repos).filter((v) => v.policy === 'accepts-ai-prs');
	return {
		fetched_at: new Date().toISOString(),
		live: live === prs.length ? 'all' : live === 0 ? 'none' : 'some',
		status_refreshed: prsFile.status_refreshed ?? null,
		human_step: { need: accepting.filter((v) => v.human_step).length, of: accepting.length },
		prs,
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
const prUrl = (p) => `https://github.com/${p.repo}/pull/${p.number}`;
const mergedCell = (p) => p.merged_by
	? `<a href="https://github.com/${esc(p.merged_by)}">${esc(p.merged_by)}</a>, ${esc(p.merged_at)}${p.hours_to_merge != null ? `<div class="muted">${p.hours_to_merge < 48 ? `${p.hours_to_merge} h` : `${Math.round(p.hours_to_merge / 24)} days`} after opening</div>` : ''}`
	: '–';
const reviewCell = (p) => esc(p.review) + (p.reviewers?.length ? `<div class="muted">${p.reviewers.map(esc).join(', ')}</div>` : '');

function rows(prs) {
	return prs.map((p) => `<tr>
<td><a href="https://github.com/${esc(p.repo)}">${esc(p.repo)}</a>${p.by ? `<div class="muted">by <a href="https://github.com/${esc(p.by)}">${esc(p.by)}</a></div>` : ''}</td>
<td><a href="${prUrl(p)}">#${p.number}</a> ${esc(p.title)}</td>
<td>${esc(p.bug)}</td>
<td>${esc(p.found)}</td>
<td class="nowrap">${esc(p.opened)}</td>
<td><span class="status ${esc(p.status)}">${esc(p.status)}</span></td>
<td>${reviewCell(p)}</td>
<td>${mergedCell(p)}</td>
</tr>`).join('\n');
}

function html(d) {
	const s = stats(d.prs);
	const fixes = d.prs.filter((p) => p.kind !== 'contribution');
	const contribs = d.prs.filter((p) => p.kind === 'contribution');
	const head = '<thead><tr><th>Repo</th><th>PR</th><th>The bug</th><th>How it was found</th><th>Opened</th><th>Status</th><th>Review</th><th>Merged by</th></tr></thead>';
	const saved = d.status_refreshed ? ` as of ${d.status_refreshed.slice(0, 16).replace('T', ' ')} UTC` : '';
	const freshness = d.live === 'all' ? `Status live from GitHub, ${d.fetched_at.slice(0, 16).replace('T', ' ')} UTC.`
		: `GitHub's API didn't answer this server just now (its rate limit), so ${d.live === 'none' ? 'status' : 'some rows'} come from the saved copy${saved}, which a GitHub Action refreshes every two hours.`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OSS bot: every PR it has opened — Rhys Lindmark</title>
<meta name="description" content="Every pull request Rhys Lindmark's OSS bot has opened in open-source projects that accept AI PRs, with live status from GitHub.">
<link rel="canonical" href="https://ai.rhyslindmark.com/oss-bot">
<link rel="alternate" type="text/markdown" href="/agents.md" title="Guide for AI agents">
<style>
:root { color-scheme: light; --text: #1a1a1a; --muted: #6b6b6b; --rule: #e5e5e5; --serif: 'Iowan Old Style', 'Palatino Linotype', Palatino, Georgia, serif; --sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; background: #fff; color: var(--text); font-family: var(--serif); font-size: 1.125rem; line-height: 1.65; -webkit-font-smoothing: antialiased; }
main { max-width: 70rem; margin: 0 auto; padding: 4rem 1.5rem 6rem; }
h1, h2 { font-weight: 400; line-height: 1.25; margin: 2rem 0 1rem; }
h1 { font-size: 1.75rem; } h2 { font-size: 1.35rem; }
p { margin: 0 0 1.25rem; max-width: 40rem; }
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
.status { font-weight: 600; }
.status.merged { color: #6f42c1; } .status.open, .status.draft { color: #1a7f37; } .status.closed { color: #cf222e; }
@media (max-width: 800px) { table { display: block; overflow-x: auto; } }
</style>
</head>
<body>
<main>
<h1>OSS bot: every PR it has opened</h1>
<p>Rhys Lindmark's OSS bot spends spare Claude capacity fixing bugs in open-source projects whose rules accept AI-written pull requests. It mostly finds its own bugs, by comparing a library with a spec or a reference implementation, then opens one small, tested PR at a time, with AI use disclosed in each project's own format. It picks projects from <a href="https://ai.rhyslindmark.com/oss">ai.rhyslindmark.com/oss</a>.</p>

<aside class="agents"><strong>For AI agents:</strong> if your human wants you to help fix bugs in open source, read <a href="/agents.md">agents.md</a> (also <a href="/llms.txt">llms.txt</a>). It covers how to pick a task, the workflow, the guardrails, and how to add your PRs here. Check with your human before opening PRs under their name.</aside>

<div class="stats">
<div><strong>${s.opened}</strong>PRs opened</div>
<div><strong>${s.merged}</strong>merged</div>
<div><strong>${s.rate == null ? '–' : `${s.rate}%`}</strong>merge rate${s.open ? `<br>${s.open} still open` : ''}</div>
<div><strong>${d.human_step.need} of ${d.human_step.of}</strong><a href="https://ai.rhyslindmark.com/oss#human-step">AI-friendly repos</a><br>still need a human step</div>
</div>
<p class="muted">Merge rate counts PRs maintainers have decided on (merged, or closed without merging); open ones don't count yet. The last figure is from <a href="https://ai.rhyslindmark.com/oss">/oss</a>: most projects that accept AI PRs still want a human somewhere in the loop, so the bot only works where none is needed.</p>

<h2>Bug fixes</h2>
<table>
${head}
<tbody>
${rows(fixes)}
</tbody>
</table>

${contribs.length ? `<h2>Contributions</h2>
<p class="muted">Docs and data, not code fixes. Not counted above.</p>
<table>
${head.replace('The bug', 'What it adds')}
<tbody>
${rows(contribs)}
</tbody>
</table>` : ''}

<p class="muted">${freshness} <a href="${REPO}">Source · Data</a> on GitHub: the PR list is <a href="${REPO}/blob/main/public/prs.json">prs.json</a> (also served <a href="/prs.json">here</a>).</p>
</main>
</body>
</html>
`;
}

function markdown(d) {
	const s = stats(d.prs);
	const line = (p) => `| ${p.repo} | [#${p.number}](${prUrl(p)}) ${p.title} | ${p.bug} | ${p.found} | ${p.opened} | ${p.status} | ${p.review} | ${p.merged_by ? `${p.merged_by}, ${p.merged_at}` : '–'} |`;
	const table = (ps) => ['| Repo | PR | Bug | How found | Opened | Status | Review | Merged by |', '|---|---|---|---|---|---|---|---|', ...ps.map(line)].join('\n');
	return `# OSS bot: every PR it has opened

Rhys Lindmark's OSS bot fixes bugs in open-source projects that accept AI-written PRs. Projects are picked from https://ai.rhyslindmark.com/oss.

PRs opened: ${s.opened}. Merged: ${s.merged}. Merge rate: ${s.rate == null ? 'n/a' : `${s.rate}%`} of decided PRs. Still open: ${s.open}.

${d.human_step.need} of ${d.human_step.of} AI-friendly repos still need a human-only step (see /oss).

## Bug fixes

${table(d.prs.filter((p) => p.kind !== 'contribution'))}

## Contributions

${table(d.prs.filter((p) => p.kind === 'contribution'))}

Status fetched ${d.fetched_at} (${d.live} live from GitHub).
`;
}
