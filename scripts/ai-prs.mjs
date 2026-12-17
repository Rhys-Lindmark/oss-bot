#!/usr/bin/env node
// How many pull requests to popular open-source repos carry an AI-tool marker?
// Measures it from GitHub data alone and writes data/ai-prs.json (aggregates + hand-check samples)
// and data/ai-prs-hits.jsonl.gz (one line per PR with any raw hit, so the counts can be recomputed
// with a different detector set). The metric is a lower bound: most AI use leaves no marker.
//
// Reproduce (needs an authenticated `gh` CLI; no other deps, no LLM calls, read-only):
//
//   node scripts/ai-prs.mjs --end 2026-11 --months 12 --seed 42 --cache /tmp/ai-prs-cache
//
// The run takes 1-3 hours and roughly 10k GraphQL points (two hourly budgets). It is resumable:
// each repo's result is cached in --cache, so rerunning the same command picks up where it
// stopped. Other flags: --concurrency 3 (parallel gh calls), --reserve 600 (GraphQL points to
// leave for other tools sharing the token), --limit N (only the first N repos, for a smoke test),
// --report-only (rebuild the outputs and the report from the cache, no API calls),
// --search-delay 3000 (ms between search calls; use >= 3000 when another crawler shares the token),
// --repos owner/a,owner/b (only these repos), --resume-from data/ai-prs.partial.json (rebuild the cache
// from a saved partial run, then continue). While some repos are still missing, the outputs go to
// data/ai-prs.partial.json (with per-repo progress and resume state) instead of data/ai-prs.json.
//
// Method in brief (the full text goes into the output's `method` field):
//   1. Sample: every repo in candidates.json and policy-overrides.json, plus the most-starred repos
//      per language that merged >= 30 PRs in the last 90 days (awesome-lists, docs/educational
//      collections, mirrors and archived repos excluded).
//   2. PRs: GraphQL search `repo:X is:pr is:closed created:<month>` per calendar month. Months with
//      <= 300 closed PRs are read in full; bigger months are sampled as the first 100 PRs (by
//      creation time) in each of three ~10-day windows, and weighted back up by each window's count.
//   3. Signals per PR (see classify()). Headline = "PRs with an AI-tool marker": any of the Agent
//      Developer Survey's five main detectors (claude_code footer, codex/ branch without that footer,
//      copilot-swe-agent / devin-ai-integration / cursor app authors). Each detector is also counted
//      on its own, and lower-confidence signals (branch prefixes, Co-authored-by trailers, AI labels,
//      plus this script's extra footer/link/trailer/disclosure detectors) are recorded separately.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync, gzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
	const i = argv.indexOf(`--${name}`);
	if (i === -1) return dflt;
	const v = argv[i + 1];
	return v === undefined || v.startsWith('--') ? true : v;
};
const END_MONTH = arg('end', lastCompleteMonth());
const N_MONTHS = Number(arg('months', 12));
const SEED = Number(arg('seed', 42));
const CACHE = arg('cache', join(tmpdir(), 'ai-prs-cache'));
const CONCURRENCY = Number(arg('concurrency', 3));
const RESERVE = Number(arg('reserve', 600));
const LIMIT = arg('limit', null) ? Number(arg('limit')) : null;
const REPORT_ONLY = !!arg('report-only', false);
const SEARCH_DELAY = Number(arg('search-delay', 0)); // ms between search calls (all GraphQL calls here are searches)
const ONLY_REPOS = arg('repos', null) ? String(arg('repos')).split(',').map((x) => x.trim()) : null;
const RESUME_FROM = arg('resume-from', null);
const PARTIAL_OUT = join(root, 'data', 'ai-prs.partial.json');
const OUT = join(root, 'data', 'ai-prs.json');
const HITS_OUT = join(root, 'data', 'ai-prs-hits.jsonl.gz');
const MONTH_CAP = 300; // max PRs read per repo per month
const PAGE = 100;
const MIN_MERGED_90D = 30;
const SAMPLE_N = 60;

// Extra repos beyond candidates/overrides: the top repos by stars per language (search order),
// skipping ones already included, until this many new repos per language pass the filters.
const LANG_QUOTA = {
	JavaScript: 18, TypeScript: 25, Python: 25, Rust: 18, Go: 18, Java: 12, Kotlin: 8, C: 10, 'C++': 15, Ruby: 8, PHP: 8,
};
const ECOSYSTEM = {
	JavaScript: 'JS/TS', TypeScript: 'JS/TS', Python: 'Python', Rust: 'Rust', Go: 'Go', Java: 'Java/Kotlin', Kotlin: 'Java/Kotlin',
	C: 'C/C++', 'C++': 'C/C++', Ruby: 'Ruby', PHP: 'PHP',
};

const started = Date.now();
const stats = { calls: 0, graphql_cost: 0, rest_calls: 0, retries: 0 };
let rl = { remaining: 5000, resetAt: 0 };

