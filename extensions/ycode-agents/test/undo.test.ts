import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Undo } from '../src/chat/undo';

let dir: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const read = (file: string) => fs.readFileSync(path.join(dir, file), 'utf8');
const save = () => { git('add', '-A'); git('commit', '--quiet', '--allow-empty', '-m', 'state'); return git('rev-parse', 'HEAD'); };
const lines = (...changed: string[]) => Array.from({ length: 20 }, (_, i) => changed.find(line => line.startsWith(`${i} `)) ?? `${i} line`).join('\n') + '\n';

beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ycode undo ')));
	git('init', '--quiet');
	for (const [key, value] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
		git('config', key, value);
	}
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

async function agentChanged() {
	write('src/a.txt', lines());
	write('gone.txt', 'gone');
	const before = save();
	write('src/a.txt', lines('2 agent'));
	write('new é.txt', 'new');
	fs.rmSync(path.join(dir, 'gone.txt'));
	const after = save();
	// Uncommitted, as they are after a real run.
	git('reset', '--quiet', '--mixed', before);
	return Undo.create('git', path.join(dir, 'src'), before, after);
}

test('takes back edits, new files and deletions, and keeps later edits elsewhere', async () => {
	const undo = await agentChanged();
	write('src/a.txt', lines('2 agent', '17 mine'));
	write('other.txt', 'mine');
	assert.equal(await undo.reverse(), true);
	assert.equal(read('src/a.txt'), lines('17 mine'));
	assert.equal(read('gone.txt'), 'gone');
	assert.equal(fs.existsSync(path.join(dir, 'new é.txt')), false);
	assert.equal(read('other.txt'), 'mine');
});

test('changes nothing when later edits overlap, unless asked to restore', async () => {
	const undo = await agentChanged();
	write('src/a.txt', lines('2 mine'));
	assert.equal(await undo.reverse(), false);
	assert.equal(read('src/a.txt'), lines('2 mine'));
	assert.equal(read('new é.txt'), 'new');
	await undo.restore();
	assert.equal(read('src/a.txt'), lines());
	assert.equal(read('gone.txt'), 'gone');
	assert.equal(fs.existsSync(path.join(dir, 'new é.txt')), false);
	assert.equal(git('status', '--short'), '');
});
