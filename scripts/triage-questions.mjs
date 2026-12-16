// Every question Jev answers about a queued issue, and the rule that turns the
// answers into a board decision. Wording, criteria and thresholds live here and
// nowhere else, so they can be read and edited in one place.
//
// Jev makes judgments; code decides. One request per issue: all questions share
// the issue as state and are answered in parallel. Bump QUESTIONS_VERSION when
// any wording changes, so cached answers aren't reused.

// jev-1.14.0: TypeSafe's current Jev (docs.typesafe.ai/go/models, checked
// 2026-12-16). $0.042 per million input tokens; output is free.
export const MODEL = 'jev-1.14.0';
export const ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const PRICE_PER_MTOK = 0.042;
export const QUESTIONS_VERSION = 'tq-1';

// A Noul above YES reads as yes, below NO as no; between is unsettled.
export const YES = 0.7;
export const NO = 0.3;

// The issue body and comments can be long; Jev reads 32k tokens per question.
export const MAX_BODY = 12000;
export const MAX_COMMENT = 2000;
export const MAX_COMMENTS = 12;

// [id, question, true criterion, false criterion]
export const NOULS = [
	['defect', 'Does `issue` describe a defect in existing behavior?',
		'Something that already exists works wrongly: a crash, an error, wrong output, a regression, or behavior that contradicts the docs.',
		'It asks for something new or different: a new feature, a new option, support for another platform, a design change, or a question about how to use it.'],
	['steps', 'Does `issue` give steps a developer could follow to reproduce it?',
		'It gives exact steps, a command, a code snippet, an input or an attached file, enough to try it without asking anything.',
		'It only describes what happened in general terms, so a developer would have to ask how to trigger it.'],
	['awaiting_info', 'Is someone in `issue.comments` waiting for the reporter or a maintainer to give more information?',
		'The latest relevant comment asks for details, logs, a version, a sample file or a test, and nobody has answered it yet.',
		'Nobody has asked for anything, or every request was answered.'],
	['awaiting_decision', 'Is the issue waiting for a maintainer to decide what the fix or design should be?',
		'The reporter or a commenter asks maintainers to choose an approach or API first, or a maintainer says it needs discussion before anyone works on it.',
		'What should happen is clear and nobody is waiting on a decision.'],
	['blocked_by_other', 'Does `issue` say work should wait for another pull request or issue to land first?',
		'A comment or the body says to wait for, or build on, a specific other PR or issue before fixing this.',
		'Nothing says the fix depends on other pending work.'],
	['taken', 'Has someone said in `issue.comments` that they are working on it?',
		'A person wrote that they are working on it, will take it, or want to pick it up, and nothing later says they stopped.',
		'Nobody has said they are working on it, or the person who did later said they stopped or went silent after a maintainer handed it on.'],
	['fixed', 'Does a comment in `issue.comments` say the problem is already fixed?',
		'A comment says it is fixed, no longer happens on a newer version, or duplicates another issue that was resolved.',
		'No comment says it is fixed or a duplicate.'],
	['external_file', 'Is the file needed to reproduce it available only behind an external link?',
		'Reproducing needs a specific file that is only on Google Drive, Dropbox, a personal site or a similar outside host.',
		'No special file is needed, or the file is attached to the issue, or it is fully described in the text.'],
	['other_repo', 'Does the fix belong in a different repository than `issue.repo`?',
		'The code to change clearly lives elsewhere: a shared library, a translation repository, another app, or an upstream dependency.',
		'The fix would be made in `issue.repo` itself.'],
	['special_hardware', 'Does reproducing it need specific hardware or an operating system other than Linux or macOS?',
		'It only happens on Windows, a Wayland desktop, FreeBSD, a phone, a GPU with CUDA, a camera, a printer, a touchpad gesture or other specific hardware.',
		'It should happen on an ordinary Linux or macOS machine.'],
];

// Paired with `defect`: a Choice always picks one option, so code reads it only for display.
export const KIND = ['kind', 'What kind of issue is `issue`?', {
	bug: 'A report that existing behavior is broken or wrong.',
	feature: 'A request for new behavior, an option, an improvement or support for something not supported yet.',
	question: 'A question about how to use it, or a support request.',
	umbrella: 'A tracking issue or list that collects many separate items or tasks.',
}];

// Ranks ready tasks; levels are situations, lowest first.
export const REPRO = ['repro', 'How easy would it be for a developer to reproduce the problem in `issue`?', [
	'Nothing to go on: no steps, no version, no input, just a statement that something is wrong.',
	'A rough description of when it happens, but a developer would have to guess the steps.',
	'Steps or an input are given, but some detail such as the version, settings or file is missing.',
	'Exact steps, a command or code snippet and the expected and actual results, ready to run.',
]];

export const BLOCKERS = ['awaiting_info', 'awaiting_decision', 'blocked_by_other', 'taken', 'fixed', 'external_file', 'other_repo', 'special_hardware'];
export const BLOCKER_REASON = {
	awaiting_info: 'waiting on more information',
	awaiting_decision: 'waiting on a maintainer decision',
	blocked_by_other: 'waiting on another PR or issue',
	taken: 'someone is on it',
	fixed: 'already fixed or duplicate',
	external_file: 'repro file behind an outside link',
	other_repo: 'belongs in another repo',
	special_hardware: 'needs a special machine',
};

export function request(state) {
	const questions = {};
	for (const [id, q, yes, no] of NOULS) questions[id] = { type: 'noul', instructions: q, criteria: { true: yes, false: no } };
	questions[KIND[0]] = { type: 'choice', instructions: KIND[1], criteria: KIND[2] };
	questions[REPRO[0]] = { type: 'score', instructions: REPRO[1], criteria: REPRO[2] };
	return { model: MODEL, state, questions };
}

// The truth table. ready: a defect with steps and no blocker. look: nothing
// rules it out, but at least one answer is unsettled. out: something rules it
// out, with the first reason. A missing answer throws: an error, never a "no".
export function decide(data) {
	const a = data?.answers;
	if (!a) throw new Error('no answers');
	const p = {};
	for (const [id] of NOULS) {
		const v = a[id]?.noul;
		if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`missing answer: ${id}`);
		p[id] = v;
	}
	const kindProbs = a.kind?.probabilities ?? {};
	const kind = Object.entries(kindProbs).sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
	const levels = REPRO[2].map((_, i) => a.repro?.probabilities?.[String(i)] ?? 0);
	const repro = +levels.reduce((s, v, i) => s + v * i, 0).toFixed(2);

	let decision, reason = null;
	if (p.defect < NO) { decision = 'out'; reason = `not a defect (reads as ${kind ?? "unknown"})`; }
	else if (p.steps < NO) { decision = 'out'; reason = 'no steps to reproduce'; }
	else {
		const hard = BLOCKERS.find((b) => p[b] > YES);
		if (hard) { decision = 'out'; reason = BLOCKER_REASON[hard]; }
		else if (p.defect > YES && p.steps > YES && BLOCKERS.every((b) => p[b] < NO)) decision = 'ready';
		else {
			decision = 'look';
			const unsure = ['defect', 'steps', ...BLOCKERS].filter((id) => (id === 'defect' || id === 'steps' ? p[id] <= YES : p[id] >= NO));
			reason = `unsettled: ${unsure.join(', ')}`;
		}
	}
	return { decision, reason, kind, repro, p: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, +v.toFixed(3)])) };
}