// ---------- small utils ----------
function lastCompleteMonth() {
	const d = new Date();
	d.setUTCDate(1);
	d.setUTCMonth(d.getUTCMonth() - 1);
	return d.toISOString().slice(0, 7);
}
function monthsBack(end, n) {
	const [y, m] = end.split('-').map(Number);
	const out = [];
	for (let i = n - 1; i >= 0; i--) {
		const d = new Date(Date.UTC(y, m - 1 - i, 1));
		out.push(d.toISOString().slice(0, 7));
	}
	return out;
}
const lastDay = (ym) => {
	const [y, m] = ym.split('-').map(Number);
	return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(`[${((Date.now() - started) / 60000).toFixed(1)}m]`, ...a);
const safe = (repo) => repo.replace('/', '__');
function mulberry32(a) {
	return () => {
		a |= 0; a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

// ---------- gh with rate-limit handling ----------
function ghRaw(args) {
	return new Promise((resolve) => {
		execFile('gh', args, { encoding: 'utf8', maxBuffer: 256 << 20, timeout: 120000 }, (err, stdout, stderr) => {
			resolve({ err, stdout, stderr });
		});
	});
}

async function waitForBudget() {
	while (rl.remaining < RESERVE) {
		const ms = rl.resetAt * 1000 - Date.now() + 5000;
		if (ms <= 0) { await refreshRateLimit(); if (rl.remaining >= RESERVE) break; await sleep(30000); continue; }
		log(`GraphQL budget low (${rl.remaining} left); sleeping ${(ms / 60000).toFixed(1)} min until reset`);
		await sleep(Math.min(ms, 10 * 60000));
		await refreshRateLimit();
	}
}

async function refreshRateLimit() {
	const { err, stdout } = await ghRaw(['api', 'rate_limit']);
	stats.rest_calls++; // rate_limit itself doesn't count against limits
	if (err) return;
	const g = JSON.parse(stdout).resources.graphql;
	rl = { remaining: g.remaining, resetAt: g.reset };
}

// Global spacing between search calls, shared by all workers (reserve a slot synchronously, then wait).
let nextSearchAt = 0;
async function spaceSearch() {
	if (!SEARCH_DELAY) return;
	const now = Date.now();
	const at = Math.max(now, nextSearchAt);
	nextSearchAt = at + SEARCH_DELAY;
	if (at > now) await sleep(at - now);
}

async function gql(query, vars = {}, tries = 7, ctx = null) {
	for (let attempt = 1; ; attempt++) {
		await waitForBudget();
		await spaceSearch();
		const args = ['api', 'graphql', '-f', `query=${query}`];
		for (const [k, v] of Object.entries(vars)) if (v !== undefined && v !== null) args.push('-f', `${k}=${v}`);
		stats.calls++;
		if (ctx) ctx.calls++;
		const { err, stdout, stderr } = await ghRaw(args);
		let json = null;
		try { json = JSON.parse(stdout); } catch {}
		if (json?.data?.rateLimit) {
			rl = { remaining: json.data.rateLimit.remaining, resetAt: Date.parse(json.data.rateLimit.resetAt) / 1000 };
			stats.graphql_cost += json.data.rateLimit.cost;
			if (ctx) ctx.cost += json.data.rateLimit.cost;
		}
		if (!err && json?.data && !json.errors) return json.data;
		// A deleted commit-author account gives NOT_FOUND on commit.author.user; the rest of the page is fine.
		if (json?.data && json.errors?.every((e) => e.type === 'NOT_FOUND' && (e.path || []).includes('user'))) return json.data;
		const msg = `${stderr || ''} ${JSON.stringify(json?.errors || '')}`.slice(0, 400);
		if (attempt >= tries) throw new Error(`gql failed after ${attempt} tries: ${msg}`);
		stats.retries++;
		let wait = Math.min(2 ** attempt * 5000, 300000);
		if (/secondary rate|abuse/i.test(msg)) wait = Math.max(wait, 90000 * attempt);
		else if (/rate limit/i.test(msg)) { await refreshRateLimit(); wait = Math.max(wait, rl.resetAt * 1000 - Date.now() + 5000); }
		log(`retry ${attempt} in ${Math.round(wait / 1000)}s: ${msg.replace(/\s+/g, ' ').slice(0, 160)}`);
		await sleep(wait);
	}
}

async function rest(path, fields) {
	for (let attempt = 1; ; attempt++) {
		const args = ['api', '-X', 'GET', path];
		for (const [k, v] of Object.entries(fields)) args.push('-f', `${k}=${v}`);
		await spaceSearch();
		stats.rest_calls++;
		const { err, stdout, stderr } = await ghRaw(args);
		if (!err) return JSON.parse(stdout);
		if (attempt >= 5) throw new Error(`rest ${path} failed: ${stderr}`);
		log(`rest retry ${attempt}: ${stderr.slice(0, 120)}`);
		await sleep(attempt * 30000); // search API: 30 req/min
	}
}

// =====================================================================================
// Classification. Everything here is a pure function of one PR, so it can be hand-checked.
// =====================================================================================

// (a) Bot accounts that are AI coding agents. GraphQL drops the "[bot]" suffix from Bot logins.
// Only matched when __typename is Bot, so a human called "claude" never counts.
const AGENT_BOTS = {
	'copilot-swe-agent': 'copilot', copilot: 'copilot', 'github-copilot': 'copilot',
	'devin-ai-integration': 'devin', 'google-labs-jules': 'other', claude: 'claude', 'claude-code': 'claude', 'anthropic-claude': 'claude',
	cursor: 'cursor', 'cursor-agent': 'cursor', 'chatgpt-codex-connector': 'codex', 'openai-codex': 'codex', codex: 'codex',
	'openhands-ai': 'openhands', 'openhands-agent': 'openhands', 'all-hands-ai': 'openhands', 'sweep-ai': 'sweep', 'sweep-nightly': 'sweep',
	coderabbitai: 'coderabbit', 'codegen-sh': 'codegen', 'seer-by-sentry': 'sentry-seer', 'amazon-q-developer': 'amazon-q',
	'gemini-code-assist': 'gemini', 'google-gemini': 'gemini', 'factory-droid': 'factory', 'ellipsis-dev': 'ellipsis', 'sourcery-ai': 'sourcery',
	'codeflash-ai': 'codeflash', tembo: 'tembo', 'tembo-io': 'tembo', 'cosine-sh': 'cosine', mentatbot: 'mentat', 'kiro-agent': 'kiro',
	'warp-agent': 'warp', opencode: 'opencode', 'opencode-agent': 'opencode', 'qodo-merge-pro': 'qodo', 'jazzberry-ai': 'jazzberry',
	'zencoder-ai': 'zencoder', 'augmentcode': 'augment', 'roomote': 'roo', 'kilo-code-bot': 'kilo', 'blackbox-ai': 'blackbox', 'junie-agent': 'junie',
};
// Human-type (User) accounts that are run by an agent product.
const AGENT_USERS = { 'openhands-agent': 'openhands' };

// Non-agent automation: dependency bots, CI, release, translation, formatting bots.
// Any other Bot-type author also lands here. User accounts named *bot / *-robot are treated as bots too.
const BOTLIKE_USER = /(^|[-_])(bot|robot)$|bot$|\[bot\]$|^(renovate|dependabot|greenkeeper|snyk|imgbot|pyup|depfu|mergify|weblate|crowdin|transifex)/i;

// Tool names, for attributing a signal to a product. Order matters only for display.
const TOOL_RX = [
	['claude', /\b(claude|anthropic|opus [0-9]|sonnet [0-9]|haiku [0-9])/i],
	['codex', /\b(codex|chatgpt|openai|gpt-?[0-9])/i],
	['copilot', /\bcopilot/i],
	['cursor', /\bCursor\b(?! (?:position|shape|blink|movement|style|key|logic))|cursor\.com|cursoragent/],
	['gemini', /\b(gemini|antigravity)/i],
	['devin', /\bdevin/i],
	['openhands', /\bopenhands|all-hands/i],
	['aider', /\baider/i],
	['amp', /\bampcode|\bamp\b/i],
	['windsurf', /\bwindsurf|codeium/i],
	['kiro', /\bkiro\b/i],
	['junie', /\bjunie\b/i],
	['cline', /\b(cline|roo ?code|kilo ?code)\b/i],
	['opencode', /\bopencode\b/i],
	['open-weight', /\b(deepseek|qwen|kimi|glm-?[0-9]|llama|mistral|devstral|grok)\b/i],
	['coderabbit', /\bcoderabbit/i],
];
function toolsIn(s) {
	const out = [];
	for (const [name, rx] of TOOL_RX) if (rx.test(s)) out.push(name);
	return out;
}
// AI product / model names, used inside disclosure sections and trailers.
const AI_NAME = /\b(claude(?: code)?|anthropic|opus|sonnet|haiku|chatgpt|gpt-?[0-9][\w.-]*|gpt|openai|codex|copilot|cursor|gemini|antigravity|jules|devin|openhands|aider|ampcode|windsurf|codeium|kiro|junie|cline|roo ?code|kilo ?code|opencode|deepseek|qwen|kimi|glm-?[0-9][\w.]*|llama|mistral|devstral|grok|tabnine|cody|augment(?: code)?|warp|zed ai|goose|llms?|large language models?|ai (?:agent|assistant|tool|model|coding)s?|coding agents?|genai|generative ai|ai)\b/i;

// Text cleanup before matching: drop HTML comments (PR templates hide instructions there), blocks that
// review bots append to human PR bodies (CodeRabbit summaries, Cursor Bugbot notes, Ellipsis, Devin
// Review badges: these are reviews, not authorship), fenced/inline code and block quotes.
function cleanBody(body) {
	return (body || '')
		.replace(/<!--\s*(This is an auto-generated comment|ELLIPSIS_HIDDEN|CURSOR_SUMMARY|devin-review-badge-begin|greptile)[\s\S]*?(end of auto-generated comment[^>]*-->|\/ELLIPSIS_HIDDEN\s*-->|\/CURSOR_SUMMARY\s*-->|devin-review-badge-end\s*-->|\/greptile[^>]*-->)/gi, '')
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/```[\s\S]*?```/g, '')
		.replace(/~~~[\s\S]*?~~~/g, '')
		.replace(/`[^`\n]*`/g, '')
		.replace(/^\s*>.*$/gm, '')
		.replace(/\r/g, '');
}

// (b1) Footers that an agent writes into the PR body ("Generated with [Claude Code]", "🤖 Generated ...",
// "This PR was created by Devin"). Line-anchored and tool-named, so a mention mid-sentence does not count.
const FOOTER_RXS = [
	/Generated (?:with|by|using) \[?Claude Code\]?/i,
	/🤖\s*Generated (?:with|by|using)\b/i,
	/Made with \[?Cursor\]?/,
	/^[^\w\n]{0,6}(?:(?:(?:this|the|all|most of the|some of the|all of the)\s+)?(?:pr|pull request|change|changes|changeset|patch|commit|diff|fix|code|implementation|description|tests?)(?:\s+(?:and|&)\s+(?:its\s+|the\s+|this\s+)?(?:description|pr description|tests?|code|commit message))?(?:\s+(?:was|is|has been|were|have been))?\s+)?(?:entirely |fully |mostly |largely |partially |partly |initially |primarily |mainly |heavily |co-?)?(?:generated|written|authored|created|drafted|opened|implemented|produced|coded|developed|made|prepared|done|vibe[- ]coded) (?:with|by|using|via|through|in) (?:the )?(?:help of |assistance (?:of|from) |support of )?(?:an? )?\[?(?:claude(?: code)?|codex|openai codex|github copilot|copilot(?: (?:coding )?agent)?|cursor(?: agent)?|devin|jules|openhands|aider|gemini(?: cli)?|amp|windsurf|cline|kiro|junie|opencode|chatgpt|gpt-?[0-9][\w.-]*|an? (?:ai|llm)(?: coding)?(?: agent| assistant| tool)?|ai(?: coding)?(?: agent| assistant| tools?)?|llms?|coding agent)\b/im,
	/\bPR created automatically by Jules\b/,
	/^[^\w\n]{0,6}Link to Devin run\b/im,
	/^[^\w\n]{0,6}(?:This|The) (?:PR|pull request|change) (?:was|has been) (?:automatically )?(?:opened|created) by (?:an? )?(?:AI|coding) agent\b/im,
];
// Exclusions: Copilot's PR-description summaries ("🤖 Generated by Copilot at <sha>") describe a human's
// diff; Cursor Bugbot "Written by Cursor Bugbot" is a review note.
const FOOTER_EXCLUDE = /Generated by Copilot at [0-9a-f]{7}|Cursor Bugbot/i;

// (b2) Links to an agent's session/task page, which the agent product puts in the PR it opens.
const LINK_RXS = [
	/chatgpt\.com\/codex\/tasks\//i,
	/cursor\.com\/(?:background-agent|agents)\?/i,
	/app\.devin\.ai\/sessions\//i,
	/jules\.google\.com\/task\//i,
	/claude\.ai\/code\/session_/i,
	/app\.all-hands\.dev\/conversations\//i,
	/ampcode\.com\/threads\//i,
	/app\.coderabbit\.ai\/code\/tasks\//i,
	/START COPILOT CODING AGENT|Copilot coding agent/i,
];

// (b3) Trailers, line-anchored, in the body or the last commit message.
const COAUTHOR_RX = /^[ \t]*Co-authored-by:[ \t]*(.+)$/gim;
const COAUTHOR_AI = /\b(claude|anthropic\.com|copilot-swe-agent|codex|openai\.com|cursor ?agent|cursoragent|cursor\.com|devin|google-labs-jules|jules|openhands|all-hands\.dev|aider|gemini|ampcode\.com|factory-droid|factory\.ai|kiro|windsurf|codeium|cline|coderabbit|junie|opencode|qwen|deepseek|kimi|glm)\b/i;
const COAUTHOR_COPILOT = /\bcopilot\b/i; // "Co-authored-by: Copilot" (also added when a human accepts a Copilot review suggestion)
const BYLINE_RX = /^[ \t]*(?:Assisted|Generated|Written|Created|Developed|Authored|Co-developed|Coded)[- ](?:by|with):[ \t]*(.+)$/gim;
const AI_ASSISTED_RX = /^[ \t]*(?:AI[- ]assisted(?:[- ]by)?|AI[- ]generated|AI[- ]tools?(?:[- ]used)?|LLM[- ]assisted|Generated[- ]with)[ \t]*:[ \t]*(.+)$/gim;
const AIDER_COMMIT_RX = /^aider: /m;
const NEG_VALUE = /^\W*(?:no|none|nope|n\/?a|not applicable|false|0|never|nothing)\b/i;

// (c) Labels. Strong labels say the PR is AI-made. Generic ones (ai, llm, agent, copilot) are topic labels
// in many AI repos, so they are recorded separately and not counted.
const LABEL_STRONG = /(?:\b|_)(?:ai|llm|genai|agent|bot|copilot|claude|codex|cursor|devin|machine)[\s:_/-]*(?:generated|authored|written|created|assisted|made|slop|pr|contribution|disclosed)\b|^(?:ai|llm)[\s:_/-]*(?:usage|used|disclosure|tool[\s_-]?used|code)$|^(?:ai[\s_-]?)?slop$|vibe[\s_-]?cod(?:ed|ing)|generated[\s_-]by[\s_-](?:ai|llm|an? agent)|made[\s_-]with[\s_-]ai|(?:copilot|ai|coding)[\s_-]agent$/i;
const LABEL_GENERIC = /^(?:[^a-z]*)(?:ai|llm|llms|agent|agents|copilot|genai|claude|codex|ai[\s_-]?agents?)(?:[^a-z]*)$/i;

// (d) Explicit AI-disclosure section: a heading or a "label:" line about AI use, then its answer.
const DISCLOSURE_HEAD_RXS = [
	/^\W*(?:AI|A\.I\.|LLMs?|GenAI|Gen AI|Generative AI)(?:[ \t]*(?:\/|and|&|or)[ \t]*(?:AI|LLMs?))?[ \t-]*(?:tools?[ \t-]*|agents?[ \t-]*)?(?:usage|use|used|disclosure|disclaimer|notice|assistance|assisted|statement|involvement|contribution|declaration|attribution|transparency|acknowledge?ment|help)\b/i,
	/^\W*(?:Use|Usage|Disclosure|Declaration) of (?:AI|LLMs?|generative AI|AI tools|AI assistance)\b/i,
	/^\W*(?:Did you use|Have you used|Was|Were) (?:any )?(?:AI|LLMs?|generative AI|AI tools)\b/i,
	/^\W*AI\s*(?:利用|使用|の利用)/,
];
const CHECKED = /^\s*[-*+]?\s*\[[xX✓✔]\]\s*(.*)$/;
const UNCHECKED = /^\s*[-*+]?\s*\[ \]\s*(.*)$/;
const NEG_TEXT = /\b(?:no|not|never|none|without|didn't|did not|haven't|have not|wasn't|was not|weren't|were not|n\/a)\b/i;
const POS_GENERIC = /^\W*yes\b|\b(?:used|using|use|assisted|assistance|generated|written|wrote|created|drafted|implemented|helped|help|with)\b[^.\n]{0,60}\b(?:AI|LLMs?|agents?|models?)\b|\b(?:AI|LLMs?|agents?)\b[^.\n]{0,40}\b(?:used|assisted|generated|wrote|written|created|drafted|implemented|helped)\b/i;

function parseDisclosure(text) {
	const lines = text.split('\n');
	const results = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.length > 300 || !DISCLOSURE_HEAD_RXS.some((rx) => rx.test(line))) continue;
		const isHeading = /^\s*#{1,6}\s/.test(line) || /^\s*(\*\*|__)[^*_]+(\*\*|__)\s*:?\s*$/.test(line);
		// Answer: the rest of the line after the label (after ":" or the matched phrase), plus following
		// lines up to the next heading (for a heading) or the next blank line (for an inline label).
		const colon = line.indexOf(':') !== -1 ? line.indexOf(':') : line.indexOf('：');
		let answer = colon >= 0 ? line.slice(colon + 1) : '';
		if (colon < 0 && !isHeading) answer = line; // e.g. "AI assistance was used to ..."
		const body = [];
		for (let j = i + 1; j < lines.length && body.length < 10; j++) {
			const l = lines[j];
			if (/^\s*#{1,6}\s/.test(l) || /^\s*(\*\*|__)[^*_]+(\*\*|__)\s*:?\s*$/.test(l)) break;
			if (!isHeading && !l.trim() && (answer.trim() || body.length)) break;
			body.push(l);
		}
		const all = [answer, ...body].join('\n').replace(/[*_]/g, '').trim();
		const label = colon >= 0 ? line.slice(0, colon + 1) : isHeading ? line : '';
		results.push({ verdict: classifyAnswer(all), text: (label.trim() + ' ' + all).replace(/\s+/g, ' ').slice(0, 240) });
	}
	if (!results.length) return null;
	// Strongest verdict wins: yes > mixed > no > unclear.
	for (const v of ['yes', 'mixed', 'no', 'unclear']) {
		const r = results.find((x) => x.verdict === v);
		if (r) return r;
	}
}

function classifyAnswer(all) {
	const ls = all.split('\n');
	const checked = ls.map((l) => l.match(CHECKED)).filter(Boolean).map((m) => m[1]);
	const hasBoxes = checked.length || ls.some((l) => UNCHECKED.test(l));
	const judge = (t) => {
		const tool = AI_NAME.test(t) && !/^\W*(?:ai|llms?|generative ai)\W*$/i.test(t);
		const neg = NEG_TEXT.test(t);
		const pos = POS_GENERIC.test(t) || (tool && /\b(?:claude|codex|copilot|cursor|gemini|chatgpt|gpt|opus|sonnet|devin|jules|aider|antigravity|deepseek|qwen|kimi|glm|llama|windsurf|kiro|junie|cline|opencode|amp)\b/i.test(t));
		if (/read (?:and|&) (?:understood|agree)|have read|agree to|policy\b/i.test(t) && !/\b(?:used|generated|assisted|written)\b/i.test(t)) return 'unclear';
		if (pos && neg) return 'mixed';
		if (pos) return 'yes';
		if (neg || NEG_VALUE.test(t)) return 'no';
		return 'unclear';
	};
	// Free text (non-checkbox lines) and each checked box are judged separately, then combined.
	const t = ls.filter((l) => !CHECKED.test(l) && !UNCHECKED.test(l)).join(' ').trim();
	const vs = checked.map(judge);
	if (t) vs.push(NEG_VALUE.test(t) && !/\bbut\b/i.test(t) ? 'no' : judge(t));
	if (hasBoxes && !checked.length && !vs.length) return 'unclear';
	if (vs.includes('yes')) return vs.includes('no') ? 'mixed' : 'yes';
	if (vs.includes('mixed')) return 'mixed';
	if (vs.includes('no')) return 'no';
	return 'unclear';
}

// Weak: first-person use statement at the start of a line ("I used Claude Code to ...").
const FIRST_PERSON_RX = /^[^\w\n]{0,4}(?:I|We)(?: have| had)? (?:used|use|leveraged|relied on|asked|had|prompted|worked with) (?:the help of )?(?:[\w.-]+ ){0,2}?(?:Claude(?: Code)?|Codex|Copilot|Cursor|ChatGPT|Gemini(?: CLI)?|GPT-?[0-9][\w.-]*|Devin|Jules|OpenHands|Aider|Windsurf|Antigravity|an? (?:AI|LLM)(?: agent| assistant| tool)?|AI(?: agent| assistant| tools?)|LLMs?)\b(?: (?:Code|CLI|agent))? (?:to|for|in|while|when)\b/m;
// Weak: agent products' default branch prefixes.
const BRANCH_RX = /^(codex|cursor|copilot|devin|claude|jules|openhands|coderabbit|sweep)\//i;

// Lines kept as raw hits (case-aware: "Cursor"/"Copilot" capitalised, "AI" upper-case).
const HIT_LINE = /\b(?:Claude|claude|Anthropic|anthropic|Codex|codex|OpenAI|ChatGPT|GPT-?[0-9]|gpt-[0-9]|Copilot|copilot-swe-agent|Cursor|cursoragent|Gemini|Antigravity|Jules|Devin|OpenHands|openhands|[Aa]ider|Windsurf|Kiro|Junie|Cline|opencode|DeepSeek|Deepseek|Qwen|LLMs?|AI|A\.I\.|GenAI)\b|[Gg]enerated (?:with|by)|Co-[Aa]uthored-[Bb]y|Assisted-by|Generated-by|🤖|ampcode|coderabbit|devin\.ai|cursor\.com|chatgpt\.com/;

// ---- Signal tiers ----
// MAIN: the Agent Developer Survey's five detectors (github_signals.py, AGENTS dict, in
// github.com/Rhys-Lindmark/agent-dev-survey), so both pages agree. A PR with any of them is a
// "PR with an AI-tool marker" (field name: agent). It is a lower bound.
const MAIN = ['claude_code', 'codex', 'copilot', 'devin', 'cursor'];
// LOW-CONFIDENCE (survey): branch prefixes, Co-authored-by trailers, AI labels. EXTRA (this script's
// own detectors, kept for the audit): other agent bots, other footers, agent-session links, other
// trailers, AI-disclosure sections. agent_ext = MAIN or any of these. agent_broad = any signal at all.
const EXT = (sig) => MAIN.includes(sig) || sig.startsWith('lc_') || ['x_bot_other', 'x_footer', 'x_agent_link', 'x_trailer', 'x_disclosure'].includes(sig);
const CLAUDE_CODE_RX = /Generated with \[?Claude Code\]?/i;
const SURVEY_COAUTHOR = [
	['claude', /\b(claude|anthropic)/i], ['copilot', /\bcopilot/i], ['codex', /\b(codex|openai)/i], ['cursor', /\bcursor/i],
	['aider', /\baider/i], ['gemini', /\bgemini/i], ['amp', /\bampcode|\bamp\b/i], ['opencode', /\bopencode/i], ['factory', /\bfactory|\bdroid\b/i],
];
const MAIN_BOTS = { 'copilot-swe-agent': 'copilot', copilot: 'copilot', 'devin-ai-integration': 'devin', cursor: 'cursor' };

function classify(pr) {
	const signals = new Set();
	const tools = new Set();
	const evidence = [];
	const hits = [];
	const add = (sig, ev, toolHint) => {
		if (signals.has(sig)) return;
		signals.add(sig);
		const e = `${sig}: ${(ev || '').replace(/\s+/g, ' ').trim().slice(0, 200)}`;
		if (hits.length < 14) hits.push(e);
		if (evidence.length < 4) evidence.push(e);
		for (const t of toolHint ? [toolHint] : toolsIn(ev || '')) tools.add(t);
	};
	const lineAt = (src, idx) => src.slice(src.lastIndexOf('\n', idx) + 1).split('\n')[0];
	const login = (pr.author?.login || 'ghost').replace(/\[bot\]$/, '');
	const isBot = pr.author?.__typename === 'Bot';
	const lc = login.toLowerCase();
	const raw = pr.body || '';
	const body = cleanBody(raw);
	const commitNode = pr.commits?.nodes?.[0]?.commit || {};
	const commit = commitNode.message || '';
	const branch = pr.headRefName || '';

	// ---- MAIN (survey) ----
	const cc = raw.match(CLAUDE_CODE_RX);
	if (cc) add('claude_code', lineAt(raw, cc.index), 'claude');
	if (/^codex\//i.test(branch) && !cc) add('codex', `branch ${branch}`, 'codex');
	if (isBot && MAIN_BOTS[lc]) add(MAIN_BOTS[lc], `${login}[bot]`, MAIN_BOTS[lc]);
	// Codex high-precision subset (recorded separately). GraphQL has no viaApp for PRs, so: the PR author is
	// the chatgpt-codex-connector app, or the last commit's author is Codex.
	const ca = commitNode.author || {};
	const caText = `${ca.name || ''} <${ca.email || ''}> ${ca.user?.login || ''}`;
	if ((isBot && lc === 'chatgpt-codex-connector') || /codex/i.test(caText)) add('codex_hp', isBot && lc === 'chatgpt-codex-connector' ? `${login}[bot]` : `commit author ${caText}`, 'codex');
	const cl = raw.match(/chatgpt\.com\/codex\/tasks\//i);
	if (cl) add('codex_link', lineAt(raw, cl.index), 'codex'); // counts for the survey only before Oct 2025

	// ---- LOW-CONFIDENCE (survey) ----
	const bp = branch.match(/^(copilot|cursor|claude)\//i);
	if (bp) add(`lc_branch_${bp[1].toLowerCase()}`, `branch ${branch}`, bp[1].toLowerCase());
	for (const src of [body, commit]) for (const m of src.matchAll(COAUTHOR_RX)) {
		const hit = SURVEY_COAUTHOR.find(([, rx]) => rx.test(m[1]));
		if (hit) add(`lc_coauthor_${hit[0]}`, m[0], hit[0]);
		else if (COAUTHOR_AI.test(m[1])) add('x_trailer', m[0]);
	}
	let labelGeneric = false;
	for (const l of pr.labels?.nodes || []) {
		if (LABEL_STRONG.test(l.name)) add('lc_label', `label "${l.name}"`);
		else if (LABEL_GENERIC.test(l.name)) labelGeneric = true;
	}

	// ---- EXTRA (this script) ----
	if (isBot && AGENT_BOTS[lc] && !MAIN_BOTS[lc]) add('x_bot_other', `${login}[bot]`, AGENT_BOTS[lc]);
	else if (AGENT_USERS[lc]) add('x_bot_other', login, AGENT_USERS[lc]);
	for (const src of [body, commit]) {
		for (const rx of FOOTER_RXS) {
			const m = src.match(rx);
			if (!m) continue;
			const l = lineAt(src, m.index);
			if (FOOTER_EXCLUDE.test(l)) continue;
			add('x_footer', l);
			break;
		}
	}
	for (const rx of LINK_RXS) {
		const m = raw.match(rx);
		if (m) { add('x_agent_link', raw.slice(Math.max(0, m.index - 40), m.index + 60)); break; }
	}
	for (const src of [body, commit]) {
		for (const m of src.matchAll(BYLINE_RX)) if (AI_NAME.test(m[1]) && !NEG_VALUE.test(m[1])) add('x_trailer', m[0]);
		for (const m of src.matchAll(AI_ASSISTED_RX)) if (!NEG_VALUE.test(m[1]) && m[1].trim()) add('x_trailer', m[0]);
	}
	if (AIDER_COMMIT_RX.test(commit)) add('x_trailer', 'aider: (commit prefix)', 'aider');
	const disc = parseDisclosure(body);
	const disclosure = disc ? disc.verdict : null;
	if (disc && disc.verdict === 'yes') add('x_disclosure', disc.text);
	const fp = body.match(FIRST_PERSON_RX);
	if (fp) add('x_first_person', fp[0]);
	const bo = branch.match(/^(devin|jules|openhands|coderabbit|sweep|gemini|amp|kiro|factory|droid)\//i);
	if (bo) add('x_branch_other', `branch ${branch}`, 'other');

	const sig = [...signals];
	const main = sig.filter((x) => MAIN.includes(x));
	const agent = main.length > 0;
	const agentExt = sig.some(EXT);
	const agentBroad = sig.length > 0;
	const depBot = !agentExt && (isBot || BOTLIKE_USER.test(login));
	// Raw material for re-running a different detector set later: lines in the (cleaned) body and the
	// last commit message that mention an AI tool, a trailer or AI.
	const lines = [];
	for (const src of [body, commit]) for (const l of src.split('\n')) {
		if (lines.length >= 6) break;
		const t = l.trim().slice(0, 200);
		if (HIT_LINE.test(l) && !lines.includes(t)) lines.push(t);
	}
	const aiLabels = (pr.labels?.nodes || []).map((l) => l.name).filter((n) => /\b(ai|llm|agent|bot|copilot|claude|codex|cursor|devin|slop|generated|vibe)/i.test(n));
	const branchPrefix = (branch.match(/^(codex|copilot|cursor|claude|devin|jules|openhands)\//i)?.[1] || '').toLowerCase().replace('jules', 'other') || null;
	const candidate = agentBroad || lines.length > 0 || aiLabels.length > 0 || (isBot && !depBot) || !!branchPrefix;
	const toolsOut = [...tools].map((t) => (t === 'jules' ? 'other' : t));
	return {
		agent, agentExt, agentBroad, main, signals: sig, tools: [...new Set(toolsOut)], evidence, hits, depBot, disclosure, labelGeneric,
		login, isBot, branchPrefix, lines, aiLabels, candidate, commitAuthor: caText,
	};
}

// =====================================================================================
// Phase 1: repo sample
// =====================================================================================
const EXCLUDE_TEXT = /awesome|curated list|\blist of\b|interview|roadmap|cheat[- ]?sheet|tutorials?\b|\bbooks?\b(?! ?(?:reader|source))|free-programming|public-apis|system[- ]design|\bguides?\b|\bcourses?\b|learning resources|\bmirror\b|read-only|readonly|leetcode|algorithms|30-seconds|snippets|exercises|\bexamples?\b|questions|hello-?world|for beginners|study notes|cs-notes|handbook|resources\b|best practices|style ?guide|documentation only|docs only/i;

async function selectRepos(since90) {
	const cachePath = join(CACHE, 'repos.json');
	if (existsSync(cachePath)) return JSON.parse(readFileSync(cachePath, 'utf8'));
	const { repos: candidates } = JSON.parse(readFileSync(join(here, 'candidates.json'), 'utf8'));
	const overrides = JSON.parse(readFileSync(join(here, 'policy-overrides.json'), 'utf8')).repos;
	const required = [...new Set([...candidates.map((c) => c.repo), ...Object.keys(overrides)])];
	const sources = Object.fromEntries(required.map((r) => [r, []]));
	for (const c of candidates) sources[c.repo].push('candidates.json');
	for (const r of Object.keys(overrides)) sources[r].push('policy-overrides.json');

	// Top repos per language by stars (REST search; 30 req/min limit, so these are paced).
	const pool = {};
	for (const lang of Object.keys(LANG_QUOTA)) {
		const res = await rest('search/repositories', { q: `language:"${lang}" stars:>2000 archived:false mirror:false fork:false`, sort: 'stars', order: 'desc', per_page: 80 });
		pool[lang] = res.items.map((x) => x.full_name);
		log(`search ${lang}: ${pool[lang].length} repos`);
		await sleep(2500);
	}
	const all = [...new Set([...required, ...Object.values(pool).flat()])];
	const meta = await repoMeta(all, since90);
	const included = new Set(required);
	const excluded = [];
	for (const lang of Object.keys(LANG_QUOTA)) {
		let added = 0;
		for (const r of pool[lang]) {
			if (added >= LANG_QUOTA[lang]) break;
			if (included.has(r)) continue;
			const m = meta[r];
			if (!m) { excluded.push({ repo: r, reason: 'not found' }); continue; }
			const text = `${m.repo} ${m.description || ''} ${m.topics.join(' ')}`;
			let reason = null;
			if (m.isArchived) reason = 'archived';
			else if (m.isMirror || m.isFork) reason = 'mirror/fork';
			else if (EXCLUDE_TEXT.test(text)) reason = `awesome/docs/educational (${text.match(EXCLUDE_TEXT)[0]})`;
			else if (m.merged90 < MIN_MERGED_90D) reason = `${m.merged90} merged PRs in 90d`;
			if (reason) { excluded.push({ repo: r, language: lang, stars: m.stars, reason }); continue; }
			included.add(r);
			sources[r] = [`top stars ${lang}`];
			added++;
		}
	}
	const repos = [...included].filter((r) => meta[r]).map((r) => ({ ...meta[r], source: sources[r] }));
	for (const r of included) if (!meta[r]) excluded.push({ repo: r, reason: 'required repo not found' });
	const out = { repos, excluded, pool_size: all.length };
	writeFileSync(cachePath, JSON.stringify(out, null, 1));
	return out;
}

async function repoMeta(names, since90) {
	const meta = {};
	for (let i = 0; i < names.length; i += 20) {
		const chunk = names.slice(i, i + 20);
		const parts = chunk.map((r, k) => {
			const [o, n] = r.split('/');
			return `r${k}: repository(owner: ${JSON.stringify(o)}, name: ${JSON.stringify(n)}) { nameWithOwner stargazerCount isArchived isMirror isFork description primaryLanguage { name } repositoryTopics(first: 8) { nodes { topic { name } } } }
			s${k}: search(type: ISSUE, query: ${JSON.stringify(`repo:${r} is:pr is:merged merged:>=${since90}`)}, first: 0) { issueCount }`;
		});
		let data;
		try {
			data = await gql(`query { rateLimit { cost remaining resetAt } ${parts.join('\n')} }`);
		} catch (e) {
			// A missing repo makes the whole batch error; fall back to one by one.
			data = { };
			for (let k = 0; k < chunk.length; k++) {
				try { const d = await gql(`query { rateLimit { cost remaining resetAt } ${parts[k].replace(`r${k}:`, 'r0:').replace(`s${k}:`, 's0:')} }`, {}, 2); data[`r${k}`] = d.r0; data[`s${k}`] = d.s0; } catch {}
			}
		}
		chunk.forEach((r, k) => {
			const x = data[`r${k}`];
			if (!x) return;
			meta[r] = {
				repo: x.nameWithOwner, stars: x.stargazerCount, language: x.primaryLanguage?.name || null,
				ecosystem: ECOSYSTEM[x.primaryLanguage?.name] || 'other', isArchived: x.isArchived, isMirror: x.isMirror, isFork: x.isFork,
				description: (x.description || '').slice(0, 200), topics: x.repositoryTopics.nodes.map((t) => t.topic.name), merged90: data[`s${k}`]?.issueCount ?? 0,
			};
		});
		log(`repo meta ${Math.min(i + 20, names.length)}/${names.length}`);
	}
	return meta;
}

// =====================================================================================
// Phase 2: PRs per repo
// =====================================================================================
const PR_QUERY = `query($q: String!, $after: String) {
  rateLimit { cost remaining resetAt }
  search(type: ISSUE, query: $q, first: ${PAGE}, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      number url createdAt mergedAt closedAt state headRefName authorAssociation
      author { login __typename }
      title body
      labels(first: 15) { nodes { name } }
      commits(last: 1) { nodes { commit { message author { name email user { login } } } } }
    } }
  }
}`;

async function planRepo(repo, months) {
	const parts = months.flatMap((m, i) => {
		const range = `${m}-01..${m}-${String(lastDay(m)).padStart(2, '0')}`;
		return [
			`c${i}: search(type: ISSUE, query: ${JSON.stringify(`repo:${repo} is:pr is:closed created:${range}`)}, first: 0) { issueCount }`,
			`o${i}: search(type: ISSUE, query: ${JSON.stringify(`repo:${repo} is:pr is:open created:${range}`)}, first: 0) { issueCount }`,
		];
	});
	const d = await gql(`query { rateLimit { cost remaining resetAt } ${parts.join('\n')} }`);
	return Object.fromEntries(months.map((m, i) => [m, { closed: d[`c${i}`].issueCount, open: d[`o${i}`].issueCount }]));
}

async function fetchSearch(q, max, ctx) {
	const nodes = [];
	let after = null;
	let issueCount = 0;
	do {
		const d = await gql(PR_QUERY, { q, after }, 7, ctx);
		issueCount = d.search.issueCount;
		nodes.push(...d.search.nodes.filter((n) => n && n.number));
		after = d.search.pageInfo.hasNextPage ? d.search.pageInfo.endCursor : null;
	} while (after && nodes.length < max);
	return { nodes: nodes.slice(0, max), issueCount };
}

function emptyMonth() {
	return {
		total: 0, agent: 0, agent_ext: 0, agent_broad: 0, agent_by_signal: {}, agent_by_tool: {}, ext_by_tool: {}, sole_signal: {}, branch_prefix: {}, dep_bot: 0,
		merged_total: 0, merged_agent: 0, merged_agent_ext: 0, merged_dep_bot: 0, closed_unmerged_total: 0, closed_unmerged_agent: 0,
		first_time_total: 0, first_time_agent: 0, disclosure: {}, label_generic: 0,
	};
}
const inc = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

// Counters kept per window for sampled months, so they can be weighted up to the window's population.
const emptyWindow = (range, population) => ({ range, population, n: 0, agent: 0, agent_ext: 0, agent_broad: 0, dep_bot: 0, merged_total: 0, merged_agent: 0, merged_agent_ext: 0, merged_dep_bot: 0, main: {} });
function tallyWindow(w, pr, c) {
	const merged = pr.state === 'MERGED';
	w.n++;
	if (merged) w.merged_total++;
	if (c.depBot) { w.dep_bot++; if (merged) w.merged_dep_bot++; }
	if (c.agent) { w.agent++; if (merged) w.merged_agent++; }
	if (c.agentExt) { w.agent_ext++; if (merged) w.merged_agent_ext++; }
	if (c.agentBroad) w.agent_broad++;
	for (const k of c.main) inc(w.main, k);
}

function tally(m, pr, c) {
	m.total++;
	const merged = pr.state === 'MERGED';
	if (merged) m.merged_total++; else m.closed_unmerged_total++;
	const firstTime = ['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE'].includes(pr.authorAssociation);
	if (firstTime && !c.depBot) m.first_time_total++;
	if (c.depBot) { m.dep_bot++; if (merged) m.merged_dep_bot++; }
	if (c.disclosure) inc(m.disclosure, c.disclosure);
	if (c.labelGeneric) m.label_generic++;
	for (const s of c.signals) inc(m.agent_by_signal, s); // every signal that fired, whatever its tier
	if (c.agentBroad) m.agent_broad++;
	if (c.main.length === 1) inc(m.sole_signal, c.main[0]); // PRs that would drop out without this one main detector
	if (c.branchPrefix) inc(m.branch_prefix, c.branchPrefix);
	if (c.agent) {
		m.agent++;
		for (const k of c.main) inc(m.agent_by_tool, k === 'claude_code' ? 'claude' : k);
		if (merged) m.merged_agent++; else m.closed_unmerged_agent++;
		if (firstTime) m.first_time_agent++;
	}
	if (c.agentExt) {
		m.agent_ext++;
		if (merged) m.merged_agent_ext++;
		for (const t of c.tools.length ? c.tools : ['other']) inc(m.ext_by_tool, t);
	}
}

async function processRepo(meta, months, plan) {
	const repo = meta.repo;
	const t0 = Date.now();
	const ctx = { calls: 0, cost: 0 }; // per-repo API use (stats is shared by concurrent workers)
	const prs_by_month = {};
	const capped = [];
	const flagged = []; // reservoir of marker PRs (uniform), for the hand-check sample
	let flaggedSeen = 0;
	const reservoir = [];
	const extOnly = [];
	let extOnlySeen = 0;
	const hits = [];
	const botAuthors = {};
	let unflaggedSeen = 0;
	const rand = mulberry32(SEED ^ hash(repo));
	for (const m of months) {
		const pop = plan[m].closed;
		const agg = emptyMonth();
		agg.population = pop;
		agg.open_now = plan[m].open;
		prs_by_month[m] = agg;
		if (!pop) continue;
		const ld = lastDay(m);
		const windows = pop <= MONTH_CAP
			? [[1, ld]]
			: [[1, 10], [11, 20], [21, ld]];
		if (pop > MONTH_CAP) { capped.push(m); agg.sampled = true; agg.windows = []; }
		for (const [a, b] of windows) {
			const range = `${m}-${String(a).padStart(2, '0')}..${m}-${String(b).padStart(2, '0')}`;
			const q = `repo:${repo} is:pr is:closed created:${range} sort:created-asc`;
			const { nodes, issueCount } = await fetchSearch(q, pop <= MONTH_CAP ? MONTH_CAP : PAGE, ctx);
			const w = emptyWindow(range, issueCount);
			const weight = agg.sampled ? Math.round((1000 * issueCount) / Math.max(1, nodes.length)) / 1000 : 1;
			for (const pr of nodes) {
				const c = classify(pr);
				if (c.isBot || c.depBot) inc(botAuthors, c.login + (c.isBot ? '[bot]' : ''));
				if (c.candidate) hits.push({
					repo, n: pr.number, m, state: pr.state, created: pr.createdAt.slice(0, 10), w: weight, author: c.login, type: c.isBot ? 'Bot' : 'User',
					assoc: pr.authorAssociation, branch: pr.headRefName, labels: c.aiLabels, signals: c.signals, disclosure: c.disclosure, dep_bot: c.depBot, hits: c.hits, lines: c.lines,
				});
				tally(agg, pr, c);
				tallyWindow(w, pr, c);
				const rec = () => ({
					url: pr.url, repo, month: m, title: pr.title.slice(0, 160), author: c.login + (c.isBot ? '[bot]' : ''), state: pr.state,
					signals: c.signals, tools: c.tools, evidence: c.evidence, branch: pr.headRefName, commit_author: c.commitAuthor, body_snippet: (pr.body || '').slice(0, 500),
				});
				if (c.agent) {
					flaggedSeen++;
					if (flagged.length < 20) flagged.push(rec());
					else { const j = Math.floor(rand() * flaggedSeen); if (j < 20) flagged[j] = rec(); }
				}
				if (!c.agent && c.agentExt) {
					extOnlySeen++;
					if (extOnly.length < 20) extOnly.push(rec());
					else { const j = Math.floor(rand() * extOnlySeen); if (j < 20) extOnly[j] = rec(); }
				}
				if (!c.agent && !c.depBot) {
					unflaggedSeen++;
					if (reservoir.length < 20) reservoir.push(rec());
					else { const j = Math.floor(rand() * unflaggedSeen); if (j < 20) reservoir[j] = rec(); }
				}
			}
			if (agg.sampled) agg.windows.push(w);
		}
	}
	return {
		repo, stars: meta.stars, language: meta.language, ecosystem: meta.ecosystem, source: meta.source, merged_last_90d: meta.merged90,
		prs_by_month, capped, flagged, flagged_seen: flaggedSeen, reservoir, unflagged_seen: unflaggedSeen, ext_only: extOnly, ext_only_seen: extOnlySeen, hits, bot_authors: botAuthors,
		api: { calls: ctx.calls, graphql_cost: ctx.cost, per_repo_exact: true, seconds: Math.round((Date.now() - t0) / 1000) },
	};
}
function hash(s) { let h = 2166136261; for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return h >>> 0; }

async function pool(items, n, fn) {
	let i = 0;
	await Promise.all(Array.from({ length: n }, async () => {
		while (i < items.length) { const k = i++; await fn(items[k], k); }
	}));
}

// =====================================================================================
// Phase 3: aggregate, sample, report
// =====================================================================================

// Estimated counts for a month: for sampled months, weight each window's sample up to its population.
function est(mo) {
	if (!mo.sampled) {
		return {
			total: mo.total, agent: mo.agent, ext: mo.agent_ext, broad: mo.agent_broad, dep: mo.dep_bot, merged: mo.merged_total,
			mergedAgent: mo.merged_agent, mergedExt: mo.merged_agent_ext, mergedDep: mo.merged_dep_bot,
			main: Object.fromEntries(MAIN.map((k) => [k, mo.agent_by_signal[k] || 0])),
		};
	}
	const e = { total: 0, agent: 0, ext: 0, broad: 0, dep: 0, merged: 0, mergedAgent: 0, mergedExt: 0, mergedDep: 0, main: Object.fromEntries(MAIN.map((k) => [k, 0])) };
	for (const w of mo.windows) {
		if (!w.n) continue;
		const f = w.population / w.n;
		e.total += w.population; e.agent += w.agent * f; e.ext += w.agent_ext * f; e.broad += w.agent_broad * f; e.dep += w.dep_bot * f;
		e.merged += w.merged_total * f; e.mergedAgent += w.merged_agent * f; e.mergedExt += w.merged_agent_ext * f; e.mergedDep += w.merged_dep_bot * f;
		for (const k of MAIN) e.main[k] += (w.main[k] || 0) * f;
	}
	return e;
}

function build(repoResults, selection, months, apiTotals) {
	const rand = mulberry32(SEED);
	const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
	const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
	const r1 = (x) => Math.round(x);

	// Samples for hand-checking. Flagged: uniform over all PRs with a main marker that were read. Unflagged and
	// ext-only: uniform over all such PRs read, drawn from per-repo reservoirs in proportion to each repo's count.
	const drawFrom = (pools, n) => {
		const out = [];
		const ps = pools.map((p) => ({ left: p.seen, items: shuffle([...p.items]) }));
		while (out.length < n) {
			const tot = ps.reduce((s, p) => s + (p.items.length ? p.left : 0), 0);
			if (!tot) break;
			let x = rand() * tot;
			const p = ps.find((q) => q.items.length && (x -= q.left) < 0) || ps.find((q) => q.items.length);
			out.push(p.items.pop());
			p.left--;
		}
		return out;
	};
	const sample_flagged = drawFrom(repoResults.map((r) => ({ seen: r.flagged_seen ?? r.flagged.length, items: r.flagged })), SAMPLE_N);
	const sample_unflagged = drawFrom(repoResults.map((r) => ({ seen: r.unflagged_seen, items: r.reservoir })), SAMPLE_N);
	const sample_ext_only = drawFrom(repoResults.map((r) => ({ seen: r.ext_only_seen || 0, items: r.ext_only || [] })), 40);

	// Per-month pooled (estimated) shares; dependency/automation bots are excluded from the denominator.
	const monthly = months.map((m) => {
		const t = { total: 0, agent: 0, ext: 0, broad: 0, dep: 0, main: Object.fromEntries(MAIN.map((k) => [k, 0])) };
		let sTot = 0, sAgent = 0, sDep = 0;
		const repoShares = [];
		for (const r of repoResults) {
			const mo = r.prs_by_month[m];
			const e = est(mo);
			t.total += e.total; t.agent += e.agent; t.ext += e.ext; t.broad += e.broad; t.dep += e.dep;
			for (const k of MAIN) t.main[k] += e.main[k];
			sTot += mo.total; sAgent += mo.agent; sDep += mo.dep_bot;
			if (mo.total - mo.dep_bot >= 10) repoShares.push(mo.agent / (mo.total - mo.dep_bot));
		}
		repoShares.sort((a, b) => a - b);
		const den = t.total - t.dep;
		return {
			month: m, prs_read: sTot, prs_closed_est: r1(t.total), non_bot_est: r1(den), marker_est: r1(t.agent),
			marker_share_pct: pct(t.agent, den),
			by_detector_pct: Object.fromEntries(MAIN.map((k) => [k, pct(t.main[k], den)])),
			ext_share_pct: pct(t.ext, den), broad_share_pct: pct(t.broad, den), unweighted_sample_share_pct: pct(sAgent, sTot - sDep),
			repo_median_share_pct: repoShares.length ? Math.round(1000 * repoShares[Math.floor(repoShares.length / 2)]) / 10 : null,
			repo_mean_share_pct: repoShares.length ? Math.round(1000 * repoShares.reduce((a, b) => a + b, 0) / repoShares.length) / 10 : null,
			repos_with_10plus: repoShares.length,
		};
	});

	// Per-repo 12-month shares.
	const perRepo = repoResults.map((r) => {
		const e = { total: 0, agent: 0, ext: 0, dep: 0, l3Tot: 0, l3Agent: 0, l3Dep: 0, read: 0, main: {} };
		months.forEach((m, i) => {
			const x = est(r.prs_by_month[m]);
			e.total += x.total; e.agent += x.agent; e.ext += x.ext; e.dep += x.dep; e.read += r.prs_by_month[m].total;
			for (const k of MAIN) inc(e.main, k, x.main[k]);
			if (i >= months.length - 3) { e.l3Tot += x.total; e.l3Agent += x.agent; e.l3Dep += x.dep; }
		});
		return {
			repo: r.repo, language: r.language, stars: r.stars, prs_read: e.read, prs_est: r1(e.total), non_bot_est: r1(e.total - e.dep),
			marker_est: r1(e.agent), marker_share_pct: pct(e.agent, e.total - e.dep), last3_share_pct: pct(e.l3Agent, e.l3Tot - e.l3Dep),
			ext_share_pct: pct(e.ext, e.total - e.dep),
			by_detector: Object.fromEntries(MAIN.filter((k) => e.main[k] >= 0.5).map((k) => [k, r1(e.main[k])])),
		};
	});
	const top15 = perRepo.filter((r) => r.prs_read >= 50 && r.marker_share_pct !== null).sort((a, b) => b.marker_share_pct - a.marker_share_pct).slice(0, 15);
	const top15ext = perRepo.filter((r) => r.prs_read >= 50 && r.ext_share_pct !== null).sort((a, b) => b.ext_share_pct - a.ext_share_pct).slice(0, 15)
		.map((r) => ({ repo: r.repo, ext_share_pct: r.ext_share_pct, marker_share_pct: r.marker_share_pct, non_bot_est: r.non_bot_est }));

	// Merge rates. Marker PRs vs unmarked human PRs (no marker of any tier, not a bot). Pooled with weights,
	// and within repo (paired) so that a few big repos with unusual merge habits can't drive the result.
	let aT = 0, aM = 0, hT = 0, hM = 0;
	const diffs = [];
	for (const r of repoResults) {
		let raT = 0, raM = 0, rhT = 0, rhM = 0;
		for (const m of months) {
			const e = est(r.prs_by_month[m]);
			raT += e.agent; raM += e.mergedAgent;
			rhT += e.total - e.ext - e.dep; rhM += e.merged - e.mergedExt - e.mergedDep;
		}
		aT += raT; aM += raM; hT += rhT; hM += rhM;
		if (raT >= 10 && rhT >= 10) diffs.push({ repo: r.repo, marker: raM / raT, human: rhM / rhT });
	}
	diffs.sort((a, b) => (a.marker - a.human) - (b.marker - b.human));
	const med = diffs.length ? diffs[Math.floor(diffs.length / 2)] : null;
	// Per-detector merge rates, unweighted, from the per-PR hit records.
	const detMerge = {};
	for (const r of repoResults) for (const h of r.hits || []) for (const s of h.signals) {
		const d = detMerge[s] ||= { prs: 0, merged: 0 };
		d.prs++; if (h.state === 'MERGED') d.merged++;
	}

	// Signal totals (PRs read, unweighted).
	const sigTot = {}, soleTot = {}, toolTot = {}, extToolTot = {}, discTot = {}, branchTot = {};
	let readTotal = 0, agentRead = 0, extRead = 0, broadRead = 0, depRead = 0, labelGeneric = 0, ftT = 0, ftA = 0;
	for (const r of repoResults) for (const m of months) {
		const mo = r.prs_by_month[m];
		readTotal += mo.total; agentRead += mo.agent; extRead += mo.agent_ext; broadRead += mo.agent_broad; depRead += mo.dep_bot; labelGeneric += mo.label_generic;
		ftT += mo.first_time_total; ftA += mo.first_time_agent;
		for (const [k, v] of Object.entries(mo.agent_by_signal)) inc(sigTot, k, v);
		for (const [k, v] of Object.entries(mo.sole_signal)) inc(soleTot, k, v);
		for (const [k, v] of Object.entries(mo.agent_by_tool)) inc(toolTot, k, v);
		for (const [k, v] of Object.entries(mo.ext_by_tool)) inc(extToolTot, k, v);
		for (const [k, v] of Object.entries(mo.disclosure)) inc(discTot, k, v);
		for (const [k, v] of Object.entries(mo.branch_prefix)) inc(branchTot, k, v);
	}
	// Robustness: the marker share with any one main detector dropped (PRs flagged by it alone drop out), and
	// each detector's share on its own. Unweighted, over the PRs read.
	const nonBotRead = readTotal - depRead;
	const robustness = {
		marker_pct: pct(agentRead, nonBotRead),
		without_detector_pct: Object.fromEntries(MAIN.map((k) => [k, pct(agentRead - (soleTot[k] || 0), nonBotRead)])),
		detector_alone_pct: Object.fromEntries(MAIN.map((k) => [k, pct(sigTot[k] || 0, nonBotRead)])),
	};
	const byEco = {};
	for (const r of repoResults) {
		const e = byEco[r.ecosystem] ||= { repos: 0, total: 0, agent: 0, ext: 0, dep: 0 };
		e.repos++;
		for (const m of months) { const x = est(r.prs_by_month[m]); e.total += x.total; e.agent += x.agent; e.ext += x.ext; e.dep += x.dep; }
	}

	const summary = {
		metric: 'PRs with an AI-tool marker (any of the five main detectors), as a share of non-bot closed PRs. A lower bound.',
		repos_sampled: repoResults.length,
		prs_read: readTotal, prs_closed_est: r1(repoResults.reduce((s, r) => s + months.reduce((t, m) => t + est(r.prs_by_month[m]).total, 0), 0)),
		marker_prs_read: agentRead, ext_prs_read: extRead, broad_prs_read: broadRead, dep_bot_prs_read: depRead,
		repos_capped: repoResults.filter((r) => r.capped.length).length, repo_months_capped: repoResults.reduce((s, r) => s + r.capped.length, 0),
		monthly,
		by_ecosystem: Object.fromEntries(Object.entries(byEco).map(([k, e]) => [k, { repos: e.repos, marker_share_pct: pct(e.agent, e.total - e.dep), ext_share_pct: pct(e.ext, e.total - e.dep) }])),
		top15_by_marker_share: top15,
		top15_by_ext_share: top15ext,
		merge_rate: {
			pooled_weighted: { marker_pct: pct(aM, aT), unmarked_human_pct: pct(hM, hT), marker_prs_est: r1(aT), unmarked_human_prs_est: r1(hT) },
			within_repo: {
				repos_with_10plus_each: diffs.length, repos_marker_lower: diffs.filter((d) => d.marker < d.human).length,
				median_gap_pts: med && Math.round(1000 * (med.marker - med.human)) / 10, median_repo: med && { repo: med.repo, marker_pct: pct(med.marker, 1), human_pct: pct(med.human, 1) },
			},
			by_signal_unweighted: Object.fromEntries(Object.entries(detMerge).sort((a, b) => b[1].prs - a[1].prs).map(([k, d]) => [k, { prs: d.prs, merged_pct: pct(d.merged, d.prs) }])),
		},
		first_time_contributor_share: { marker_pct: pct(ftA, agentRead), non_bot_pct: pct(ftT, nonBotRead) },
		signal_counts: sigTot, sole_main_signal_counts: soleTot, robustness, branch_prefix_prs: branchTot,
		marker_prs_by_tool: toolTot, ext_prs_by_tool: extToolTot, disclosure_sections: discTot, generic_ai_label_prs: labelGeneric,
		api: apiTotals,
	};

	const out = {
		generated: new Date().toISOString(),
		window: { from: `${months[0]}-01`, to: `${months.at(-1)}-${lastDay(months.at(-1))}`, months, pr_states: 'closed (merged + closed-unmerged); open PRs excluded' },
		method: METHOD,
		summary,
		repos: repoResults.map((r) => ({
			repo: r.repo, stars: r.stars, language: r.language, ecosystem: r.ecosystem, source: r.source, merged_last_90d: r.merged_last_90d,
			prs_by_month: Object.fromEntries(Object.entries(r.prs_by_month).map(([m, mo]) => [m, compact(mo)])), capped: r.capped,
			bot_authors: Object.fromEntries(Object.entries(r.bot_authors || {}).sort((a, b) => b[1] - a[1]).slice(0, 15)),
		})),
		excluded_repos: selection.excluded,
		sample_flagged,
		sample_unflagged,
		sample_ext_only,
	};
	return { out, perRepo };
}
function compact(mo) {
	const o = { ...mo };
	for (const k of ['agent_by_signal', 'agent_by_tool', 'ext_by_tool', 'sole_signal', 'branch_prefix', 'disclosure']) if (!Object.keys(o[k]).length) delete o[k];
	return o;
}

const METHOD = {
	metric: 'Headline: "PRs with an AI-tool marker" = closed PRs flagged by any of the five main detectors (field name: agent), as a share of non-bot closed PRs. It is a lower bound on AI involvement: a marker appears only when a tool or author leaves one, and norms differ by project. Each tool/detector is also reported on its own (by_detector_pct, robustness), so no headline rests on a single marker.',
	sample: `Every repo in scripts/candidates.json and scripts/policy-overrides.json (.repos), plus the most-starred repos per primary language (${Object.entries(LANG_QUOTA).map(([k, v]) => `${k} ${v}`).join(', ')}) from GitHub repo search (stars > 2000, not archived/fork/mirror), keeping only those with >= ${MIN_MERGED_90D} PRs merged in the 90 days before the run, and dropping awesome-lists, docs/educational collections and mirrors by name/description/topic keywords (see excluded_repos).`,
	prs: `GraphQL search 'repo:X is:pr is:closed created:<range> sort:created-asc' per calendar month. Months with <= ${MONTH_CAP} closed PRs are read in full. Larger months ('capped') are sampled: the first ${PAGE} PRs by creation time in each of three windows (days 1-10, 11-20, 21-end); 'windows' gives each window's population and counts, and the *_est / share figures weight each window up to its population. Open PRs are excluded (open_now = PRs created that month still open at run time).`,
	fields: 'Per PR: number, url, createdAt, mergedAt, closedAt, state, headRefName, authorAssociation, author login + __typename, title, full body, up to 15 labels, last commit message and author. Detection runs on the full body; only samples keep a 500-char snippet.',
	signals_main: {
		_source: 'The Agent Developer Survey detector list (github_signals.py, AGENTS/VALIDATION dicts, github.com/Rhys-Lindmark/agent-dev-survey), as given on 2026-12-16; recompute from the hits file when it ships its final list.',
		claude_code: 'Body contains "Generated with Claude Code" (also the markdown-link form "Generated with [Claude Code]").',
		codex: 'Head branch starts with codex/ AND the body lacks "Generated with Claude Code". Survey-measured precision 50-93%.',
		copilot: 'Author is the copilot-swe-agent app (GraphQL login copilot-swe-agent / Copilot, type Bot).',
		devin: 'Author is the devin-ai-integration app.',
		cursor: 'Author is the cursor app.',
	},
	signals_recorded: {
		codex_hp: 'Codex high-precision subset, recorded separately (not added to codex): PR author is the chatgpt-codex-connector app, or the last commit author is Codex. GraphQL exposes no viaApp/performed_via_github_app for PRs, so that check is skipped.',
		codex_link: 'Body links chatgpt.com/codex/tasks. The survey counts this only before Oct 2025, so it is outside this window: recorded only.',
		lc_branch_copilot: 'Low-confidence (survey): copilot/ branch (many do not come through the app).', lc_branch_cursor: 'Low-confidence (survey): cursor/ branch.', lc_branch_claude: 'Low-confidence (survey): claude/ branch.',
		'lc_coauthor_<tool>': 'Low-confidence (survey): line-start Co-authored-by trailer naming Claude, Copilot, Codex, Cursor, Aider, Gemini, Amp, OpenCode or Factory, in the body or last commit. Note: GitHub adds "Co-authored-by: Copilot" when a human accepts a Copilot review suggestion.',
		lc_label: 'Low-confidence (survey): a label saying the PR is AI-made (ai-generated, llm-assisted, ai-slop, "Code agent slop", vibe-coded, ...). Generic topic labels (ai, llm, agent, copilot) are only counted in label_generic, since AI repos use them for components.',
		x_bot_other: 'Extra: author is another AI-agent Bot (claude, chatgpt-codex-connector, google-labs-jules, openhands, sweep-ai, coderabbitai, codegen-sh, seer-by-sentry, amazon-q-developer, factory-droid, ...).',
		x_footer: 'Extra: line-anchored footer naming an AI tool ("🤖 Generated with ...", "Made with Cursor", "This PR was generated/written/authored by|with <AI tool>", "PR created automatically by Jules", "Link to Devin run"). Excludes Copilot description summaries ("Generated by Copilot at <sha>") and Cursor Bugbot review notes.',
		x_agent_link: 'Extra: link to an agent task/session page (chatgpt.com/codex/tasks, cursor.com/background-agent, app.devin.ai/sessions, jules.google.com/task, claude.ai/code/session_, app.all-hands.dev, ampcode.com/threads, app.coderabbit.ai/code/tasks) or Copilot\'s PR marker.',
		x_trailer: 'Extra: Assisted-by:/Generated-by:/Written-by: <AI>, "AI-assisted: <not no>", "aider: " commit prefix, or Co-authored-by naming an AI tool outside the survey list (Devin, OpenHands, Jules, Kiro, ...).',
		x_disclosure: 'Extra: an explicit AI-disclosure section (heading or "AI disclosure:/AI usage:/Use of AI/Was generative AI tooling used" line) whose answer says AI was used. "disclosure" counts every section found by verdict: yes / no / mixed / unclear (e.g. unfilled template).',
		x_first_person: 'Extra, weak: line-start "I/We used <AI tool> to/for ...".',
		x_branch_other: 'Extra, weak: devin/, jules/, openhands/, coderabbit/, sweep/, ... branch.',
	},
	tiers: 'agent = any main detector (the headline). agent_ext = main OR any lc_* OR x_bot_other/x_footer/x_agent_link/x_trailer/x_disclosure (a wider, lower-precision count). agent_broad = any signal at all. dep_bot = no agent_ext marker and the author is any other Bot or a *bot/*-robot user (dependabot, renovate, pre-commit-ci, github-actions, release/translation bots); shares exclude dep_bot from the denominator. agent_by_signal counts every signal that fired on any PR in the month (whatever the tier); sole_signal counts PRs flagged by exactly one main detector.',
	tool_names: 'agent_by_tool counts marker PRs by main detector (claude, codex, copilot, devin, cursor). ext_by_tool attributes agent_ext PRs by tool names found in the evidence. Jules is counted in totals but grouped under "other", not broken out.',
	hits_file: 'data/ai-prs-hits.jsonl.gz: one JSON line per PR read with any raw hit (any signal, an AI-ish label, a non-dependency Bot author, an AI-product branch prefix, or a body/commit line mentioning an AI tool, a trailer or "AI"). Fields: repo, n, m (month), state, created, w (sampling weight: 1, or window population / PRs read), author, type, assoc, branch, labels (AI-ish only), signals, disclosure verdict, dep_bot, hits (each signal\'s matched text), lines (up to 6 matching lines from the comment/code-stripped body and last commit message). PRs not in the file had no hit; totals per month come from prs_by_month.',
	weighting: 'Shares in summary.monthly are pooled over repos with sampled months weighted to their populations, so busy repos weigh more; repo_median/mean_share_pct give each repo (>= 10 non-bot PRs that month) equal weight.',
	samples: `sample_flagged: ${SAMPLE_N} PRs drawn uniformly from all marker PRs read. sample_unflagged: ${SAMPLE_N} drawn uniformly from all non-bot PRs without a main marker (they may carry lower-tier signals). sample_ext_only: 40 PRs with an agent_ext marker but no main marker. Seed ${SEED}.`,
};

