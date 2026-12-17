// Builds data/ai-oss-charts.json: the numbers behind the "AI and open source right now"
// charts on /oss-bot. Reads only local files, so it reruns the same way every time:
//
//   data/survey-github.json    the Agent Developer Survey's GitHub counts
//                              (curl -o data/survey-github.json https://ai.rhyslindmark.com/ai-dev-survey-2027/data/github.json)
//   data/ai-prs.partial.json   per-repo PR reads by scripts/ai-prs.mjs (or data/ai-prs.json once it finishes)
//   data/ai-prs-hits.jsonl.gz  per-PR hit records from the same run (author association, state, weight)
//   public/prs.json            the bot's own PRs
//
// Usage: node scripts/ai-oss-charts.mjs [path to ai-prs json]

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const root = new URL('..', import.meta.url);
const read = (p) => JSON.parse(readFileSync(new URL(p, root), 'utf8'));
const perRepoPath = process.argv[2] ?? (existsSync(new URL('data/ai-prs.json', root)) ? 'data/ai-prs.json' : 'data/ai-prs.partial.json');

const survey = read('data/survey-github.json');
const ai = read(perRepoPath);
const bot = read('public/prs.json');
const hits = gunzipSync(readFileSync(new URL('data/ai-prs-hits.jsonl.gz', root))).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));

const AS_OF = '2026-12-16';
const RECENT_MONTHS = 3; // Sep-Nov 2026: the crowding window, and the later of the two outcome periods
const CROWD_MIN_PRS = 50; // non-bot closed PRs read in the crowding window
const OUTCOME_MIN = 20; // closed PRs read in each group, per repo and period
// Repos that land PRs outside GitHub's merge button (pytorch via ghstack, mathlib4 via bors) show almost
// every PR as closed-unmerged, so their merge rates say nothing. Dropped when unmarked PRs merge under this.
const OUTCOME_MIN_MERGE_PCT = 5;
const LANGS = new Set(['JavaScript', 'TypeScript', 'Python']); // the popular comparison repos' languages
const MAIN = new Set(['claude_code', 'codex', 'copilot', 'devin', 'cursor']); // the five main detectors
const INSIDER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']); // "maintainers": owners, org members, collaborators

const r1 = (x) => Math.round(x * 10) / 10;
const pct = (a, b) => (b ? r1((100 * a) / b) : null);
const median = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	const n = s.length;
	return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null;
};

