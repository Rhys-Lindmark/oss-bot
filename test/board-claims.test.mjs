import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('the first open claim wins regardless of GitHub search order', () => {
	const root = mkdtempSync(join(tmpdir(), 'oss-board-claims-'));
	try {
		for (const dir of ['scripts', 'public', 'bin']) mkdirSync(join(root, dir));
		copyFileSync(new URL('../scripts/board.mjs', import.meta.url), join(root, 'scripts/board.mjs'));
		const write = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
		const now = Date.now();
		const issue = (number, task, by, age) => ({
			number,
			title: 'claim: example/repo#' + task,
			createdAt: new Date(now - age).toISOString(),
			author: { login: by },
			url: 'https://github.com/Rhys-Lindmark/oss-bot/issues/' + number,
		});
		const tasks = [1, 2, 3].map((number) => ({
			id: 'example/repo#' + number, repo: 'example/repo', number,
			title: 'Fix a bug', url: 'https://github.com/example/repo/issues/' + number,
		}));
		write('public/tasks.json', { generated: new Date(now).toISOString(), tasks });
		write('public/repos.json', { repos: [] });
		write('public/prs.json', { prs: [] });
		write('scripts/policy-overrides.json', { repos: {} });
		write('scripts/dead-tasks.json', { tasks: {} });
		writeFileSync(join(root, 'README.md'), '<!-- board:start -->\n<!-- board:end -->\n');
		// Stub only the read-only list operation; the test never contacts GitHub.
		writeFileSync(join(root, 'bin/gh'), '#!/usr/bin/env node\nif (process.argv[2] !== "issue" || process.argv[3] !== "list") process.exit(1);\nconsole.log(process.env.CLAIM_FIXTURE);\n', { mode: 0o755 });
		const claims = [
			issue(13, 1, 'later', 1_000),
			issue(12, 2, 'tie-later', 2_000),
			issue(10, 1, 'first', 3_000),
			issue(11, 2, 'tie-first', 2_000),
			issue(14, 3, 'only', 1_000),
			issue(9, 3, 'expired', 8 * 864e5),
		];
		execFileSync(process.execPath, [join(root, 'scripts/board.mjs')], {
			env: { ...process.env, PATH: join(root, 'bin') + ':' + process.env.PATH, CLAIM_FIXTURE: JSON.stringify(claims) },
		});
		const board = JSON.parse(readFileSync(join(root, 'public/board.json'), 'utf8'));
		assert.deepEqual(board.start_here.map(t => [t.id, t.claim.by]), [
			['example/repo#1', 'first'],
			['example/repo#2', 'tie-first'],
			['example/repo#3', 'only'],
		]);
		assert.equal(board.claimed, 3);
		assert.match(readFileSync(join(root, 'README.md'), 'utf8'), /claimed by @first/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
