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

// Every contributing page we can reach in the repo, not just the AI policy: projects often say it
// more strictly in the PR guide or template (Bevy did). Website pages are read by hand into
// policy-overrides.json.
const POLICY_FILES = ['CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md', 'CONTRIBUTING.rst', 'docs/CONTRIBUTING.rst', 'CONTRIBUTING.adoc', 'docs/contributing/README.md', 'AI_POLICY.md', 'AI-POLICY.md', '.github/AI_POLICY.md', '.github/pull_request_template.md', '.github/PULL_REQUEST_TEMPLATE.md', 'CODE_OF_CONDUCT.md'];
const AGENT_FILES = ['AGENTS.md', '.github/AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md', '.cursorrules'];
const dead = JSON.parse(readFileSync(join(here, 'dead-tasks.json'), 'utf8')).tasks;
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

const BUG_LABEL = /^(bug|type: ?bug|kind\/bug|type\/bug|t-bug|c-bug|issue: ?bug|confirmed bug|bug: ?confirmed|:bug: bug)$/i;
const TASK_LABEL = /(good[ -]?first|help[ -]?wanted|\beasy\b|beginner|first[ -]?timer|straightforward)/i;

const ISSUES_QUERY = `query($owner: String!, $name: String!, $labels: [String!]) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, labels: $labels, first: 25, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number title url createdAt updatedAt bodyText
        author { login }
        comments { totalCount }
        assignees { totalCount }
        labels(first: 10) { nodes { name } }
        timelineItems(itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT], last: 30) {
          nodes {
            ... on CrossReferencedEvent { source { ... on PullRequest { number state title labels(first: 5) { nodes { name } } } } }
            ... on ConnectedEvent { subject { ... on PullRequest { number state title labels(first: 5) { nodes { name } } } } }
          }
        }
        closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
          nodes { number state title labels(first: 5) { nodes { name } } }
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

// A linked PR whose title or labels show maintainers treated it as unwanted AI output.
const AI_FLAG = /unattended|\bslop\b|ai[- ]?generated|\bspam\b|\bllm\b|low[- ]effort/i;

function linkedPRs(issue) {
	const prs = new Map();
	for (const n of issue.timelineItems.nodes) {
		const pr = n.source ?? n.subject;
		if (pr?.number) prs.set(pr.number, pr);
	}
	for (const pr of issue.closedByPullRequestsReferences.nodes) prs.set(pr.number, pr);
	return [...prs.values()].map(pr => ({
		number: pr.number,
		state: pr.state,
		aiFlag: AI_FLAG.test(pr.title ?? '') || pr.labels.nodes.some(l => AI_FLAG.test(l.name)),
	}));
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
	// Reach is capped low (10k stars earns the most) so quieter repos aren't buried under famous
	// ones, whose easy issues are swarmed by other agents. Crowding is measured, then subtracted.
	const reach = Math.min(Math.log10(Math.max(r.stars, 1)) * 1.5, 6); // up to 6
	const crowd = Math.round(r.crowding.share_2plus_prs * 30) + r.crowding.ai_flagged_prs * 5;
	// A human-only step (CLA signature, "verified with human use", no autonomous agents, human
	// replies) means an agent can't carry a fix to an open PR alone, so those repos rank lower.
	const humanStep = r.human_step ? 20 : 0;
	if (r.saturated) return Math.max(0, Math.round(POLICY_POINTS[r.policy] + oracle - crowd - humanStep));
	return Math.max(0, Math.round(POLICY_POINTS[r.policy] + recent + oracle + outside + speed + tasks + reach - crowd - humanStep));
}

const repos = [];
const tasks = [];

const NOT_READY = /needs?.?(triage|info|more|repro|feedback|design|decision|discussion|investigation)|waiting|awaiting|multiple.?issues|umbrella|tracking|epic|\bmeta\b|question|discussion|blocked|on.?hold|in.?progress|duplicate|wontfix|invalid/i;

// Platforms a task needs, from its labels and title (and an explicit "only on X" in the body).
// An empty list means it should reproduce anywhere.
const PLATFORMS = { windows: /\bwin(dows|32|64)?\b/i, macos: /\bmac ?os\b|\bos ?x\b|\bmacbook\b/i, linux: /\blinux\b|\bubuntu\b|\bfedora\b|\bdebian\b|\bx11\b/i, wayland: /\bwayland\b/i, freebsd: /\bfreebsd\b|\bbsd\b/i, ios: /\bios\b|\biphone\b|\bipad\b/i, android: /\bandroid\b/i };
function platformsOf(i) {
	const head = [i.title, ...i.labels.nodes.map(l => l.name)].join(' ');
	const only = ((i.bodyText || '').match(/\b(?:only|just) (?:on|in|with) ([\w ]{2,20})|([\w]+)[- ]only\b/gi) || []).join(' ');
	return Object.entries(PLATFORMS).filter(([, re]) => re.test(head) || re.test(only)).map(([k]) => k);
}
const isThinBotReport = (i) => /bot\b|\[bot\]$/i.test(i.author?.login ?? '') && (i.bodyText || '').length < 600;

// Rough coding hours for one issue, from its labels, how long the report is,
// how many files it names and how much discussion it has drawn. A heuristic,
// not a measurement: shown as "estimated" everywhere. No LLM calls.
function estimateHours(i) {
	const labels = i.labels.nodes.map(l => l.name.toLowerCase());
	const body = i.bodyText || '';
	let h = 2;
	if (labels.some(l => /good.?first|easy|beginner|starter|trivial/.test(l))) h = 1.5;
	if (labels.some(l => /doc/.test(l)) && !labels.some(l => /bug/.test(l))) h = 1;
	if (labels.some(l => /help.?wanted/.test(l))) h += 1;
	if (labels.some(l => /feature|enhancement|proposal/.test(l)) || /feature request|add support|support (?:for|to)|implement|hot reload/i.test(i.title)) h += 2;
	if (body.length > 2500) h += 2; else if (body.length > 900) h += 1;
	const files = new Set(body.match(/[\w.-]+\/[\w./-]+\.\w{1,5}\b/g) || []);
	if (files.size > 3) h += 1;
	if (i.comments.totalCount > 5) h += 1;
	if (platformsOf(i).length) h += 1; // needs a specific machine to reproduce
	if (labels.some(l => /\bci\b|build|packag|infra/.test(l))) h += 1;
	return Math.min(8, Math.max(1, Math.round(h * 2) / 2));
}

// One line on why a task suits an agent: the label maintainers chose, the machine check, and how outside PRs fare.
function whyAgentFriendly(i, r) {
	const label = i.labels.nodes.map(l => l.name).find(l => /good.?first|easy|help.?wanted|beginner|bug/i.test(l));
	const parts = [];
	if (label) parts.push(`maintainers labeled it "${label}"`);
	if (i.comments.totalCount === 0) parts.push('no discussion yet');
	parts.push(`repo's machine check: ${r.oracle}`);
	parts.push(`${Math.round(r.outside_merged_share * 100)}% of outside PRs merge${r.median_merge_days != null ? `, median ${r.median_merge_days} days` : ''}`);
	const s = parts.join('; ');
	return s.charAt(0).toUpperCase() + s.slice(1);
}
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
	// Only repos where an agent can finish a PR on its own (accepts AI PRs, no step only a human
	// can do) get tasks. There, plain bug labels count too: the triage pass (triage.mjs) then keeps
	// only real bugs with steps to try.
	const autonomousOk = policy === 'accepts-ai-prs' && !override?.human_step;
	const usable = (l) => !excluded.has(l.name.toLowerCase()) && l.issues.totalCount > 0;
	// (Other repos still get their labeled issues read, for the crowding numbers, but queue no tasks.)
	const taskLabels = c.queue_tasks === false ? [] : [
		...allLabels.filter(l => (TASK_LABEL.test(l.name) || extra.has(l.name)) && usable(l)).slice(0, 3),
		...(autonomousOk ? allLabels.filter(l => BUG_LABEL.test(l.name) && !TASK_LABEL.test(l.name) && !extra.has(l.name) && usable(l)).slice(0, 1) : []),
	];

	// Crowding: across every labeled issue we look at, how many already drew 2+ PRs, and how many
	// linked PRs maintainers flagged as unwanted AI output. A repo whose easy issues mostly have
	// 2+ PRs, or that flags AI PRs, is saturated: no tasks from it.
	// Unclaimed tasks: labeled, no assignee, no open PR, fewer than 2 closed PRs, no flagged PR,
	// not in dead-tasks.json. (A merged PR on a still-open issue is partial progress, so it stays.)
	let open = [];
	const checked = new Map();
	for (const label of taskLabels) {
		let issues;
		try {
			issues = gql(ISSUES_QUERY, { owner, name, labels: label.name }).repository.issues.nodes;
		} catch (e) {
			console.error(`  ${c.repo} label ${label.name}: ${e.message.split('\n')[0]}`);
			continue;
		}
		for (const i of issues) {
			if (checked.has(i.number)) continue;
			const prs = linkedPRs(i);
			checked.set(i.number, prs);
			if (i.assignees.totalCount || prs.some(p => p.state === 'OPEN')) continue;
			if (prs.filter(p => p.state === 'CLOSED').length >= 2 || prs.some(p => p.aiFlag)) continue;
			if (i.labels.nodes.some(l => excluded.has(l.name.toLowerCase()))) continue;
			// Not ready for anyone to code: waiting on triage, the reporter or a decision, or an umbrella issue.
			if (i.labels.nodes.some(l => NOT_READY.test(l.name)) || /needs?.?(triage|info|repro|decision)/i.test(i.title)) continue;
			i.partlyFixedBy = prs.filter(p => p.state === 'MERGED').map(p => p.number);
			if (dead[`${d.nameWithOwner}#${i.number}`]) continue;
			if (autonomousOk) open.push(i);
		}
	}
	// Merged PRs on a still-open issue are partial progress, not competition, so crowding counts
	// only open and closed-unmerged PRs.
	const counts = [...checked.values()].map(prs => prs.filter(p => p.state !== 'MERGED'));
	const crowding = {
		issues_checked: counts.length,
		with_2plus_prs: counts.filter(prs => prs.length >= 2).length,
		share_2plus_prs: counts.length ? +(counts.filter(prs => prs.length >= 2).length / counts.length).toFixed(2) : 0,
		ai_flagged_prs: counts.flat().filter(p => p.aiFlag).length,
	};
	const saturated = Boolean(c.skip_reason) || (crowding.issues_checked >= 5 && crowding.share_2plus_prs >= 0.5) || crowding.ai_flagged_prs >= 2;
	if (saturated) open = [];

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
		human_step: override?.human_step ?? null,
		agent_files: agentFiles,
		oracle: c.oracle,
		oracle_strength: c.oracle_strength,
		merged_prs_120d: merged.length,
		outside_merged_share: merged.length ? +(outsideMerged.length / merged.length).toFixed(2) : 0,
		median_merge_days: mergeDays.length ? +median(mergeDays).toFixed(1) : null,
		task_labels: taskLabels.map(l => l.name),
		open_tasks: open.length,
		crowding,
		saturated,
		saturated_reason: c.skip_reason ?? (saturated ? `${crowding.with_2plus_prs} of ${crowding.issues_checked} labeled issues already have 2+ PRs; ${crowding.ai_flagged_prs} linked PRs flagged as AI output` : null),
	};
	r.score = score(r);
	repos.push(r);

	for (const i of open) {
		const ageDays = (now - Date.parse(i.createdAt)) / DAY;
		// Prefer fresh, quiet issues in high-scoring repos: old busy threads are often stuck on design.
		// Thin bot-filed reports (one line, no file, a reporter not on GitHub) are hard to reproduce.
		const fit = r.score - Math.min(ageDays / 30, 12) - Math.min(i.comments.totalCount, 10) - (isThinBotReport(i) ? 15 : 0) - (i.partlyFixedBy.length ? 10 : 0);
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
			policy_source: r.policy_source ?? null,
			human_step: r.human_step,
			upstream_claim: override?.upstream_claim ?? null,
			platform: platformsOf(i),
			partly_fixed_by: i.partlyFixedBy,
			thin_bot_report: isThinBotReport(i),
			est_hours: estimateHours(i),
			why: whyAgentFriendly(i, r),
			fit: Math.round(fit),
		});
	}
	console.error(`${r.repo}: score ${r.score}, policy ${r.policy}, ${open.length} open tasks, crowding ${crowding.with_2plus_prs}/${crowding.issues_checked} flagged ${crowding.ai_flagged_prs}${saturated ? ' SATURATED' : ''}`);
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