// ---- (a) Trend: Claude Code's markers vs the other four tools' ----
// The survey's Claude Code count is its footer OR its co-author line OR a claude/ branch. Its Codex query
// already excludes Claude Code's footer and co-author line, so ai_any (each PR counted once) minus Claude
// Code's count is exactly the PRs with a Codex, Copilot, Cursor or Devin marker and no Claude Code marker.
const S = survey;
const last = S.months.length - 1;
const other4 = S.ai_any.map((v, i) => v - S.agent_prs.claude[i]);
const mid2025 = ['2025-06', '2025-07', '2025-08'].map((m) => S.months.indexOf(m));
const trend = {
	source: 'https://ai.rhyslindmark.com/ai-dev-survey-2027/data/github.json',
	collected: S.collected,
	months: S.months,
	all_prs: S.all_prs,
	ai_any: S.ai_any,
	claude_code: S.agent_prs.claude,
	other4,
	claude_code_pct: S.months.map((_, i) => pct(S.agent_prs.claude[i], S.all_prs[i])),
	other4_pct: S.months.map((_, i) => pct(other4[i], S.all_prs[i])),
	any_pct: S.months.map((_, i) => pct(S.ai_any[i], S.all_prs[i])),
	other4_dedup: 'Other four = ai_any minus Claude Code: PRs with a Codex, Copilot, Cursor or Devin marker and no Claude Code marker. A PR marked by Claude Code and another tool counts under Claude Code.',
	last: {
		month: S.months[last],
		ai_any: S.ai_any[last],
		all_prs: S.all_prs[last],
		any_pct: pct(S.ai_any[last], S.all_prs[last]),
		claude_code_pct: pct(S.agent_prs.claude[last], S.all_prs[last]),
		claude_code_share_of_marker_pct: pct(S.agent_prs.claude[last], S.ai_any[last]),
		other4_pct: pct(other4[last], S.all_prs[last]),
		claude_footer_prs: S.traces?.cc_footer?.count ?? null,
		claude_branch_prs: S.traces?.cc_branch?.count ?? null,
		traces_month: S.traces_month,
	},
	other4_mid2025_pct: { months: mid2025.map((i) => S.months[i]), min: Math.min(...mid2025.map((i) => pct(other4[i], S.all_prs[i]))), max: Math.max(...mid2025.map((i) => pct(other4[i], S.all_prs[i]))) },
	other4_since_jun2025_pct: (() => { const xs = S.months.map((m, i) => [m, pct(other4[i], S.all_prs[i])]).filter(([m]) => m >= '2025-06').map(([, v]) => v); return { min: Math.min(...xs), max: Math.max(...xs) }; })(),
	all_prs_growth_sep_nov_pct: Math.round((10000 * (S.all_prs[last] - S.all_prs[S.months.indexOf('2026-09')])) / S.all_prs[S.months.indexOf('2026-09')]) / 100,
	codex_launch: { months: ['2025-05', '2025-06'], codex_prs: ['2025-05', '2025-06'].map((m) => S.agent_prs.codex[S.months.indexOf(m)]) },
	corroborated: {
		month: S.corroborated.month,
		prs: S.corroborated.prs,
		share_pct: pct(S.corroborated.prs, S.all_prs[S.months.indexOf(S.corroborated.month)]),
		precision: S.corroborated.precision,
	},
	copilot: {
		peak_month: S.months[S.agent_prs.copilot.indexOf(Math.max(...S.agent_prs.copilot))],
		peak_prs: Math.max(...S.agent_prs.copilot),
		last_prs: S.agent_prs.copilot[last],
		// [copilot/ branch PRs, Copilot app PRs] in the last month.
		last_branch_prs: S.validation.copilot.branch_vs_app?.[S.months[last]]?.[0] ?? null,
		last_app_prs: S.validation.copilot.branch_vs_app?.[S.months[last]]?.[1] ?? null,
		note: S.validation.copilot.note,
	},
	codex_note: S.validation.codex.note,
};

// ---- Per-repo estimates (same weighting as scripts/ai-prs.mjs) ----
// Sampled months: each ~10-day window's sample is weighted up to its population.
function est(mo) {
	if (!mo.sampled) {
		return { total: mo.total, agent: mo.agent, ext: mo.agent_ext, dep: mo.dep_bot, merged: mo.merged_total, mergedAgent: mo.merged_agent, mergedExt: mo.merged_agent_ext, mergedDep: mo.merged_dep_bot };
	}
	const e = { total: 0, agent: 0, ext: 0, dep: 0, merged: 0, mergedAgent: 0, mergedExt: 0, mergedDep: 0 };
	for (const w of mo.windows) {
		if (!w.n) continue;
		const f = w.population / w.n;
		e.total += w.population; e.agent += w.agent * f; e.ext += w.agent_ext * f; e.dep += w.dep_bot * f;
		e.merged += w.merged_total * f; e.mergedAgent += w.merged_agent * f; e.mergedExt += w.merged_agent_ext * f; e.mergedDep += w.merged_dep_bot * f;
	}
	return e;
}

const months = ai.window.months;
const recent = months.slice(-RECENT_MONTHS);
const early = months.slice(0, -RECENT_MONTHS);
const reposFile = new Map(read('public/repos.json').repos.map((r) => [r.repo, r]));
const group = (r) => (r.source.some((s) => s === 'candidates.json' || s === 'policy-overrides.json') ? 'queue' : 'popular');

// Per-repo 138-repo pooled share and median for the latest month (as in the per-repo script's summary).
const lastMonth = months.at(-1);
const repoSample = (() => {
	let t = 0, a = 0, d = 0;
	const shares = [];
	for (const r of ai.repos) {
		const mo = r.prs_by_month[lastMonth];
		const e = est(mo);
		t += e.total; a += e.agent; d += e.dep;
		if (mo.total - mo.dep_bot >= 10) shares.push(mo.agent / (mo.total - mo.dep_bot));
	}
	return { month: lastMonth, repos: ai.repos.length, pooled_pct: pct(a, t - d), median_repo_pct: r1(100 * median(shares)), repos_with_10plus: shares.length };
})();
trend.repo_sample = repoSample;

