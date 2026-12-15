#!/usr/bin/env node
// Scores the candidate repos in candidates.json with live GitHub data and
// writes public/repos.json and public/tasks.json.
//
//   node scripts/score.mjs            (needs an authenticated `gh` CLI)
//
// No LLM calls: every signal is measured from GitHub, except `oracle_strength`,
// which is a hand judgment kept in candidates.json.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const { repos: candidates } = JSON.parse(readFileSync(join(here, 'candidates.json'), 'utf8'));
const overrides = JSON.parse(readFileSync(join(here, 'policy-overrides.json'), 'utf8')).repos;

const POLICY_FILES = ['CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md', 'CONTRIBUTING.rst', 'AI_POLICY.md', 'AI-POLICY.md', '.github/AI_POLICY.md', 'CODE_OF_CONDUCT.md'];
const AGENT_FILES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md', '.cursorrules'];
const DAY = 86400000;

function gql(query, variables, tries = 3) {
	try { return gqlOnce(query, variables); } catch (e) {
		if (tries <= 1) throw e;
		execFileSync('sleep', ['3']);
		return gql(query, variables, tries - 1);
	}
}

function gqlOnce(query, variables) {
	const args = ['api', 'graphql', '-f', `query=${query}`];
	for (const [k, v] of Object.entries(variables)) args.push('-F', `${k}=${v}`);
	return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 << 20 })).data;
}

const fileFields = (files, prefix) => files.map((f, i) => `${prefix}${i}: object(expression: "HEAD:${f}") { ... on Blob { text } }`).join('\n');

const REPO_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner url description stargazerCount pushedAt isArchived
    licenseInfo { spdxId }
    primaryLanguage { name }
    openIssues: issues(states: OPEN) { totalCount }
    lFirst: labels(first: 20, query: "first") { nodes { name issues(states: OPEN) { totalCount } } }
    lHelp: labels(first: 20, query: "help") { nodes { name issues(states: OPEN) { totalCount } } }
    lEasy: labels(first: 20, query: "easy") { nodes { name issues(states: OPEN) { totalCount } } }
    lStraight: labels(first: 20, query: "straightforward") { nodes { name issues(states: OPEN) { totalCount } } }
    lBug: labels(first: 20, query: "bug") { nodes { name issues(states: OPEN) { totalCount } } }
    workflows: object(expression: "HEAD:.github/workflows") { ... on Tree { entries { name } } }
    ${fileFields(POLICY_FILES, 'p')}
    ${fileFields(AGENT_FILES, 'a')}
    pullRequests(states: MERGED, first: 60, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { createdAt mergedAt authorAssociation }
    }
  }
}`;

const TASK_LABEL = /(good[ -]?first|help[ -]?wanted|\beasy\b|beginner|first[ -]?timer|straightforward)/i;

const ISSUES_QUERY = `query($owner: String!, $name: String!, $labels: [String!]) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, labels: $labels, first: 40, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number title url createdAt updatedAt
        comments { totalCount }
        assignees { totalCount }
        labels(first: 10) { nodes { name } }
        timelineItems(itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT], last: 20) {
          nodes {
            ... on CrossReferencedEvent { source { ... on PullRequest { state } } }
            ... on ConnectedEvent { subject { ... on PullRequest { state } } }
          }
        }
      }
    }
  }
}`;

// Words that, near an AI word in the same sentence, signal each policy.
const AI_WORD = String.raw`(?:\bAI\b|\bLLMs?\b|large language model|generative|machine[- ]generated|AI[- ]generated|Copilot|ChatGPT|Claude|coding (?:agent|assistant)s?)`;
const BAN_WORD = String.raw`(?:not (?:be )?accept|do not (?:submit|use|accept)|don't (?:submit|use|accept)|must not|may not|prohibit|forbid|banned|not allowed|not permitted|will be (?:closed|rejected)|reject)`;
const DISCLOSE_WORD = String.raw`(?:disclose|disclosure|declare|mention (?:that|if|which)|state (?:that|if|whether)|must (?:indicate|note)|let us know)`;

function sentences(text) {
	return text.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).filter(s => s.length < 600);
}

