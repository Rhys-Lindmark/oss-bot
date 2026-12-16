#!/usr/bin/env node
// How many pull requests to popular open-source repos come from AI coding agents?
// Measures it from GitHub data alone and writes data/ai-prs.json.
//
// Reproduce (needs an authenticated `gh` CLI; no other deps, no LLM calls, read-only):
//
//   node scripts/ai-prs.mjs --end 2026-11 --months 12 --seed 42 --cache /tmp/ai-prs-cache
//
// The run takes 1-3 hours and roughly 10k GraphQL points (two hourly budgets). It is resumable:
// each repo's result is cached in --cache, so rerunning the same command picks up where it
// stopped. Other flags: --concurrency 3 (parallel gh calls), --reserve 600 (GraphQL points to
// leave for other tools sharing the token), --limit N (only the first N repos, for a smoke test),
// --report-only (rebuild data/ai-prs.json and the report from the cache, no API calls).
//
// Method in brief (the full text goes into the output's `method` field):
//   1. Sample: every repo in candidates.json and policy-overrides.json, plus the most-starred repos
//      per language that merged >= 30 PRs in the last 90 days (awesome-lists, docs/educational
//      collections, mirrors and archived repos excluded).
//   2. PRs: GraphQL search `repo:X is:pr is:closed created:<month>` per calendar month. Months with
//      <= 300 closed PRs are read in full; bigger months are sampled as the first 100 PRs (by
//      creation time) in each of three ~10-day windows, and weighted back up by each window's count.
//   3. Signals per PR (see classify()): bot author, footers/trailers/agent-session links in the body
//      or last commit, AI labels, an explicit AI-disclosure section. A PR counts as `agent` only on
//      strict signals; weaker ones (branch prefix, Copilot co-author trailer, first-person "I used X
//      to") count only toward `agent_broad`.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
const OUT = join(root, 'data', 'ai-prs.json');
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

