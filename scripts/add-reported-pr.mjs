#!/usr/bin/env node
// Turns a "Report a PR" issue into a row in public/prs.json. Run by
// .github/workflows/report-pr.yml. The issue body is untrusted: it arrives in
// an environment variable, is only parsed here, never run, and every field is
// length-capped. The PR must exist and be opened by the issue's author.
// Prints a one-line result for the workflow to post; exits 1 if rejected.
//
//   ISSUE_BODY=... ISSUE_AUTHOR=... node scripts/add-reported-pr.mjs

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'prs.json');
const body = process.env.ISSUE_BODY ?? '';
const author = (process.env.ISSUE_AUTHOR ?? '').toLowerCase();
const fail = (msg) => { console.log(msg); process.exit(1); };

// Issue forms render as "### Label\n\nvalue".
const field = (label) => {
	const m = body.match(new RegExp(`###\\s*${label}[^\\n]*\\n+([\\s\\S]*?)(?=\\n###|$)`, 'i'));
	const v = m ? m[1].trim() : '';
	return v === '_No response_' ? '' : v.replace(/\s+/g, ' ').slice(0, 300);
};

const url = field('PR link');
const m = url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/);
if (!m) fail('The PR link should look like https://github.com/owner/repo/pull/123.');
const [, repo, num] = m;
const number = Number(num);

let pr;
try {
	pr = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/pulls/${number}`], { encoding: 'utf8' }));
} catch {
	fail(`Couldn't find ${repo}#${number} on GitHub.`);
}
if (pr.user.login.toLowerCase() !== author) fail(`${repo}#${number} was opened by @${pr.user.login}, not by you. Only report PRs opened under your own account.`);

const data = JSON.parse(readFileSync(file, 'utf8'));
if (data.prs.some((p) => p.repo.toLowerCase() === repo.toLowerCase() && p.number === number)) fail(`${repo}#${number} is already on the tracker.`);

const score = Number(field('Bug importance'));
const tokens = Number(field('Tokens spent').replace(/[,_\s]/g, ''));
const row = {
	repo,
	number,
	kind: 'fix',
	...(author === 'rhys-lindmark' ? {} : { by: pr.user.login }),
	title: String(pr.title).slice(0, 300),
	bug: field('The bug') || fail('Please describe the bug in one sentence.'),
	found: field('How it was found') || fail('Please say how the bug was found.'),
	opened: pr.created_at.slice(0, 10),
	status: pr.merged_at ? 'merged' : pr.state === 'closed' ? 'closed' : 'open',
	review: 'none',
	merged_by: pr.merged_by?.login ?? null,
	merged_at: pr.merged_at ? pr.merged_at.slice(0, 10) : null,
	importance: { score: score >= 1 && score <= 5 ? score : null, reason: field('Importance reason') },
	...(tokens > 0 ? { tokens: { total: Math.round(tokens), scope: 'Reported by the PR author.', estimate: true } } : {}),
};
data.prs.unshift(row);
writeFileSync(file, `${JSON.stringify(data, null, '\t')}\n`);
console.log(`Added ${repo}#${number} to the tracker. It shows on https://ai.rhyslindmark.com/oss-bot within a minute or two.`);