function classifyPolicy(texts, agentFiles) {
	const hits = { ban: [], disclose: [], mention: [] };
	for (const s of texts.flatMap(sentences)) {
		if (!new RegExp(AI_WORD, 'i').test(s)) continue;
		if (new RegExp(BAN_WORD, 'i').test(s)) hits.ban.push(s);
		else if (new RegExp(DISCLOSE_WORD, 'i').test(s)) hits.disclose.push(s);
		else hits.mention.push(s);
	}
	let policy = 'unstated';
	if (hits.mention.length) policy = 'mentioned';
	if (hits.disclose.length) policy = 'disclose';
	if (agentFiles.length) policy = hits.disclose.length ? 'disclose' : 'agent-ready';
	if (hits.ban.length) policy = 'review';
	const excerpt = (hits.ban[0] || hits.disclose[0] || hits.mention[0] || '').slice(0, 280);
	return { policy, excerpt };
}

function median(xs) {
	if (!xs.length) return null;
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.floor(s.length / 2)];
}

const OUTSIDE = new Set(['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE']);
// Only `accepts-ai-prs` repos feed tasks.json. `human-owned` means AI may assist but the code or
// PR text must be the human's own; this queue is for agent-written PRs, so those repos score 0.
const POLICY_POINTS = { 'accepts-ai-prs': 30, unstated: 6, unconfirmed: 6, 'human-owned': 0, banned: 0 };

function score(r) {
	if (['banned', 'human-owned'].includes(r.policy) || r.archived) return 0;
	const recent = r.pushed_days_ago <= 14 ? 10 : r.pushed_days_ago <= 60 ? 5 : 0;
	const oracle = r.oracle_strength * 8; // up to 24
	const outside = Math.min(r.outside_merged_share * 25, 20); // up to 20
	const speed = r.median_merge_days == null ? 0 : r.median_merge_days <= 3 ? 10 : r.median_merge_days <= 14 ? 6 : 2;
	const tasks = Math.min(r.open_tasks, 10) * 1; // up to 10
	const reach = Math.min(Math.log10(Math.max(r.stars, 1)) * 2, 10); // up to 10
	return Math.round(POLICY_POINTS[r.policy] + recent + oracle + outside + speed + tasks + reach);
}

const repos = [];
const tasks = [];
const now = Date.now();