// Who opened the marker PRs: from the hit records (weighted), main detectors only.
const byRepo = {};
let insM = 0, insN = 0, outM = 0, outN = 0;
for (const h of hits) {
	if (!h.signals.some((s) => MAIN.has(s))) continue;
	const o = (byRepo[h.repo] ??= { recent: 0, recentIns: 0 });
	const ins = INSIDER.has(h.assoc);
	if (ins) { insN += h.w; if (h.state === 'MERGED') insM += h.w; } else { outN += h.w; if (h.state === 'MERGED') outM += h.w; }
	if (recent.includes(h.m)) { o.recent += h.w; if (ins) o.recentIns += h.w; }
}

const perRepo = ai.repos.map((r) => {
	const g = group(r);
	let cTot = 0, cAgent = 0, cDep = 0, cRead = 0;
	for (const m of recent) {
		const mo = r.prs_by_month[m];
		const e = est(mo);
		cTot += e.total; cAgent += e.agent; cDep += e.dep;
		cRead += mo.total - mo.dep_bot;
	}
	const share = pct(cAgent, cTot - cDep);
	const h = byRepo[r.repo];
	const insiderPct = h?.recent ? pct(h.recentIns, h.recent) : null;
	// Share of closed PRs that carry a marker and were opened by a non-maintainer.
	const outsiderShare = share == null ? null : share === 0 ? 0 : insiderPct == null ? null : r1(share * (1 - insiderPct / 100));
	return {
		repo: r.repo, group: g, language: r.language, stars: r.stars,
		row: g === 'popular' ? 'popular' : LANGS.has(r.language) ? 'queue_same_lang' : 'queue_other_lang',
		policy: g === 'queue' ? reposFile.get(r.repo)?.policy ?? null : null,
		crowd: { non_bot_read: cRead, non_bot_est: Math.round(cTot - cDep), marker_est: Math.round(cAgent), share_pct: share, maintainer_share_of_marker_pct: insiderPct, non_maintainer_marker_share_pct: outsiderShare },
	};
});

// ---- (b) Crowding ----
const crowdRepos = perRepo
	.filter((r) => r.crowd.non_bot_read >= CROWD_MIN_PRS && r.crowd.share_pct != null)
	.map((r) => ({ repo: r.repo, group: r.group, row: r.row, language: r.language, policy: r.policy, ...r.crowd }))
	.sort((a, b) => b.share_pct - a.share_pct);
const stat = (rs) => ({
	repos: rs.length,
	median_pct: r1(median(rs.map((r) => r.share_pct))),
	median_non_maintainer_pct: r1(median(rs.map((r) => r.non_maintainer_marker_share_pct).filter((x) => x != null))),
});
const high = crowdRepos.filter((r) => r.share_pct >= 25);
const highMaint = high.filter((r) => (r.maintainer_share_of_marker_pct ?? 0) >= 80);
const crowding = {
	months: recent,
	min_non_bot_prs_read: CROWD_MIN_PRS,
	queue: stat(crowdRepos.filter((r) => r.group === 'queue')),
	queue_same_lang: stat(crowdRepos.filter((r) => r.row === 'queue_same_lang')),
	queue_other_lang: stat(crowdRepos.filter((r) => r.row === 'queue_other_lang')),
	popular: stat(crowdRepos.filter((r) => r.group === 'popular')),
	at_least_25_pct: {
		repos: high.length,
		maintainers_opened_80plus: highMaint.length,
		maintainers_opened_80plus_range_pct: highMaint.length ? [Math.min(...highMaint.map((r) => r.maintainer_share_of_marker_pct)), Math.max(...highMaint.map((r) => r.maintainer_share_of_marker_pct))] : null,
		maintainers_opened_majority: high.filter((r) => (r.maintainer_share_of_marker_pct ?? 0) > 50).length,
		list: high.map((r) => ({ repo: r.repo, share_pct: r.share_pct, maintainer_share_of_marker_pct: r.maintainer_share_of_marker_pct })),
	},
	maintainers: 'Owners, org members and collaborators (GitHub author association), from the weighted hit records, main detectors only.',
	repos: crowdRepos,
};

