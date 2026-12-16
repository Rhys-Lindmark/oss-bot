#!/usr/bin/env node
// Compares the Jev triage with the deepseek triage on every issue both have
// answered: how often they reach the same board decision, and how often they
// agree on each judgment they share. Writes the disagreements to a JSON file
// for a hand check against the raw issues.
//
// Usage: node scripts/compare-triage.mjs [out.json]

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { YES, NO } from './triage-questions.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => JSON.parse(readFileSync(join(root, f), 'utf8'));
const jev = read('scripts/task-triage-jev.json').tasks;
const deep = read('scripts/task-triage.json').tasks;
const tasks = Object.fromEntries(read('public/tasks.json').tasks.map((t) => [t.id, t]));

// The same blockers the board applies to the deepseek answers.
const deepReady = (v) => v.kind === 'bug' && v.repro !== 'none' && !v.needs && !v.taken && !v.resolved && !v.awaiting && !v.external_file && !v.wrong_repo;
const yn = (p) => (p > YES ? true : p < NO ? false : null);
// [name, Jev answer -> true/false/null, deepseek answer -> true/false]
const FIELDS = [
	['defect', (j) => yn(j.p.defect), (d) => d.kind === 'bug'],
	['steps', (j) => yn(j.p.steps), (d) => d.repro !== 'none'],
	['waiting', (j) => { const v = ['awaiting_info', 'awaiting_decision', 'blocked_by_other'].map((k) => j.p[k]); return Math.max(...v) > YES ? true : v.every((x) => x < NO) ? false : null; }, (d) => d.awaiting],
	['taken', (j) => yn(j.p.taken), (d) => d.taken],
	['fixed', (j) => yn(j.p.fixed), (d) => d.resolved],
	['external_file', (j) => yn(j.p.external_file), (d) => d.external_file],
	['other_repo', (j) => yn(j.p.other_repo), (d) => d.wrong_repo],
	['special_hardware', (j) => yn(j.p.special_hardware), (d) => !!d.needs],
];

const both = Object.keys(jev).filter((id) => deep[id]);
let same = 0, jevLook = 0;
const field = Object.fromEntries(FIELDS.map(([f]) => [f, { agree: 0, disagree: 0, jev_unsettled: 0 }]));
const disagreements = [];
for (const id of both) {
	const j = jev[id], d = deep[id];
	const dr = deepReady(d);
	const jr = j.decision === 'ready';
	if (j.decision === 'look') jevLook++;
	const diffs = [];
	for (const [f, fj, fd] of FIELDS) {
		const a = fj(j), b = fd(d);
		if (a === null) field[f].jev_unsettled++;
		else if (a === b) field[f].agree++;
		else { field[f].disagree++; diffs.push(f); }
	}
	if (jr === dr) same++;
	else disagreements.push({ id, url: tasks[id]?.url, title: tasks[id]?.title, jev: { decision: j.decision, reason: j.reason, kind: j.kind, p: j.p }, deepseek: { ready: dr, ...d }, differing_fields: diffs });
}
const out = process.argv[2] ?? '/dev/stdout';
const summary = {
	issues_compared: both.length,
	same_board_decision: same,
	agreement: both.length ? +(same / both.length).toFixed(3) : null,
	jev_needs_a_look: jevLook,
	jev_ready: both.filter((id) => jev[id].decision === 'ready').length,
	deepseek_ready: both.filter((id) => deepReady(deep[id])).length,
	per_field: field,
};
writeFileSync(out, JSON.stringify({ summary, disagreements }, null, 2) + '\n');
if (out !== '/dev/stdout') console.log(JSON.stringify(summary, null, 2));
