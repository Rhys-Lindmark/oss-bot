#!/usr/bin/env node
// Reads each queued task's issue and asks a cheap open-weight model five things
// a label can't tell you: is it really a bug, does it give steps to reproduce,
// does it need special hardware or an OS, is it still waiting on triage, and a
// one-line summary. Results go in scripts/task-triage.json, keyed by task id and
// cached by the issue's updatedAt, so only new or changed issues cost anything.
// board.mjs reads that file; tasks with no triage yet fall back to heuristics.
//
// Needs OPENROUTER_API_KEY (locally: --env-file ~/.config/keys.env). Without it,
// the script exits quietly and the board keeps the cached results.
//
// Usage: node --env-file ~/.config/keys.env scripts/triage.mjs [--all]

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// deepseek/deepseek-v4.1-flash-1017 on OpenRouter: the cheap, good open-weight
// pick in Rhys's CLAUDE.md, used across his projects so results stay comparable.
// $0.045 in / $0.25 out per million tokens, re-checked 2026-12-16.
const MODEL = 'deepseek/deepseek-v4.1-flash-1017';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(root, 'scripts/task-triage.json');
const all = process.argv.includes('--all');
const key = process.env.OPENROUTER_API_KEY;
if (!key) {
	console.error('triage: no OPENROUTER_API_KEY, keeping cached results');
	process.exit(0);
}

const tasks = JSON.parse(readFileSync(join(root, 'public/tasks.json'), 'utf8')).tasks;
const cache = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : { _about: '', tasks: {} };
cache._about = `Per-task triage by ${MODEL} from each issue's title, labels and body (cached by updatedAt). kind: bug | feature | question | umbrella | other. repro: concrete (exact steps or a failing input) | partial | none. needs: hardware or OS needed beyond an ordinary Mac or Linux machine, or null. awaiting: waiting on the reporter, triage, a decision or another PR. taken: someone said in a comment they're on it. resolved: a comment says it's fixed or a duplicate. external_file: only reproducible from a file behind an outside link. wrong_repo: the fix belongs in another repository. Written by scripts/triage.mjs.`;

const PROMPT = `You triage GitHub issues for coding agents that will try to reproduce and fix them on an ordinary Mac or Linux machine with no special hardware.
Answer with JSON only, no prose:
{"kind":"bug|feature|question|umbrella|other","repro":"concrete|partial|none","needs":null or "short phrase","awaiting":true|false,"taken":true|false,"resolved":true|false,"external_file":true|false,"wrong_repo":true|false,"summary":"<= 15 words"}
- kind: "bug" only if current behaviour is wrong (crash, wrong output, regression). A request for new behaviour is "feature" even if labeled bug. A list of many items or a tracking issue is "umbrella".
- repro: "concrete" if it gives exact steps, a code snippet, a failing input or a file; "partial" if it describes the trigger loosely; "none" if too vague to try.
- needs: hardware or OS a normal Mac/Linux dev box lacks (e.g. "Windows", "Wayland desktop", "FreeBSD", "GPU with CUDA", "camera", "a specific printer"). null if a Mac or Linux box suffices.
- awaiting: true if it is waiting on the reporter, on triage, on a maintainer decision (including a design question the reporter asks before a fix), or on another PR or issue landing first; or a maintainer doubted it is wanted.
- taken: true if a comment says someone is working on it or wants to pick it up ("I'd like to take this", "working on this") and nothing shows they gave up.
- resolved: true if a comment says it is already fixed, no longer happens, or a duplicate.
- external_file: true if the only way to reproduce is a file behind an outside link (Google Drive, Dropbox, a private deck), not attached or describable.
- wrong_repo: true if the fix clearly belongs in another repository (e.g. a translation repo, a shared library, or another app).`;

async function ask(issue) {
	const body = (issue.body || '').slice(0, 6000);
	const comments = (issue.comments || []).slice(-4).map((c) => `[${c.author?.login}] ${(c.body || '').slice(0, 600)}`).join('\n');
	const user = `Title: ${issue.title}\nLabels: ${issue.labels.map((l) => l.name).join(', ') || 'none'}\nAuthor: ${issue.author?.login}\n\nBody:\n${body}\n\nLatest comments:\n${comments || 'none'}`;
	for (let attempt = 0; attempt < 3; attempt++) {
		const t0 = Date.now();
		const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
			method: 'POST',
			headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-title': 'oss-bot triage' },
			body: JSON.stringify({ model: MODEL, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: PROMPT }, { role: 'user', content: user }] }),
		});
		if (!r.ok) { await new Promise((s) => setTimeout(s, 2000 * (attempt + 1))); continue; }
		const j = await r.json();
		const text = j.choices?.[0]?.message?.content ?? '';
		try {
			const v = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
			return { kind: v.kind, repro: v.repro, needs: v.needs || null, awaiting: !!v.awaiting, taken: !!v.taken, resolved: !!v.resolved, external_file: !!v.external_file, wrong_repo: !!v.wrong_repo, summary: String(v.summary || '').slice(0, 140), usage: j.usage, ms: Date.now() - t0 };
		} catch { /* retry */ }
	}
	return null;
}

const fetchIssue = (t) => JSON.parse(execFileSync('gh', ['issue', 'view', String(t.number), '-R', t.repo, '--json', 'title,body,labels,author,comments,updatedAt,state'], { encoding: 'utf8' }));

let done = 0, inTok = 0, outTok = 0;
const ms = [];
const queue = tasks.filter((t) => all || !cache.tasks[t.id]);
const todo = [];
for (const t of tasks) {
	let issue;
	try { issue = fetchIssue(t); } catch (e) { console.error(`  ${t.id}: ${e.message.split('\n')[0]}`); continue; }
	const prev = cache.tasks[t.id];
	if (!all && prev && prev.updated === issue.updatedAt) continue;
	todo.push([t, issue]);
}
console.error(`triage: ${todo.length} of ${tasks.length} issues new or changed (${queue.length} never triaged)`);
const POOL = 6;
for (let i = 0; i < todo.length; i += POOL) {
	await Promise.all(todo.slice(i, i + POOL).map(async ([t, issue]) => {
		const v = await ask(issue);
		if (!v) { console.error(`  ${t.id}: no answer`); return; }
		inTok += v.usage?.prompt_tokens ?? 0; outTok += v.usage?.completion_tokens ?? 0;
		ms.push(v.ms);
		delete v.usage;
		delete v.ms;
		cache.tasks[t.id] = { ...v, updated: issue.updatedAt };
		done++;
	}));
}
// Drop entries for tasks no longer queued.
const live = new Set(tasks.map((t) => t.id));
for (const id of Object.keys(cache.tasks)) if (!live.has(id)) delete cache.tasks[id];
cache.model = MODEL;
writeFileSync(OUT, JSON.stringify(cache, null, '\t') + '\n');
ms.sort((a, b) => a - b);
const pct = (q) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] : 0);
console.error(`triage: ${done} triaged, ${inTok} in / ${outTok} out tokens (~$${((inTok * 0.045 + outTok * 0.25) / 1e6).toFixed(4)}), latency p50 ${pct(0.5)} ms, p90 ${pct(0.9)} ms`);