// ---- (c) Outcome: merge rate within each repo, by period ----
function outcomeFor(ms) {
	const res = [];
	const dropped = [];
	for (const r of ai.repos) {
		let aT = 0, aM = 0, hT = 0, hM = 0, aR = 0, hR = 0;
		for (const m of ms) {
			const mo = r.prs_by_month[m];
			const e = est(mo);
			aT += e.agent; aM += e.mergedAgent;
			hT += e.total - e.ext - e.dep; hM += e.merged - e.mergedExt - e.mergedDep;
			aR += mo.agent; hR += mo.total - mo.agent_ext - mo.dep_bot;
		}
		if (aR < OUTCOME_MIN || hR < OUTCOME_MIN) continue;
		const um = (100 * hM) / hT, am = (100 * aM) / aT;
		if (um < OUTCOME_MIN_MERGE_PCT) { dropped.push(r.repo); continue; }
		res.push({ repo: r.repo, group: group(r), marker_read: aR, unmarked_read: hR, marker_merge_pct: r1(am), unmarked_merge_pct: r1(um), gap_pts: r1(am - um), gap: am - um });
	}
	res.sort((a, b) => a.gap - b.gap);
	const gaps = res.map((r) => r.gap); // unrounded, so the median isn't moved by rounding
	for (const r of res) delete r.gap;
	return { from: ms[0], to: ms.at(-1), repos_compared: res.length, marker_lower: gaps.filter((g) => g < 0).length, marker_higher: gaps.filter((g) => g > 0).length, median_gap_pts: r1(median(gaps)), dropped, repos: res };
}
const all = outcomeFor(months);
const periods = [outcomeFor(early), outcomeFor(recent)];
// Marker PRs by period (estimated), to say when most were opened.
const markerBy = (ms) => Math.round(ai.repos.reduce((s, r) => s + ms.reduce((t, m) => t + est(r.prs_by_month[m]).agent, 0), 0));
// Still-open share by month: PRs created that month and still open at run time, of all PRs created that month.
const openShare = months.map((m) => {
	let closed = 0, open = 0;
	for (const r of ai.repos) { const mo = r.prs_by_month[m]; closed += mo.population ?? mo.total; open += mo.open_now ?? 0; }
	return { month: m, open_pct: pct(open, open + closed) };
});
const pooled = ai.repos.reduce((s, r) => {
	for (const m of months) { const e = est(r.prs_by_month[m]); s.aT += e.agent; s.aM += e.mergedAgent; s.hT += e.total - e.ext - e.dep; s.hM += e.merged - e.mergedExt - e.mergedDep; }
	return s;
}, { aT: 0, aM: 0, hT: 0, hM: 0 });
const outcome = {
	months,
	min_closed_prs_read_each: OUTCOME_MIN,
	excluded_rule: `unmarked PRs merged under ${OUTCOME_MIN_MERGE_PCT}% on GitHub (merged outside the button)`,
	all: { repos_compared: all.repos_compared, marker_lower: all.marker_lower, median_gap_pts: all.median_gap_pts, dropped: all.dropped },
	periods: periods.map(({ repos, ...p }) => ({ ...p, marker_prs_est: markerBy(months.slice(months.indexOf(p.from), months.indexOf(p.to) + 1)) })),
	marker_prs_est_total: markerBy(months),
	pooled: { marker_merge_pct: pct(pooled.aM, pooled.aT), unmarked_merge_pct: pct(pooled.hM, pooled.hT) },
	by_opener: { maintainer_marker_merge_pct: pct(insM, insN), non_maintainer_marker_merge_pct: pct(outM, outN), maintainer_share_of_marker_pct: pct(insN, insN + outN) },
	open_share_by_month: openShare,
	largest_gap: all.repos.at(-1),
	repos: (() => {
		const m = new Map();
		for (const r of all.repos) m.set(r.repo, { repo: r.repo, group: r.group, gap_all_pts: r.gap_pts, marker_read: r.marker_read, unmarked_read: r.unmarked_read });
		periods.forEach((p, k) => {
			for (const r of p.repos) {
				const x = m.get(r.repo) ?? { repo: r.repo, group: r.group };
				x[k ? 'gap_recent_pts' : 'gap_early_pts'] = r.gap_pts;
				m.set(r.repo, x);
			}
		});
		return [...m.values()].sort((a, b) => a.repo.localeCompare(b.repo));
	})(),
};

