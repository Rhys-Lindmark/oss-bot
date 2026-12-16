#!/usr/bin/env node
// Triage each queued issue with TypeSafe's Jev: one request per issue, typed
// side questions (scripts/triage-questions.mjs), the decision made in code.
// Results go in scripts/task-triage-jev.json, cached by the issue's updatedAt
// and the questions version. A failed call is logged as an error and left out
// of the file, so the board falls back to the deepseek triage for that issue;
// it is never read as a "no".
//
// Needs TYPESAFE_API_KEY (locally: --env-file ~/.config/keys.env). Without it,
// the script exits quietly and the board keeps the cached results.
//
// Usage: node --env-file ~/.config/keys.env scripts/triage-jev.mjs [--all] [--dry ID] [--save DIR]

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENDPOINT, MODEL, PRICE_PER_MTOK, QUESTIONS_VERSION, MAX_BODY, MAX_COMMENT, MAX_COMMENTS, request, decide } from './triage-questions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(root, 'scripts/task-triage-jev.json');
const args = process.argv.slice(2);
const all = args.includes('--all');
const dry = args.includes('--dry') ? args[args.indexOf('--dry') + 1] : null;
const saveDir = args.includes('--save') ? args[args.indexOf('--save') + 1] : null;
const key = process.env.TYPESAFE_API_KEY;
if (!key && !dry) {
	console.error('triage-jev: no TYPESAFE_API_KEY, keeping cached results');
	process.exit(0);
}

const tasks = JSON.parse(readFileSync(join(root, 'public/tasks.json'), 'utf8')).tasks;
const cache = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : { tasks: {} };
cache._about = `Per-task triage by ${MODEL}: typed questions in scripts/triage-questions.mjs (version ${QUESTIONS_VERSION}), decision in code. decision: ready | look (an answer is unsettled) | out (reason given). p: each yes/no answer's probability. Written by scripts/triage-jev.mjs.`;

// What the repository holds, from its GitHub description, so a question like
// "does the fix belong in another repo?" can be judged (a monorepo can hold several apps).
const about = new Map();
const repoAbout = (repo) => {
	if (!about.has(repo)) {
		try { about.set(repo, execFileSync('gh', ['repo', 'view', repo, '--json', 'description', '-q', '.description'], { encoding: 'utf8' }).trim()); } catch { about.set(repo, ''); }
	}
	return about.get(repo);
};

const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n[cut at ${n} characters]` : s);

// What a person triaging the issue would look at, plus facts code already knows.
function stateFor(t, issue) {
	const reporter = issue.author?.login ?? 'unknown';
	const comments = (issue.comments ?? []).filter((c) => !c.isMinimized).slice(-MAX_COMMENTS).map((c) => ({
		author: c.author?.login ?? 'unknown',
		role: c.author?.login === reporter ? 'reporter' : MAINTAINER.has(c.authorAssociation) ? 'maintainer' : 'other',
		date: c.createdAt.slice(0, 10),
		text: clip(c.body ?? '', MAX_COMMENT),
	}));
	const facts = ['No open pull request links to this issue (checked by code).'];
	if ((t.partly_fixed_by ?? []).length) facts.push(`Merged pull requests that link to this issue: ${t.partly_fixed_by.map((n) => `#${n}`).join(', ')}.`);
	if ((issue.comments ?? []).length > MAX_COMMENTS) facts.push(`Only the latest ${MAX_COMMENTS} of ${issue.comments.length} comments are shown.`);
	const state = {
		issue: {
			repo: t.repo,
			repo_description: repoAbout(t.repo),
			number: t.number,
			title: issue.title,
			labels: issue.labels.map((l) => l.name),
			reporter,
			opened: issue.createdAt.slice(0, 10),
			body: clip(issue.body ?? '', MAX_BODY),
			comments,
		},
		facts,
	};
	if (!state.issue.labels.length) delete state.issue.labels;
	if (!state.issue.repo_description) delete state.issue.repo_description;
	if (!comments.length) delete state.issue.comments;
	return state;
}

const fetchIssue = (t) => JSON.parse(execFileSync('gh', ['issue', 'view', String(t.number), '-R', t.repo, '--json', 'title,body,labels,author,comments,updatedAt,createdAt'], { encoding: 'utf8' }));

async function ask(body) {
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			const r = await fetch(ENDPOINT, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
			if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 2000 * (attempt + 1))); continue; }
			const data = await r.json();
			if (!r.ok) throw new Error(`HTTP ${r.status}: ${JSON.stringify(data).slice(0, 200)}`);
			return data;
		} catch (e) {
			if (attempt === 2) throw e;
		}
	}
	throw new Error('no answer after 3 tries');
}

if (dry) {
	const t = tasks.find((x) => x.id === dry);
	if (!t) throw new Error(`${dry} is not in tasks.json`);
	console.log(JSON.stringify(request(stateFor(t, fetchIssue(t))), null, 2));
	process.exit(0);
}

if (saveDir) mkdirSync(saveDir, { recursive: true });
const todo = [];
for (const t of tasks) {
	let issue;
	try { issue = fetchIssue(t); } catch (e) { console.error(`  ${t.id}: ${e.message.split('\n')[0]}`); continue; }
	const prev = cache.tasks[t.id];
	if (!all && prev && prev.updated === issue.updatedAt && prev.version === QUESTIONS_VERSION) continue;
	todo.push([t, issue]);
}
console.error(`triage-jev: ${todo.length} of ${tasks.length} issues to ask`);
let tokens = 0, done = 0, failed = 0;
const ms = [];
const POOL = 4;
for (let i = 0; i < todo.length; i += POOL) {
	await Promise.all(todo.slice(i, i + POOL).map(async ([t, issue]) => {
		const body = request(stateFor(t, issue));
		if (saveDir) writeFileSync(join(saveDir, `${t.id.replace(/[/#]/g, '_')}.json`), JSON.stringify(body, null, 2));
		try {
			const t0 = Date.now();
			const data = await ask(body);
			ms.push(Date.now() - t0);
			tokens += data?.usage?.input_tokens ?? 0;
			cache.tasks[t.id] = { ...decide(data), updated: issue.updatedAt, version: QUESTIONS_VERSION };
			done++;
		} catch (e) {
			failed++;
			console.error(`  ERROR ${t.id}: ${e.message}`); // left out: the board falls back to deepseek for it
			delete cache.tasks[t.id];
		}
	}));
}
const live = new Set(tasks.map((t) => t.id));
for (const id of Object.keys(cache.tasks)) if (!live.has(id)) delete cache.tasks[id];
cache.model = MODEL;
cache.version = QUESTIONS_VERSION;
writeFileSync(OUT, JSON.stringify(cache, null, '\t') + '\n');
ms.sort((a, b) => a - b);
const pct = (q) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] : 0);
console.error(`triage-jev: ${done} answered, ${failed} failed, ${tokens} input tokens (~$${(tokens * PRICE_PER_MTOK / 1e6).toFixed(4)}), latency p50 ${pct(0.5)} ms, p90 ${pct(0.9)} ms`);
if (failed) process.exitCode = 1;