// Rebuild the cache from data/ai-prs.partial.json + data/ai-prs-hits.jsonl.gz, so a stopped crawl can
// continue on another day or machine. Existing cache files win.
function seedCacheFromPartial(path) {
	mkdirSync(CACHE, { recursive: true });
	const p = JSON.parse(readFileSync(path, 'utf8'));
	if (!existsSync(join(CACHE, 'repos.json'))) writeFileSync(join(CACHE, 'repos.json'), JSON.stringify(p.resume.selection));
	if (!existsSync(join(CACHE, 'plan.json'))) writeFileSync(join(CACHE, 'plan.json'), JSON.stringify(p.resume.plan));
	const hitsByRepo = {};
	if (existsSync(HITS_OUT)) {
		for (const line of gunzipSync(readFileSync(HITS_OUT)).toString('utf8').split('\n')) {
			if (!line) continue;
			const h = JSON.parse(line);
			(hitsByRepo[h.repo] ||= []).push(h);
		}
	}
	const byRepo = Object.fromEntries(p.repos.map((r) => [r.repo, r]));
	let n = 0;
	for (const st of p.resume.repo_state) {
		const file = join(CACHE, `${safe(st.repo)}.json`);
		if (existsSync(file)) continue;
		const prs_by_month = Object.fromEntries(Object.entries(byRepo[st.repo].prs_by_month).map(([m, mo]) => [m, { ...emptyMonth(), ...mo }]));
		writeFileSync(file, JSON.stringify({ ...st, prs_by_month, hits: hitsByRepo[st.repo] || [] }));
		n++;
	}
	log(`seeded ${n} repo caches from ${path}`);
}