// ---- The bot's own PRs (fixes only, as on the page) ----
const fixes = bot.prs.filter((p) => p.kind !== 'contribution');
const botRecord = {
	opened: fixes.length,
	merged: fixes.filter((p) => p.status === 'merged').length,
	closed: fixes.filter((p) => p.status === 'closed').length,
	open: fixes.filter((p) => !['merged', 'closed'].includes(p.status)).length,
	note: 'Stored statuses from public/prs.json; the page uses live status.',
};

const popularLangs = {};
for (const r of ai.repos) if (group(r) === 'popular') popularLangs[r.language] = (popularLangs[r.language] ?? 0) + 1;

const out = {
	as_of: AS_OF,
	built_by: 'scripts/ai-oss-charts.mjs',
	sources: { survey: 'data/survey-github.json', per_repo: perRepoPath, hits: 'data/ai-prs-hits.jsonl.gz', bot: 'public/prs.json' },
	coverage: {
		partial: !!ai.partial,
		repos_done: ai.progress?.repos_done ?? ai.repos.length,
		repos_total: ai.progress?.repos_total ?? ai.repos.length,
		queue_repos: ai.repos.filter((r) => group(r) === 'queue').length,
		popular_repos: ai.repos.filter((r) => group(r) === 'popular').length,
		popular_languages: popularLangs,
		window: ai.window,
		note: 'Repo-months over 300 closed PRs were sampled (100 PRs per ~10-day window) and weighted back up. Shares are of non-bot closed PRs; open PRs are excluded.',
	},
	detectors: ai.method.signals_main,
	trend,
	crowding,
	outcome,
	bot: botRecord,
};

writeFileSync(new URL('data/ai-oss-charts.json', root), JSON.stringify(out, null, '\t') + '\n');
const t = trend.last;
console.log(`(a) ${t.month}: any ${t.any_pct}% (${t.ai_any}/${t.all_prs}); Claude Code ${t.claude_code_pct}% = ${t.claude_code_share_of_marker_pct}% of marked; other four ${t.other4_pct}%; mid-2025 other four ${trend.other4_mid2025_pct.min}-${trend.other4_mid2025_pct.max}%; since Jun 2025 ${trend.other4_since_jun2025_pct.min}-${trend.other4_since_jun2025_pct.max}%; all_prs Sep-Nov +${trend.all_prs_growth_sep_nov_pct}%; corroborated ${trend.corroborated.share_pct}%; 138 repos ${repoSample.pooled_pct}% median ${repoSample.median_repo_pct}%`);
console.log(`(b) queue ${crowding.queue.repos} median ${crowding.queue.median_pct}% (non-maintainer ${crowding.queue.median_non_maintainer_pct}%); same-lang queue ${crowding.queue_same_lang.repos} ${crowding.queue_same_lang.median_pct}%; popular ${crowding.popular.repos} ${crowding.popular.median_pct}% (non-maint ${crowding.popular.median_non_maintainer_pct}%); other-lang queue ${crowding.queue_other_lang.repos} ${crowding.queue_other_lang.median_pct}%; >=25%: ${high.length}, maintainers >=80% in ${highMaint.length} (${crowding.at_least_25_pct.maintainers_opened_80plus_range_pct}), majority in ${crowding.at_least_25_pct.maintainers_opened_majority}`);
console.log(`(c) all ${all.marker_lower}/${all.repos_compared} median ${all.median_gap_pts}; ` + outcome.periods.map((p) => `${p.from}..${p.to}: ${p.marker_lower}/${p.repos_compared} median ${p.median_gap_pts} (marker PRs ~${p.marker_prs_est})`).join('; ') + `; total marker ~${outcome.marker_prs_est_total}; opener merge ${outcome.by_opener.maintainer_marker_merge_pct} vs ${outcome.by_opener.non_maintainer_marker_merge_pct}; open share ${openShare.map((o) => `${o.month.slice(5)}:${o.open_pct}`).join(' ')}; largest gap ${outcome.largest_gap.repo} ${outcome.largest_gap.gap_pts}; dropped ${all.dropped}`);
console.log('bot', botRecord);