for (const c of candidates) {
	const [owner, name] = c.repo.split('/');
	let d;
	try {
		d = gql(REPO_QUERY, { owner, name }).repository;
	} catch (e) {
		console.error(`skip ${c.repo}: ${e.message.split('\n')[0]}`);
		continue;
	}
	if (!d) { console.error(`skip ${c.repo}: not found`); continue; }

	const policyTexts = POLICY_FILES.map((_, i) => d[`p${i}`]?.text).filter(Boolean);
	const agentFiles = AGENT_FILES.filter((_, i) => d[`a${i}`]?.text);
	// Keyword guess, shown only until someone reads the project's pages and records the policy in policy-overrides.json.
	const guess = classifyPolicy([...policyTexts, ...AGENT_FILES.map((_, i) => d[`a${i}`]?.text).filter(Boolean)], agentFiles);
	let policy = 'unconfirmed';
	let excerpt = guess.excerpt;
	const override = overrides[d.nameWithOwner];
	const policy_source = override?.source ?? null;
	if (override) { policy = override.policy; excerpt = override.note; }

	const merged = d.pullRequests.nodes.filter(p => p.mergedAt && now - Date.parse(p.mergedAt) < 120 * DAY);
	const outsideMerged = merged.filter(p => OUTSIDE.has(p.authorAssociation));
	const mergeDays = outsideMerged.map(p => (Date.parse(p.mergedAt) - Date.parse(p.createdAt)) / DAY);
	const allLabels = [...d.lFirst.nodes, ...d.lHelp.nodes, ...d.lEasy.nodes, ...d.lStraight.nodes, ...d.lBug.nodes].filter((l, i, a) => a.findIndex(m => m.name === l.name) === i);
	// `extra_labels` in candidates.json opts a repo into more labels (e.g. plain `bug` where
	// maintainers welcome agent fixes for any reported bug).
	const extra = new Set(c.extra_labels ?? []);
	// `exclude_labels` drops labels a project reserves for humans (e.g. CPython's `easy`);
	// `queue_tasks: false` keeps a repo listed but out of tasks.json.
	const excluded = new Set((c.exclude_labels ?? []).map(x => x.toLowerCase()));
	const taskLabels = c.queue_tasks === false ? [] : allLabels.filter(l => (TASK_LABEL.test(l.name) || extra.has(l.name)) && !excluded.has(l.name.toLowerCase()) && l.issues.totalCount > 0);

	// Unclaimed tasks: labeled, no assignee, no open PR linked. (A merged PR on a still-open issue is partial progress, so the issue stays.)
	let open = [];
	for (const label of taskLabels.slice(0, 3)) {
		const issues = gql(ISSUES_QUERY, { owner, name, labels: label.name }).repository.issues.nodes;
		for (const i of issues) {
			const prStates = i.timelineItems.nodes.map(n => n.source?.state || n.subject?.state).filter(Boolean);
			if (i.assignees.totalCount || prStates.includes('OPEN')) continue;
			if (i.labels.nodes.some(l => excluded.has(l.name.toLowerCase()))) continue;
			if (open.some(o => o.number === i.number)) continue;
			open.push(i);
		}
	}

	const r = {
		repo: d.nameWithOwner,
		url: d.url,
		description: d.description,
		area: c.area,
		language: d.primaryLanguage?.name ?? null,
		license: d.licenseInfo?.spdxId ?? null,
		stars: d.stargazerCount,
		archived: d.isArchived,
		pushed_days_ago: Math.round((now - Date.parse(d.pushedAt)) / DAY),
		ci_workflows: d.workflows?.entries?.length ?? 0,
		policy,
		policy_guess: override ? null : guess.policy,
		policy_excerpt: excerpt,
		policy_source,
		agent_files: agentFiles,
		oracle: c.oracle,
		oracle_strength: c.oracle_strength,
		merged_prs_120d: merged.length,
		outside_merged_share: merged.length ? +(outsideMerged.length / merged.length).toFixed(2) : 0,
		median_merge_days: mergeDays.length ? +median(mergeDays).toFixed(1) : null,
		task_labels: taskLabels.map(l => l.name),
		open_tasks: open.length,
	};
	r.score = score(r);
	repos.push(r);

	for (const i of open) {
		const ageDays = (now - Date.parse(i.createdAt)) / DAY;
		// Prefer fresh, quiet issues in high-scoring repos: old busy threads are often stuck on design.
		const fit = r.score - Math.min(ageDays / 30, 12) - Math.min(i.comments.totalCount, 10);
		tasks.push({
			id: `${r.repo}#${i.number}`,
			repo: r.repo,
			number: i.number,
			title: i.title,
			url: i.url,
			labels: i.labels.nodes.map(l => l.name),
			comments: i.comments.totalCount,
			created: i.createdAt.slice(0, 10),
			updated: i.updatedAt.slice(0, 10),
			oracle: r.oracle,
			policy: r.policy,
			fit: Math.round(fit),
		});
	}
	console.error(`${r.repo}: score ${r.score}, policy ${r.policy}, ${open.length} open tasks`);
}

repos.sort((a, b) => b.score - a.score);
tasks.sort((a, b) => b.fit - a.fit);
// Spread work across repos: each further task in the same repo ranks 5 points lower,
// so no single maintainer team gets the whole queue.
const seen = {};
for (const t of tasks) { t.fit -= 5 * (seen[t.repo] ?? 0); seen[t.repo] = (seen[t.repo] ?? 0) + 1; }
tasks.sort((a, b) => b.fit - a.fit);
const eligible = tasks.filter(t => t.policy === 'accepts-ai-prs');
const generated = new Date().toISOString();
writeFileSync(join(root, 'public/repos.json'), JSON.stringify({ generated, repos }, null, '\t') + '\n');
writeFileSync(join(root, 'public/tasks.json'), JSON.stringify({ generated, tasks: eligible.slice(0, 150) }, null, '\t') + '\n');
console.error(`wrote ${repos.length} repos, ${Math.min(eligible.length, 150)} tasks`);
