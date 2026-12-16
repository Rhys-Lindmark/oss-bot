#!/usr/bin/env node
// Scores the Jev and deepseek triage against blind hand labels: for the board
// decision (ready or not) and for each judgment both models make. A Jev answer
// in the unsettled band (0.3-0.7) counts as "not ready" for the board decision,
// as the board treats it, and is reported separately for each judgment.
//
// Usage: node scripts/score-triage.mjs labels.json [labels2.json ...]
// Each labels file is an array of {id, defect, steps, waiting, taken, fixed,
// external_file, other_repo, special_hardware, ready, confidence}.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { YES, NO } from './triage-questions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(readFileSync(f, 'utf8'));
const jev = read(join(root, 'scripts/task-triage-jev.json')).tasks;
const deep = read(join(root, 'scripts/task-triage.json')).tasks;
const labels = process.argv.slice(2).flatMap(read);

const yn = (p) => (p > YES ? true : p < NO ? false : null);
const deepReady = (v) => v.kind === 'bug' && v.repro !== 'none' && !v.needs && !v.taken && !v.resolved && !v.awaiting && !v.external_file && !v.wrong_repo;
const FIELDS = {
	defect: [(j) => yn(j.p.defect), (d) => d.kind === 'bug'],
	steps: [(j) => yn(j.p.steps), (d) => d.repro !== 'none'],
	waiting: [(j) => { const v = ['awaiting_info', 'awaiting_decision', 'blocked_by_other'].map((k) => j.p[k]); return Math.max(...v) > YES ? true : v.every((x) => x < NO) ? false : null; }, (d) => d.awaiting],
	taken: [(j) => yn(j.p.taken), (d) => d.taken],
	fixed: [(j) => yn(j.p.fixed), (d) => d.resolved],
	external_file: [(j) => yn(j.p.external_file), (d) => d.external_file],
	other_repo: [(j) => yn(j.p.other_repo), (d) => d.wrong_repo],
	special_hardware: [(j) => yn(j.p.special_hardware), (d) => !!d.needs],
};

function board(rows, pred) {
	let tp = 0, fp = 0, fn = 0, tn = 0;
	for (const l of rows) { const p = pred(l.id); if (p && l.ready) tp++; else if (p) fp++; else if (l.ready) fn++; else tn++; }
	return { accuracy: +((tp + tn) / rows.length).toFixed(3), ready_precision: tp + fp ? +(tp / (tp + fp)).toFixed(3) : null, ready_recall: tp + fn ? +(tp / (tp + fn)).toFixed(3) : null, tp, fp, fn, tn };
}
const rows = labels.filter((l) => jev[l.id] && deep[l.id]);
const out = {
	labeled: labels.length, scored: rows.length, labeled_ready: rows.filter((l) => l.ready).length,
	board: {
		jev: board(rows, (id) => jev[id].decision === 'ready'),
		jev_with_look_as_ready: board(rows, (id) => jev[id].decision !== 'out'),
		deepseek: board(rows, (id) => deepReady(deep[id])),
	},
	fields: {},
};
for (const [f, [fj, fd]] of Object.entries(FIELDS)) {
	const s = { jev_right: 0, jev_wrong: 0, jev_unsettled: 0, deepseek_right: 0, deepseek_wrong: 0 };
	for (const l of rows) {
		const a = fj(jev[l.id]); if (a === null) s.jev_unsettled++; else if (a === l[f]) s.jev_right++; else s.jev_wrong++;
		if (fd(deep[l.id]) === l[f]) s.deepseek_right++; else s.deepseek_wrong++;
	}
	out.fields[f] = s;
}
console.log(JSON.stringify(out, null, 2));