async function gql(query, vars = {}, tries = 7) {
	for (let attempt = 1; ; attempt++) {
		await waitForBudget();
		const args = ['api', 'graphql', '-f', `query=${query}`];
		for (const [k, v] of Object.entries(vars)) if (v !== undefined && v !== null) args.push('-f', `${k}=${v}`);
		stats.calls++;
		const { err, stdout, stderr } = await ghRaw(args);
		let json = null;
		try { json = JSON.parse(stdout); } catch {}
		if (json?.data?.rateLimit) {
			rl = { remaining: json.data.rateLimit.remaining, resetAt: Date.parse(json.data.rateLimit.resetAt) / 1000 };
			stats.graphql_cost += json.data.rateLimit.cost;
		}
		if (!err && json?.data && !json.errors) return json.data;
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
	'devin-ai-integration': 'devin', 'google-labs-jules': 'jules', claude: 'claude', 'claude-code': 'claude', 'anthropic-claude': 'claude',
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
	['gemini', /\b(gemini|antigravity|jules)/i],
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
	/^[^\w\n]{0,6}(?:(?:this|the) (?:pr|pull request|change|changeset|patch|commit|fix|code|implementation)(?: and (?:its )?description| description)? (?:was|is|has been|were) )?(?:entirely |fully |mostly |largely |partially |partly |initially |primarily |mainly |co-?)?(?:generated|written|authored|created|drafted|opened|implemented|produced|coded|developed|made|prepared) (?:with|by|using|via|through|in) (?:the )?(?:help of |assistance (?:of|from) |support of )?(?:an? )?\[?(?:claude(?: code)?|codex|openai codex|github copilot|copilot(?: (?:coding )?agent)?|cursor(?: agent)?|devin|jules|openhands|aider|gemini(?: cli)?|amp|windsurf|cline|kiro|junie|opencode|chatgpt|gpt-?[0-9][\w.-]*|an? (?:ai|llm)(?: coding)?(?: agent| assistant| tool)?|ai(?: coding)?(?: agent| assistant| tools?)|llms?|coding agent)\b/im,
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
		if (colon < 0 && !isHeading) answer = line.replace(DISCLOSURE_HEAD_RXS.find((rx) => rx.test(line)), '');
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
	if (hasBoxes) {
		if (!checked.length) return 'unclear';
		const vs = checked.map(judge);
		if (vs.includes('yes')) return vs.includes('no') ? 'mixed' : 'yes';
		if (vs.includes('mixed')) return 'mixed';
		if (vs.includes('no')) return 'no';
		return 'unclear';
	}
	const t = ls.join(' ').trim();
	if (!t) return 'unclear';
	if (NEG_VALUE.test(t) && !/\bbut\b/i.test(t)) return 'no';
	return judge(t);
}

// Weak: first-person use statement at the start of a line ("I used Claude Code to ...").
const FIRST_PERSON_RX = /^[^\w\n]{0,4}(?:I|We)(?: have| had)? (?:used|use|leveraged|relied on|asked|had|prompted|worked with) (?:the help of )?(?:[\w.-]+ ){0,2}?(?:Claude(?: Code)?|Codex|Copilot|Cursor|ChatGPT|Gemini(?: CLI)?|GPT-?[0-9][\w.-]*|Devin|Jules|OpenHands|Aider|Windsurf|Antigravity|an? (?:AI|LLM)(?: agent| assistant| tool)?|AI(?: agent| assistant| tools?)|LLMs?)\b(?: (?:Code|CLI|agent))? (?:to|for|in|while|when)\b/m;
// Weak: agent products' default branch prefixes.
const BRANCH_RX = /^(codex|cursor|copilot|devin|claude|jules|openhands|coderabbit|sweep)\//i;

const STRICT = new Set(['a_bot_author', 'b_footer', 'b_agent_link', 'b_trailer', 'c_label', 'd_disclosure']);

function classify(pr) {
	const signals = new Set();
	const tools = new Set();
	const evidence = [];
	const add = (sig, ev, toolHint) => {
		signals.add(sig);
		if (ev && evidence.length < 3) evidence.push(`${sig}: ${ev.replace(/\s+/g, ' ').trim().slice(0, 200)}`);
		for (const t of toolHint ? [toolHint] : toolsIn(ev || '')) tools.add(t);
	};
	const login = (pr.author?.login || 'ghost').replace(/\[bot\]$/, '');
	const isBot = pr.author?.__typename === 'Bot';
	const lc = login.toLowerCase();

	// (a)
	if (isBot && AGENT_BOTS[lc]) add('a_bot_author', `${login}[bot]`, AGENT_BOTS[lc]);
	else if (AGENT_USERS[lc]) add('a_bot_author', login, AGENT_USERS[lc]);

	const raw = pr.body || '';
	const body = cleanBody(raw);
	const commit = pr.commits?.nodes?.[0]?.commit?.message || '';

	// (b1) footers
	for (const src of [body, commit]) {
		for (const rx of FOOTER_RXS) {
			const m = src.match(rx);
			if (!m) continue;
			const lineOf = src.slice(Math.max(0, src.lastIndexOf('\n', m.index) + 1)).split('\n')[0];
			if (FOOTER_EXCLUDE.test(lineOf)) continue;
			add('b_footer', lineOf);
			break;
		}
	}
	// (b2) agent session links (raw body: some products hide markers in comments)
	for (const rx of LINK_RXS) {
		const m = raw.match(rx);
		if (m) { add('b_agent_link', raw.slice(Math.max(0, m.index - 40), m.index + 60)); break; }
	}
	// (b3) trailers
	for (const src of [body, commit]) {
		for (const m of src.matchAll(COAUTHOR_RX)) {
			if (COAUTHOR_AI.test(m[1])) add('b_trailer', m[0]);
			else if (COAUTHOR_COPILOT.test(m[1])) add('b_copilot_coauthor', m[0], 'copilot');
		}
		for (const m of src.matchAll(BYLINE_RX)) if (AI_NAME.test(m[1]) && !NEG_VALUE.test(m[1])) add('b_trailer', m[0]);
		for (const m of src.matchAll(AI_ASSISTED_RX)) if (!NEG_VALUE.test(m[1]) && m[1].trim()) add('b_trailer', m[0]);
	}
	if (AIDER_COMMIT_RX.test(commit)) add('b_trailer', 'aider: (commit prefix)', 'aider');

	// (c) labels
	let labelGeneric = false;
	for (const l of pr.labels?.nodes || []) {
		if (LABEL_STRONG.test(l.name)) add('c_label', `label "${l.name}"`);
		else if (LABEL_GENERIC.test(l.name)) labelGeneric = true;
	}

	// (d) disclosure section
	const disc = parseDisclosure(body);
	let disclosure = null;
	if (disc) {
		disclosure = disc.verdict;
		if (disc.verdict === 'yes') add('d_disclosure', disc.text);
	}
	// weak signals
	const fp = body.match(FIRST_PERSON_RX);
	if (fp) add('d_first_person', fp[0]);
	if (BRANCH_RX.test(pr.headRefName || '')) add('e_branch', `branch ${pr.headRefName}`, pr.headRefName.split('/')[0].toLowerCase());

	const agent = [...signals].some((s) => STRICT.has(s));
	const agentBroad = signals.size > 0;
	const depBot = !agent && (isBot || BOTLIKE_USER.test(login));
	return { agent, agentBroad, signals: [...signals], tools: [...tools], evidence, depBot, disclosure, labelGeneric, login, isBot };
}

// =====================================================================================
// Phase 1: repo sample
// =====================================================================================
const EXCLUDE_TEXT = /awesome|curated list|\blist of\b|interview|roadmap|cheat[- ]?sheet|tutorials?\b|\bbooks?\b|free-programming|public-apis|system[- ]design|\bguides?\b|\bcourses?\b|learning resources|\bmirror\b|read-only|readonly|leetcode|algorithms|30-seconds|snippets|exercises|\bexamples?\b|questions|hello-?world|for beginners|study|notes\b|handbook|resources\b|best practices|style ?guide|\bdocs?\b(?! ?(?:site|generator|engine))/i;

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
	const out = { repos, excluded };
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
      commits(last: 1) { nodes { commit { message } } }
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

async function fetchSearch(q, max) {
	const nodes = [];
	let after = null;
	let issueCount = 0;
	do {
		const d = await gql(PR_QUERY, { q, after });
		issueCount = d.search.issueCount;
		nodes.push(...d.search.nodes.filter((n) => n && n.number));
		after = d.search.pageInfo.hasNextPage ? d.search.pageInfo.endCursor : null;
	} while (after && nodes.length < max);
	return { nodes: nodes.slice(0, max), issueCount };
}

function emptyMonth() {
	return {
		total: 0, agent: 0, agent_broad: 0, agent_by_signal: {}, agent_by_tool: {}, sole_signal: {}, dep_bot: 0,
		merged_total: 0, merged_agent: 0, closed_unmerged_total: 0, closed_unmerged_agent: 0,
		first_time_total: 0, first_time_agent: 0, disclosure: {}, label_generic: 0,
	};
}
const inc = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

function tally(m, pr, c) {
	m.total++;
	const merged = pr.state === 'MERGED';
	if (merged) m.merged_total++; else m.closed_unmerged_total++;
	const firstTime = ['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE'].includes(pr.authorAssociation);
	if (firstTime && !c.depBot) m.first_time_total++;
	if (c.depBot) m.dep_bot++;
	if (c.disclosure) inc(m.disclosure, c.disclosure);
	if (c.labelGeneric) m.label_generic++;
	if (c.agentBroad) {
		m.agent_broad++;
		for (const s of c.signals) inc(m.agent_by_signal, s);
		if (c.signals.length === 1) inc(m.sole_signal, c.signals[0]);
	}
	if (c.agent) {
		m.agent++;
		for (const t of c.tools.length ? c.tools : ['unknown']) inc(m.agent_by_tool, t);
		if (merged) m.merged_agent++; else m.closed_unmerged_agent++;
		if (firstTime) m.first_time_agent++;
	}
}

async function processRepo(meta, months, plan) {
	const repo = meta.repo;
	const t0 = Date.now();
	const calls0 = stats.calls;
	const cost0 = stats.graphql_cost;
	const prs_by_month = {};
	const capped = [];
	const flagged = [];
	const reservoir = [];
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
			const { nodes, issueCount } = await fetchSearch(q, pop <= MONTH_CAP ? MONTH_CAP : PAGE);
			const w = { range, population: issueCount, n: 0, agent: 0, agent_broad: 0, dep_bot: 0, merged_total: 0, merged_agent: 0 };
			for (const pr of nodes) {
				const c = classify(pr);
				tally(agg, pr, c);
				w.n++;
				if (c.agent) w.agent++;
				if (c.agentBroad) w.agent_broad++;
				if (c.depBot) w.dep_bot++;
				if (pr.state === 'MERGED') { w.merged_total++; if (c.agent) w.merged_agent++; }
				const rec = () => ({
					url: pr.url, repo, month: m, title: pr.title.slice(0, 160), author: c.login + (c.isBot ? '[bot]' : ''), state: pr.state,
					signals: c.signals, tools: c.tools, evidence: c.evidence, body_snippet: (pr.body || '').slice(0, 500),
				});
				if (c.agent) flagged.push(rec());
				else if (!c.depBot) {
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
		prs_by_month, capped, flagged, reservoir, unflagged_seen: unflaggedSeen,
		api: { calls: stats.calls - calls0, graphql_cost: stats.graphql_cost - cost0, seconds: Math.round((Date.now() - t0) / 1000) },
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
	if (!mo.sampled) return { total: mo.total, agent: mo.agent, broad: mo.agent_broad, dep: mo.dep_bot, merged: mo.merged_total, mergedAgent: mo.merged_agent };
	const e = { total: 0, agent: 0, broad: 0, dep: 0, merged: 0, mergedAgent: 0 };
	for (const w of mo.windows) {
		if (!w.n) continue;
		const f = w.population / w.n;
		e.total += w.population; e.agent += w.agent * f; e.broad += w.agent_broad * f; e.dep += w.dep_bot * f;
		e.merged += w.merged_total * f; e.mergedAgent += w.merged_agent * f;
	}
	return e;
}

function build(repoResults, selection, months, apiTotals) {
	const rand = mulberry32(SEED);
	const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
	const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);

	// Samples for hand-checking. Flagged: uniform over all flagged PRs read. Unflagged: uniform over all
	// non-bot unflagged PRs read, drawn from per-repo reservoirs in proportion to each repo's count.
	const allFlagged = repoResults.flatMap((r) => r.flagged);
	const sample_flagged = shuffle([...allFlagged]).slice(0, SAMPLE_N);
	const sample_unflagged = [];
	const res = repoResults.map((r) => ({ left: r.unflagged_seen, items: shuffle([...r.reservoir]) }));
	while (sample_unflagged.length < SAMPLE_N) {
		const tot = res.reduce((s, r) => s + (r.items.length ? r.left : 0), 0);
		if (!tot) break;
		let x = rand() * tot;
		const r = res.find((r) => r.items.length && (x -= r.left) < 0) || res.find((r) => r.items.length);
		sample_unflagged.push(r.items.pop());
		r.left--;
	}

	// Per-month pooled (estimated) shares, excluding dependency/automation bots from the denominator.
	const monthly = months.map((m) => {
		let tot = 0, agent = 0, broad = 0, dep = 0, sTot = 0, sAgent = 0, sDep = 0;
		const repoShares = [];
		for (const r of repoResults) {
			const mo = r.prs_by_month[m];
			const e = est(mo);
			tot += e.total; agent += e.agent; broad += e.broad; dep += e.dep;
			sTot += mo.total; sAgent += mo.agent; sDep += mo.dep_bot;
			if (mo.total - mo.dep_bot >= 10) repoShares.push(mo.agent / (mo.total - mo.dep_bot));
		}
		repoShares.sort((a, b) => a - b);
		return {
			month: m, prs_read: sTot, prs_closed_est: Math.round(tot), dep_bot_est: Math.round(dep),
			agent_share_pct: pct(agent, tot - dep), agent_broad_share_pct: pct(broad, tot - dep), unweighted_sample_share_pct: pct(sAgent, sTot - sDep),
			repo_median_share_pct: repoShares.length ? Math.round(1000 * repoShares[Math.floor(repoShares.length / 2)]) / 10 : null,
			repo_mean_share_pct: repoShares.length ? Math.round(1000 * repoShares.reduce((a, b) => a + b, 0) / repoShares.length) / 10 : null,
			repos_with_10plus: repoShares.length,
		};
	});

	// Per-repo 12-month shares.
	const perRepo = repoResults.map((r) => {
		const e = { total: 0, agent: 0, dep: 0, last3Tot: 0, last3Agent: 0, last3Dep: 0, read: 0 };
		months.forEach((m, i) => {
			const x = est(r.prs_by_month[m]);
			e.total += x.total; e.agent += x.agent; e.dep += x.dep; e.read += r.prs_by_month[m].total;
			if (i >= months.length - 3) { e.last3Tot += x.total; e.last3Agent += x.agent; e.last3Dep += x.dep; }
		});
		const sig = {};
		const tools = {};
		for (const m of months) {
			for (const [k, v] of Object.entries(r.prs_by_month[m].agent_by_signal)) inc(sig, k, v);
			for (const [k, v] of Object.entries(r.prs_by_month[m].agent_by_tool)) inc(tools, k, v);
		}
		return {
			repo: r.repo, language: r.language, stars: r.stars, prs_read: e.read, prs_est: Math.round(e.total), non_bot_est: Math.round(e.total - e.dep),
			agent_est: Math.round(e.agent), agent_share_pct: pct(e.agent, e.total - e.dep), last3_share_pct: pct(e.last3Agent, e.last3Tot - e.last3Dep),
			top_signal: Object.entries(sig).sort((a, b) => b[1] - a[1])[0]?.[0] || null, top_tool: Object.entries(tools).sort((a, b) => b[1] - a[1])[0]?.[0] || null,
		};
	});
	const top15 = perRepo.filter((r) => r.prs_read >= 50 && r.agent_share_pct !== null).sort((a, b) => b.agent_share_pct - a.agent_share_pct).slice(0, 15);

	// Merge rates: pooled (weighted), and within-repo (paired) to avoid a composition effect.
	let aT = 0, aM = 0, hT = 0, hM = 0;
	const diffs = [];
	for (const r of repoResults) {
		let raT = 0, raM = 0, rhT = 0, rhM = 0;
		for (const m of months) {
			const mo = r.prs_by_month[m];
			const e = est(mo);
			// Human (non-agent, non-bot) merged ≈ merged - mergedAgent - merged dep-bot; dep-bot merges are not
			// tracked per window, so use the read sample's ratio for them.
			const depMergedFrac = mo.total ? mo.dep_bot / mo.total : 0;
			raT += e.agent; raM += e.mergedAgent;
			const humanTot = e.total - e.agent - e.dep;
			const humanMerged = Math.max(0, e.merged - e.mergedAgent - e.dep * (mo.merged_total ? Math.min(1, (mo.merged_total - mo.merged_agent) / Math.max(1, mo.total - mo.agent)) : depMergedFrac));
			rhT += humanTot; rhM += humanMerged;
		}
		aT += raT; aM += raM; hT += rhT; hM += rhM;
		if (raT >= 10 && rhT >= 10) diffs.push({ repo: r.repo, agent: raM / raT, human: rhM / rhT });
	}
	// Exact (unweighted) version on the PRs actually read, where dep-bot merges are known? Not stored per PR,
	// so the pooled numbers above use estimates; the sample-only version below is exact for read PRs.
	let sAT = 0, sAM = 0, sNT = 0, sNM = 0;
	for (const r of repoResults) for (const m of months) {
		const mo = r.prs_by_month[m];
		sAT += mo.agent; sAM += mo.merged_agent;
		sNT += mo.total - mo.agent; sNM += mo.merged_total - mo.merged_agent;
	}
	diffs.sort((a, b) => (a.agent - a.human) - (b.agent - b.human));
	const medDiff = diffs.length ? diffs[Math.floor(diffs.length / 2)] : null;

	// Signal and tool totals (PRs read, not weighted).
	const sigTot = {}, soleTot = {}, toolTot = {}, discTot = {};
	let readTotal = 0, agentRead = 0, broadRead = 0, depRead = 0, labelGeneric = 0, ftT = 0, ftA = 0;
	for (const r of repoResults) for (const m of months) {
		const mo = r.prs_by_month[m];
		readTotal += mo.total; agentRead += mo.agent; broadRead += mo.agent_broad; depRead += mo.dep_bot; labelGeneric += mo.label_generic;
		ftT += mo.first_time_total; ftA += mo.first_time_agent;
		for (const [k, v] of Object.entries(mo.agent_by_signal)) inc(sigTot, k, v);
		for (const [k, v] of Object.entries(mo.sole_signal)) inc(soleTot, k, v);
		for (const [k, v] of Object.entries(mo.agent_by_tool)) inc(toolTot, k, v);
		for (const [k, v] of Object.entries(mo.disclosure)) inc(discTot, k, v);
	}
	const byEco = {};
	for (const r of repoResults) {
		const e = byEco[r.ecosystem] ||= { repos: 0, total: 0, agent: 0, dep: 0 };
		e.repos++;
		for (const m of months) { const x = est(r.prs_by_month[m]); e.total += x.total; e.agent += x.agent; e.dep += x.dep; }
	}

	const summary = {
		repos_sampled: repoResults.length,
		prs_read: readTotal, prs_closed_est: Math.round(repoResults.reduce((s, r) => s + months.reduce((t, m) => t + est(r.prs_by_month[m]).total, 0), 0)),
		agent_prs_read: agentRead, agent_broad_prs_read: broadRead, dep_bot_prs_read: depRead,
		repos_capped: repoResults.filter((r) => r.capped.length).length, repo_months_capped: repoResults.reduce((s, r) => s + r.capped.length, 0),
		monthly,
		by_ecosystem: Object.fromEntries(Object.entries(byEco).map(([k, e]) => [k, { repos: e.repos, agent_share_pct: pct(e.agent, e.total - e.dep) }])),
		top15_by_agent_share: top15,
		merge_rate: {
			pooled_weighted: { agent_pct: pct(aM, aT), human_pct: pct(hM, hT), agent_prs_est: Math.round(aT), human_prs_est: Math.round(hT) },
			prs_read_unweighted: { agent_pct: pct(sAM, sAT), non_agent_incl_bots_pct: pct(sNM, sNT) },
			within_repo: { repos: diffs.length, median_repo: medDiff && { repo: medDiff.repo, agent_pct: pct(medDiff.agent, 1), human_pct: pct(medDiff.human, 1) }, repos_agent_lower: diffs.filter((d) => d.agent < d.human).length },
		},
		first_time_contributor_share: { agent_pct: pct(ftA, agentRead), non_bot_pct: pct(ftT, readTotal - depRead) },
		signals_on_flagged_prs: sigTot, sole_signal_counts: soleTot, tools_on_agent_prs: toolTot, disclosure_sections: discTot, generic_ai_label_prs: labelGeneric,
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
		})),
		excluded_repos: selection.excluded,
		sample_flagged,
		sample_unflagged,
	};
	return { out, perRepo };
}
function compact(mo) {
	const o = { ...mo };
	for (const k of ['agent_by_signal', 'agent_by_tool', 'sole_signal', 'disclosure']) if (!Object.keys(o[k]).length) delete o[k];
	return o;
}