// =====================================================================================
async function main() {
	mkdirSync(CACHE, { recursive: true });
	const months = monthsBack(END_MONTH, N_MONTHS);
	const since90 = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
	log(`window ${months[0]}..${months.at(-1)}, cache ${CACHE}`);
	if (RESUME_FROM) seedCacheFromPartial(RESUME_FROM);
	if (!REPORT_ONLY) await refreshRateLimit();
	const selection = await selectRepos(since90);
	let repos = selection.repos;
	if (ONLY_REPOS) repos = repos.filter((r) => ONLY_REPOS.includes(r.repo));
	if (LIMIT) repos = repos.slice(0, LIMIT);
	log(`${repos.length} repos in sample (${selection.excluded.length} excluded)`);

	if (!REPORT_ONLY) {
		// Plan: monthly closed/open counts per repo (cheap, 24 aliased counts per query).
		const planPath = join(CACHE, 'plan.json');
		const plans = existsSync(planPath) ? JSON.parse(readFileSync(planPath, 'utf8')) : {};
		await pool(repos.filter((r) => !plans[r.repo]), CONCURRENCY, async (r) => {
			plans[r.repo] = await planRepo(r.repo, months);
			writeFileSync(planPath, JSON.stringify(plans));
		});
		let pages = 0;
		for (const r of repos) for (const m of months) { const c = plans[r.repo][m].closed; pages += c > MONTH_CAP ? 3 : Math.ceil(c / PAGE); }
		log(`plan: ~${pages} PR pages to read (~${pages * 2} GraphQL points)`);

		const todo = repos.filter((r) => !existsSync(join(CACHE, `${safe(r.repo)}.json`)));
		let done = repos.length - todo.length;
		await pool(todo, CONCURRENCY, async (r) => {
			try {
				const result = await processRepo(r, months, plans[r.repo]);
				writeFileSync(join(CACHE, `${safe(r.repo)}.json`), JSON.stringify(result));
				done++;
				const a = Object.values(result.prs_by_month).reduce((s, m) => [s[0] + m.total, s[1] + m.agent], [0, 0]);
				log(`${done}/${repos.length} ${r.repo}: ${a[0]} PRs, ${a[1]} agent, ${result.api.calls} calls, budget ${rl.remaining}`);
			} catch (e) {
				log(`FAILED ${r.repo}: ${e.message}`);
			}
		});
	}

	const results = repos.map((r) => join(CACHE, `${safe(r.repo)}.json`)).filter(existsSync).map((p) => JSON.parse(readFileSync(p, 'utf8')));
	// API use. Per-repo counts are exact for repos fetched after the per-repo counter was added
	// (per_repo_exact); earlier caches counted all concurrent workers' calls, so the planned page count
	// (one call per page, ~2 points each, plus retries) is the reliable lower bound across resumed runs.
	const ledgerPath = join(CACHE, 'api-ledger.json');
	const ledger = existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : [];
	if (!REPORT_ONLY) ledger.push({ at: new Date().toISOString(), ...stats, minutes: Math.round((Date.now() - started) / 6000) / 10 });
	writeFileSync(ledgerPath, JSON.stringify(ledger, null, 1));
	const planCache = existsSync(join(CACHE, 'plan.json')) ? JSON.parse(readFileSync(join(CACHE, 'plan.json'), 'utf8')) : {};
	let plannedPages = 0;
	for (const r of results) for (const m of months) { const c = planCache[r.repo]?.[m]?.closed || 0; plannedPages += c > MONTH_CAP ? 3 : Math.ceil(c / PAGE); }
	const exact = results.filter((r) => r.api.per_repo_exact);
	const apiTotals = {
		pr_pages_planned: plannedPages, plan_calls: results.length, selection_calls: Math.ceil((selection.pool_size || 945) / 20) + Object.keys(LANG_QUOTA).length,
		graphql_points_est: plannedPages * 2 + results.length + Math.ceil((selection.pool_size || 945) / 20),
		exact_repos: { repos: exact.length, calls: exact.reduce((s, r) => s + r.api.calls, 0), points: exact.reduce((s, r) => s + r.api.graphql_cost, 0) },
		invocations: ledger,
		note: 'Calls in invocations[] include retries and the calls of repos interrupted by a restart; wall-clock runtime is the sum of invocation minutes (plus any sleep of the host).',
	};
	const { out, perRepo } = build(results, selection, months, apiTotals);
	mkdirSync(dirname(OUT), { recursive: true });
	const done = new Set(results.map((r) => r.repo));
	if (done.size < repos.length) {
		// Incomplete crawl: write a partial file that also carries everything needed to resume
		// (node scripts/ai-prs.mjs ... --resume-from data/ai-prs.partial.json), and leave ai-prs.json alone.
		const plan = existsSync(join(CACHE, 'plan.json')) ? JSON.parse(readFileSync(join(CACHE, 'plan.json'), 'utf8')) : {};
		const partial = {
			partial: true,
			progress: { repos_done: done.size, repos_total: repos.length, done: [...done], todo: repos.filter((r) => !done.has(r.repo)).map((r) => r.repo) },
			...out,
			resume: {
				args: { end: END_MONTH, months: N_MONTHS, seed: SEED },
				selection, plan,
				repo_state: results.map(({ prs_by_month, hits, ...rest }) => {
					// Older caches kept every marker PR; keep a uniform 20 (flagged_seen keeps the true count).
					if (rest.flagged.length > 20) {
						const rnd = mulberry32(SEED ^ hash(rest.repo));
						const f = [...rest.flagged];
						for (let i = f.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [f[i], f[j]] = [f[j], f[i]]; }
						rest = { ...rest, flagged: f.slice(0, 20), flagged_seen: rest.flagged_seen ?? rest.flagged.length };
					}
					return rest;
				}), // prs_by_month is in repos[]; hits are in the hits file
			},
		};
		writeFileSync(PARTIAL_OUT, JSON.stringify(partial));
		log(`partial: ${done.size}/${repos.length} repos -> ${PARTIAL_OUT}`);
	} else {
		writeFileSync(OUT, JSON.stringify(out));
	}
	writeFileSync(HITS_OUT, gzipSync(results.flatMap((r) => r.hits || []).map((h) => JSON.stringify(h)).join('\n') + '\n'));
	writeFileSync(join(CACHE, 'per-repo.json'), JSON.stringify(perRepo, null, 1));
	report(out);
}

