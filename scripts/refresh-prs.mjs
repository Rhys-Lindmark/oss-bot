#!/usr/bin/env node
// Refreshes the stored status fields in public/prs.json from the GitHub API.
// The /oss-bot Worker asks GitHub live, but unauthenticated calls from
// Cloudflare's shared IPs are often rate-limited; then it shows these stored
// fields, so a scheduled Action keeps them current. Needs an authenticated gh.
//
//   node scripts/refresh-prs.mjs

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'prs.json');
const data = JSON.parse(readFileSync(file, 'utf8'));
const api = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8' }));

// Same rule as bot/src/worker.js: each reviewer's latest verdict counts.
function reviewState(reviews) {
	const last = new Map();
	for (const r of reviews) if (['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'].includes(r.state)) {
		const prev = last.get(r.user?.login);
		if (r.state !== 'COMMENTED' || !prev) last.set(r.user?.login, r.state);
	}
	const s = [...last.values()];
	return s.includes('CHANGES_REQUESTED') ? 'changes requested' : s.includes('APPROVED') ? 'approved' : s.length ? 'commented' : 'none';
}

for (const p of data.prs) {
	const base = `repos/${p.repo}/pulls/${p.number}`;
	try {
		const pr = api(base);
		const reviews = api(`${base}/reviews?per_page=100`);
		p.stars = api(`repos/${p.repo}`).stargazers_count;
		Object.assign(p, {
			title: pr.title,
			status: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open',
			review: reviewState(reviews),
			reviewers: [...new Set(reviews.filter((r) => r.state !== 'PENDING').map((r) => r.user?.login).filter(Boolean))],
			merged_by: pr.merged_by?.login ?? null,
			merged_at: pr.merged_at ? pr.merged_at.slice(0, 10) : null,
			hours_to_merge: pr.merged_at ? Math.round((Date.parse(pr.merged_at) - Date.parse(pr.created_at)) / 36e5) : null,
		});
	} catch (e) {
		console.error(`skipped ${p.repo}#${p.number}: ${e.message.split('\n')[0]}`);
	}
}
data.status_refreshed = new Date().toISOString();
writeFileSync(file, `${JSON.stringify(data, null, '\t')}\n`);
console.error(`refreshed ${data.prs.length} PRs`);