const METHOD = {
	sample: `Every repo in scripts/candidates.json and scripts/policy-overrides.json (.repos), plus the most-starred repos per primary language (${Object.entries(LANG_QUOTA).map(([k, v]) => `${k} ${v}`).join(', ')}) from GitHub repo search (stars > 2000, not archived/fork/mirror), keeping only those with >= ${MIN_MERGED_90D} PRs merged in the 90 days before the run, and dropping awesome-lists, docs/educational collections and mirrors by name/description/topic keywords (see excluded_repos).`,
	prs: `GraphQL search 'repo:X is:pr is:closed created:<range> sort:created-asc' per calendar month. Months with <= ${MONTH_CAP} closed PRs are read in full. Larger months ('capped') are sampled: the first ${PAGE} PRs by creation time in each of three windows (days 1-10, 11-20, 21-end); 'windows' gives each window's population and sample counts, and *_est / share figures weight each window up to its population. Open PRs are excluded (open_now records how many PRs created that month were still open at run time).`,
	fields: 'Per PR: number, url, createdAt, mergedAt, closedAt, state, headRefName, authorAssociation, author login + __typename, title, full body, up to 15 labels, last commit message. Detection runs on the full body; only samples keep a 500-char snippet.',
	signals: {
		a_bot_author: 'Author is a Bot account of an AI coding agent (copilot-swe-agent, devin-ai-integration, google-labs-jules, claude, cursor, chatgpt-codex-connector, openhands, sweep-ai, coderabbitai, codegen-sh, seer-by-sentry, amazon-q-developer, factory-droid, ...). Strict.',
		b_footer: 'Agent footer line in body or last commit: "Generated with [Claude Code]", "🤖 Generated with/by ...", "Made with Cursor", line-start "This PR was generated/written/created by|with <AI tool>", "PR created automatically by Jules", "Link to Devin run". Excludes Copilot description summaries ("Generated by Copilot at <sha>") and Cursor Bugbot notes. Strict.',
		b_agent_link: 'Link to an agent task/session page (chatgpt.com/codex/tasks, cursor.com/background-agent, app.devin.ai/sessions, jules.google.com/task, claude.ai/code/session_, app.all-hands.dev, ampcode.com/threads, app.coderabbit.ai/code/tasks) or the Copilot coding agent marker. Strict.',
		b_trailer: 'Line-start trailer naming an AI tool: Co-authored-by: Claude/Codex/Cursor Agent/Devin/Jules/OpenHands/aider/Gemini/..., Assisted-by:/Generated-by:/Written-by: <AI>, AI-assisted: <not no>, or an "aider: " commit prefix. Strict.',
		c_label: 'Label that says the PR is AI-made (ai-generated, llm-assisted, ai-slop, vibe-coded, copilot-agent, ...). Strict. Generic topic labels (ai, llm, agent, copilot) are counted separately as label_generic and never count as a signal, since AI repos use them for components.',
		d_disclosure: 'Explicit AI-disclosure section (heading or "AI disclosure:/AI usage:/Use of AI" line) whose answer says AI was used (names a tool or says used/generated/assisted, not negated; for checkboxes, a checked box saying so). Strict. "disclosure" counts every section found by verdict: yes / no / mixed / unclear (unfilled template).',
		b_copilot_coauthor: 'Co-authored-by: Copilot. Broad only: GitHub adds this when a human accepts a Copilot review suggestion.',
		d_first_person: 'Line-start first-person statement "I/We used <AI tool> to/for ...". Broad only.',
		e_branch: 'Head branch starts with an agent product prefix (codex/, cursor/, copilot/, devin/, claude/, jules/, openhands/). Broad only: humans use these too.',
	},
	agent_definition: 'agent = any strict signal. agent_broad = any signal including broad-only ones. dep_bot = not agent and the author is any other Bot account or a *bot/*-robot user (dependabot, renovate, pre-commit-ci, github-actions, release/translation bots); shares exclude dep_bot from the denominator.',
	weighting: 'Shares in summary.monthly are pooled over repos with sampled months weighted to their populations, so busy repos weigh more; repo_median/mean_share_pct give each repo (>= 10 non-bot PRs that month) equal weight.',
	samples: `sample_flagged: ${SAMPLE_N} PRs drawn uniformly from all agent-flagged PRs read. sample_unflagged: ${SAMPLE_N} drawn uniformly from all non-bot PRs not flagged by a strict signal (they may carry broad-only signals). Seed ${SEED}.`,
};

