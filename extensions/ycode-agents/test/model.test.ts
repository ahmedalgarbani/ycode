import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstLine } from '../src/hostClient';
import { engineEnv } from '../src/paths';
import { codePrompt, fixPrompt } from '../src/prompts';
import { linkToOpen, shortcutCommand } from '../src/protocol';
import { latestThread, sortThreads, Thread, threadChanges, threadPath, threadPhase } from '../src/threads';

const thread = (id: string, status: string, more: Partial<Thread> = {}): Thread => ({ threadId: id, title: id, status, model: 'm', providerInstanceId: 'p', updatedAt: '2026-01-01', ...more });

test('threads that need the user come first; settled ones and subagents are left out', () => {
	const sorted = sortThreads([
		thread('old', 'completed'), thread('new', 'completed', { updatedAt: '2026-02-01' }), thread('run', 'running'),
		thread('ask', 'waiting', { waitingForInput: true }), thread('settled', 'completed', { settled: true }), thread('child', 'running', { parentThreadId: 'run' }),
	]);
	assert.deepEqual(sorted.map(item => item.threadId), ['ask', 'run', 'new', 'old']);
});

test('the latest thread is never a subagent', () => {
	assert.equal(latestThread([thread('a', 'completed'), thread('b', 'completed', { updatedAt: '2026-02-01' }), thread('child', 'completed', { updatedAt: '2026-03-01', parentThreadId: 'a' })])?.threadId, 'b');
	assert.equal(latestThread([]), undefined);
});

test('reports each transition once and nothing for threads seen for the first time', () => {
	const threads = [thread('a', 'completed'), thread('b', 'running', { waitingForInput: true }), thread('c', 'failed'), thread('d', 'completed')];
	const before = new Map([['a', 'running'], ['b', 'running'], ['c', 'running']] as const);
	assert.deepEqual(threadChanges(before, threads).map(change => [change.thread.threadId, change.phase]), [['a', 'done'], ['b', 'attention'], ['c', 'failed']]);
	assert.deepEqual(threadChanges(new Map(threads.map(item => [item.threadId, threadPhase(item)])), threads), []);
});

test('thread ids are escaped in paths', () => {
	assert.equal(threadPath('env', 'mcp:1/2'), '/env/mcp%3A1%2F2');
});

test('code containing fences stays inside the prompt fence', () => {
	const prompt = codePrompt(' explain ', { file: 'a.md', startLine: 2, endLine: 4, languageId: 'markdown', text: '```js\n```', unsaved: true });
	assert.match(prompt, /^explain\n\nContext: `a\.md:2-4`/);
	assert.match(prompt, /unsaved changes/);
	assert.match(prompt, /````markdown\n```js\n```\n````$/);
});

test('fix prompts list every problem', () => {
	const prompt = fixPrompt({ file: 'a.ts', startLine: 1, endLine: 1, languageId: 'typescript', text: 'x', unsaved: false }, [{ line: 1, message: 'bad', severity: 'error', source: 'ts' }]);
	assert.match(prompt, /- line 1: error \(ts\): bad/);
});

test('the frame can only open web and mail links', () => {
	assert.equal(linkToOpen({ type: 'ycode.open', url: 'https://example.com' }), 'https://example.com/');
	for (const bad of [null, 'x', { type: 'ycode.open', url: 'file:///etc/passwd' }, { type: 'ycode.open', url: 'command:x' }, { type: 'ycode.open', url: 'nope' }, { type: 'ycode.open' }, { type: 'other', url: 'https://example.com' }]) {
		assert.equal(linkToOpen(bad), undefined);
	}
});

test('the frame can only run the listed shortcuts', () => {
	assert.equal(shortcutCommand({ type: 'ycode.shortcut', shortcut: 'cs:KeyP' }), 'workbench.action.showCommands');
	for (const shortcut of ['c:KeyK', 'constructor', 5, undefined]) {
		assert.equal(shortcutCommand({ type: 'ycode.shortcut', shortcut }), undefined);
	}
});

test('agents do not inherit the IDE process environment', () => {
	const env = engineEnv({ Path: '/bin', ELECTRON_RUN_AS_NODE: '1', VSCODE_IPC_HOOK: 'x', NODE_OPTIONS: '--x', T3CODE_PORT: '1', HOME: '/h' }, { dataDir: '/d', telemetry: false }, '/shim');
	assert.deepEqual(Object.keys(env).sort(), ['HOME', 'Path', 'T3CODE_HOME', 'T3CODE_TELEMETRY_TIER']);
	assert.equal(env['Path'], `/shim${process.platform === 'win32' ? ';' : ':'}/bin`);
	assert.equal(env['T3CODE_TELEMETRY_TIER'], 'off');
});

test('engine failures lose their log prefix', () => {
	assert.equal(firstLine('[18:30:26.990] ERROR (#1): ProjectAlreadyExistsError: An active project already exists.\n    at x'), 'An active project already exists.');
	assert.equal(firstLine('No match.\n'), 'No match.');
});