function report(out) {
	const s = out.summary;
	const p = (...a) => console.log(...a);
	const f = (x, n) => String(x ?? '-').padStart(n);
	p(`\nPRs with an AI-tool marker (lower bound) in popular OSS repos, ${out.window.from} .. ${out.window.to}`);
	p(`Repos: ${s.repos_sampled}; PRs read: ${s.prs_read} (est. ${s.prs_closed_est} closed PRs); ${s.repo_months_capped} repo-months sampled at ${MONTH_CAP}/month in ${s.repos_capped} repos`);
	p(`Marker PRs read: ${s.marker_prs_read}; ext tier: ${s.ext_prs_read}; any signal: ${s.broad_prs_read}; dependency/automation bots: ${s.dep_bot_prs_read}\n`);
	p(`month     read  marker%  ${MAIN.map((k) => k.padStart(11)).join('')}    ext%  broad%  unwtd%  repo-med%  repo-mean%`);
	for (const m of s.monthly) p(`${m.month}  ${f(m.prs_read, 6)}  ${f(m.marker_share_pct, 7)}  ${MAIN.map((k) => f(m.by_detector_pct[k], 11)).join('')}  ${f(m.ext_share_pct, 6)}  ${f(m.broad_share_pct, 6)}  ${f(m.unweighted_sample_share_pct, 6)}  ${f(m.repo_median_share_pct, 9)}  ${f(m.repo_mean_share_pct, 10)}`);
	p('\nTop 15 repos by marker share (>= 50 PRs read):');
	for (const r of s.top15_by_marker_share) p(`  ${r.repo.padEnd(42)} ${f(r.marker_share_pct, 5)}%  last3 ${f(r.last3_share_pct, 5)}%  ext ${f(r.ext_share_pct, 5)}%  (${r.marker_est}/${r.non_bot_est} non-bot) ${JSON.stringify(r.by_detector)}`);
	p('\nTop 15 repos by ext-tier share:');
	for (const r of s.top15_by_ext_share) p(`  ${r.repo.padEnd(42)} ext ${f(r.ext_share_pct, 5)}%  marker ${f(r.marker_share_pct, 5)}%  (${r.non_bot_est} non-bot)`);
	p('\nMerge rate:', JSON.stringify(s.merge_rate, null, 1));
	p('By ecosystem:', JSON.stringify(s.by_ecosystem));
	p('Signal counts:', JSON.stringify(s.signal_counts));
	p('Sole main signal:', JSON.stringify(s.sole_main_signal_counts));
	p('Robustness:', JSON.stringify(s.robustness));
	p('Branch prefixes (all PRs read):', JSON.stringify(s.branch_prefix_prs));
	p('Marker PRs by tool:', JSON.stringify(s.marker_prs_by_tool), ' ext by tool:', JSON.stringify(s.ext_prs_by_tool));
	p('Disclosure sections:', JSON.stringify(s.disclosure_sections), 'generic AI labels:', s.generic_ai_label_prs);
	p('First-time contributors:', JSON.stringify(s.first_time_contributor_share));
	p('API:', JSON.stringify(s.api));
}

export { classify, parseDisclosure };
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => { console.error(e); process.exit(1); });