// =====================================================================================
async function main() {
	mkdirSync(CACHE, { recursive: true });
	const months = monthsBack(END_MONTH, N_MONTHS);
	const since90 = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
	log(`window ${months[0]}..${months.at(-1)}, cache ${CACHE}`);
	if (!REPORT_ONLY) await refreshRateLimit();
	const selection = await selectRepos(since90);
	let repos = selection.repos;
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
	const apiTotals = {
		pr_fetch_calls: results.reduce((s, r) => s + r.api.calls, 0),
		pr_fetch_graphql_points: results.reduce((s, r) => s + r.api.graphql_cost, 0),
		this_invocation: { ...stats, minutes: Math.round((Date.now() - started) / 6000) / 10 },
		note: 'pr_fetch_* sums over all (possibly resumed) runs; selection and planning add about 1 point per repo.',
	};
	const { out, perRepo } = build(results, selection, months, apiTotals);
	mkdirSync(dirname(OUT), { recursive: true });
	writeFileSync(OUT, JSON.stringify(out));
	writeFileSync(join(CACHE, 'per-repo.json'), JSON.stringify(perRepo, null, 1));
	report(out, perRepo);
}

function report(out, perRepo) {
	const s = out.summary;
	const p = (...a) => console.log(...a);
	p(`\nAI-agent PRs in popular OSS repos, ${out.window.from} .. ${out.window.to}`);
	p(`Repos: ${s.repos_sampled}; PRs read: ${s.prs_read} (est. ${s.prs_closed_est} closed PRs in population); ${s.repo_months_capped} repo-months sampled at ${MONTH_CAP}/month in ${s.repos_capped} repos`);
	p(`Agent (strict) PRs read: ${s.agent_prs_read}; broad: ${s.agent_broad_prs_read}; dependency/automation bots: ${s.dep_bot_prs_read}\n`);
	p('month    read   agent%  broad%  unweighted%  repo-median%  repo-mean%');
	for (const m of s.monthly) p(`${m.month}  ${String(m.prs_read).padStart(5)}  ${String(m.agent_share_pct).padStart(6)}  ${String(m.agent_broad_share_pct).padStart(6)}  ${String(m.unweighted_sample_share_pct).padStart(11)}  ${String(m.repo_median_share_pct).padStart(12)}  ${String(m.repo_mean_share_pct).padStart(10)}`);
	p('\nTop 15 repos by agent share (>= 50 PRs read):');
	for (const r of s.top15_by_agent_share) p(`  ${r.repo.padEnd(40)} ${String(r.agent_share_pct).padStart(5)}%  last3 ${String(r.last3_share_pct).padStart(5)}%  (${r.agent_est}/${r.non_bot_est} non-bot, top signal ${r.top_signal}, tool ${r.top_tool})`);
	p('\nMerge rate:', JSON.stringify(s.merge_rate));
	p('By ecosystem:', JSON.stringify(s.by_ecosystem));
	p('Signals on flagged PRs:', JSON.stringify(s.signals_on_flagged_prs));
	p('Sole signal:', JSON.stringify(s.sole_signal_counts));
	p('Tools:', JSON.stringify(s.tools_on_agent_prs));
	p('Disclosure sections:', JSON.stringify(s.disclosure_sections), 'generic AI labels:', s.generic_ai_label_prs);
	p('First-time contributors:', JSON.stringify(s.first_time_contributor_share));
	p('API:', JSON.stringify(s.api));
}

export { classify, parseDisclosure };
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main().catch((e) => { console.error(e); process.exit(1); });
