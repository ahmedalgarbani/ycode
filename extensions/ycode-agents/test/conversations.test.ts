import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { listConversations, readConversation } from '../src/conversations/library';
import { continuationPrompt, fileName, toJson, toMarkdown } from '../src/conversations/render';
import { Conversation, ListResult, Roots } from '../src/conversations/types';

/** Builds one conversation per tool, in the layout each tool uses, and reads them all back. */
describe('conversation library', () => {
	let roots: Roots;
	let found: ListResult;

	const lines = (...values: object[]) => `${values.map(value => JSON.stringify(value)).join('\n')}\n`;
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};
	const read = (source: string) => {
		const summary = found.conversations.find(item => item.source === source);
		assert.ok(summary, `${source} was not found; notes: ${found.notes.join(' ')}`);
		return readConversation(roots, summary);
	};
	const talk = (conversation: Conversation) => conversation.messages.map(({ role, text }) => [role, text]);

	before(() => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ycode-conversations-'));
		roots = { home, appData: path.join(home, 'appdata'), ycodeData: path.join(home, 'ycode') };
		delete process.env['CODEX_HOME'];

		const brain = path.join(home, '.gemini', 'antigravity', 'brain', 'ag-1');
		write(path.join(brain, '.system_generated', 'logs', 'transcript.jsonl'), lines(
			{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST sender="x">\nBuild a login page\n</USER_REQUEST>\n<ADDITIONAL_METADATA>noise</ADDITIONAL_METADATA>', created_at: '2026-01-01T00:00:00Z' },
			{ step_index: 1, type: 'PLANNER_RESPONSE', content: 'On it.', thinking: 'private', tool_calls: [{ name: 'view_file', args: { path: 'a.ts' } }], created_at: '2026-01-01T00:00:01Z' },
			{ step_index: 2, type: 'VIEW_FILE', content: 'file text' },
		) + '{"half a li');
		write(path.join(brain, 'walkthrough.md'), '# Walkthrough\n\nDone.');
		write(path.join(home, '.gemini', 'antigravity', 'conversations', 'ag-1.pb'), 'x');
		write(path.join(home, '.gemini', 'antigravity', 'conversations', 'ag-2.pb'), 'x');

		const storage = path.join(roots.appData, 'Code', 'User', 'workspaceStorage', 'abc');
		write(path.join(storage, 'workspace.json'), JSON.stringify({ folder: pathToFileURL(path.join(home, 'project')).href }));
		write(path.join(storage, 'chatSessions', 's1.jsonl'), lines(
			{ kind: 0, v: { version: 3, sessionId: 's1', requests: [] } },
			{ kind: 2, k: ['requests'], v: [{ requestId: 'r', message: { text: 'Why does this fail?' }, response: [] }, { requestId: 'gone' }] },
			{ kind: 2, k: ['requests', 0, 'response'], v: [{ value: 'Look at ' }, { kind: 'inlineReference', name: 'app.ts', inlineReference: {} }, { value: '.' }, { kind: 'thinking', value: 'private' }, { kind: 'toolInvocationSerialized', pastTenseMessage: { value: 'Read app.ts' } }] },
			{ kind: 2, k: ['requests'], i: 1 },
			{ kind: 1, k: ['customTitle'], v: 'Failing app' },
		));
		write(path.join(roots.appData, 'VSCodium', 'User', 'globalStorage', 'emptyWindowChatSessions', 's2.json'), JSON.stringify({ version: 3, requests: [{ message: 'old format', response: [{ value: 'answer' }] }] }));

		const cursorFile = path.join(roots.appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
		fs.mkdirSync(path.dirname(cursorFile), { recursive: true });
		const cursor = new DatabaseSync(cursorFile);
		cursor.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
		const put = cursor.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)');
		put.run('composerData:c1', JSON.stringify({ name: 'Refactor', lastUpdatedAt: 1767225600000, fullConversationHeadersOnly: [{ bubbleId: 'b2', type: 1 }, { bubbleId: 'b1', type: 2 }] }));
		put.run('composerData:empty', JSON.stringify({ fullConversationHeadersOnly: [] }));
		put.run('bubbleId:c1:b1', JSON.stringify({ type: 2, text: 'Refactored.' }));
		put.run('bubbleId:c1:b2', JSON.stringify({ type: 1, text: 'Refactor this' }));
		put.run('bubbleId:c1:draft', JSON.stringify({ type: 1, text: 'never sent' }));
		cursor.close();

		for (const dir of [path.join(home, '.t3'), roots.ycodeData]) {
			fs.mkdirSync(path.join(dir, 'userdata'), { recursive: true });
			const t3 = new DatabaseSync(path.join(dir, 'userdata', 'statev2.sqlite'));
			t3.exec(`
				CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT);
				CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, updated_at TEXT, deleted_at TEXT);
				CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT);
				INSERT INTO projection_projects VALUES ('p', '/work');
				INSERT INTO orchestration_v2_projection_threads VALUES ('t', 'p', 'A thread', '2026-01-02T00:00:00.000Z', NULL), ('deleted', 'p', 'Deleted', '2026-01-02T00:00:00.000Z', '2026-01-03'), ('empty', 'p', 'New thread', '2026-01-02T00:00:00.000Z', NULL);
				INSERT INTO orchestration_v2_projection_messages VALUES ('m2', 't', 'assistant', '2026-01-02T00:00:02.000Z', '{"text":"Hello"}'), ('m1', 't', 'user', '2026-01-02T00:00:01.000Z', '{"text":"Hi"}'), ('m0', 'deleted', 'user', '2026-01-02T00:00:01.000Z', '{"text":"Hi"}');
			`);
			t3.close();
		}

		write(path.join(home, '.claude', 'projects', '-work', 'c.jsonl'), lines(
			{ type: 'user', isMeta: true, message: { content: 'meta' } },
			{ type: 'user', cwd: '/work', message: { content: '[T3 Code: this message came through tools.]\n\nAdd tests' }, timestamp: '2026-01-01T00:00:00Z' },
			{ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Added.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
			{ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
			{ type: 'user', message: { content: '<system-reminder>x</system-reminder>' } },
			{ type: 'assistant', isSidechain: true, message: { content: 'subagent' } },
		));
		write(path.join(home, '.codex', 'sessions', '2026', '01', '01', 'rollout-x.jsonl'), lines(
			{ type: 'session_meta', payload: { cwd: '/work' } },
			{ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>' }] } },
			{ type: 'event_msg', payload: { type: 'user_message', message: 'Fix CI' } },
			{ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}' } },
			{ type: 'event_msg', payload: { type: 'agent_message', message: 'Fixed.' } },
			{ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed.' }] } },
		));
		write(path.join(home, '.gemini', 'tmp', 'h', 'chats', 'session-1.json'), JSON.stringify({ messages: [{ type: 'user', content: [{ text: 'Hey' }] }, { type: 'info', content: 'x' }, { type: 'gemini', content: 'Yes?' }] }));

		found = listConversations(roots);
	});
	after(() => fs.rmSync(roots.home, { recursive: true, force: true }));

	test('finds one conversation per tool and nothing deleted or empty', () => {
		assert.deepEqual(found.conversations.map(item => item.source).sort(), ['Antigravity', 'Claude Code', 'Codex', 'Cursor', 'Gemini CLI', 'T3 Code', 'VS Code', 'VSCodium', 'YCode']);
	});

	test('Antigravity: request, reply, tools and artifacts; says what it cannot read', () => {
		const conversation = read('Antigravity');
		assert.equal(conversation.title, 'Build a login page');
		assert.deepEqual(talk(conversation), [['user', 'Build a login page'], ['assistant', 'On it.'], ['tool', 'view_file: {"path":"a.ts"}']]);
		assert.deepEqual(conversation.artifacts, [{ name: 'walkthrough.md', text: '# Walkthrough\n\nDone.' }]);
		assert.match(found.notes.join(), /^1 Antigravity conversation/);
	});

	test('VS Code: replays the change log', () => {
		const conversation = read('VS Code');
		assert.equal(conversation.title, 'Failing app');
		assert.equal(conversation.workspace, path.join(roots.home, 'project'));
		assert.deepEqual(talk(conversation), [['user', 'Why does this fail?'], ['assistant', 'Look at `app.ts`.'], ['tool', 'Read app.ts']]);
		assert.deepEqual(talk(read('VSCodium')), [['user', 'old format'], ['assistant', 'answer']]);
	});

	test('Cursor: follows the header order and ignores drafts', () => {
		assert.deepEqual(talk(read('Cursor')), [['user', 'Refactor this'], ['assistant', 'Refactored.']]);
	});

	test('T3 Code, Claude Code, Codex and Gemini CLI', () => {
		assert.deepEqual(talk(read('T3 Code')), [['user', 'Hi'], ['assistant', 'Hello']]);
		assert.deepEqual(talk(read('Claude Code')), [['user', 'Add tests'], ['assistant', 'Added.'], ['tool', 'Bash: {"command":"npm test"}']]);
		assert.deepEqual(talk(read('Codex')), [['user', 'Fix CI'], ['tool', 'shell: {"command":["ls"]}'], ['assistant', 'Fixed.']]);
		assert.deepEqual(talk(read('Gemini CLI')), [['user', 'Hey'], ['assistant', 'Yes?']]);
	});

	test('a tool that cannot be read does not hide the others', () => {
		const file = path.join(roots.home, '.t3', 'userdata', 'statev2.sqlite');
		const original = fs.readFileSync(file);
		fs.writeFileSync(file, 'not a database, but long enough to be looked at');
		const result = listConversations(roots);
		fs.writeFileSync(file, original);
		assert.equal(result.conversations.length, found.conversations.length - 1);
		assert.match(result.notes.join(), /T3 Code: /);
	});

	test('the worker answers over stdio', () => {
		const run = (input: string) => spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'conversations', 'worker.js')], { input, encoding: 'utf8' });
		assert.equal(JSON.parse(run(JSON.stringify({ action: 'list', roots })).stdout).conversations.length, found.conversations.length);
		assert.equal(run(JSON.stringify({ action: 'read', roots, summary: { source: 'Nope' } })).status, 1);
	});
});

describe('rendering', () => {
	const conversation: Conversation = {
		source: 'VS Code', id: 'abc-12345678', title: 'إصلاح: a/b? "x"', updatedAt: '2026-01-02T00:00:00.000Z', location: '/secret/place',
		messages: [{ role: 'user', text: 'first' }, { role: 'tool', text: 'ran\nthings' }, { role: 'assistant', text: 'last'.repeat(10) }],
	};

	test('file names are safe on every platform', () => {
		assert.equal(fileName(conversation, 'md'), '2026-01-02-VS-Code-إصلاح-a-b-x-12345678.md');
	});

	test('Markdown and JSON hold every message', () => {
		assert.match(toMarkdown(conversation), /## User\n\nfirst\n\n> \*\*Tool\*\* ran\n> things\n\n## Assistant/);
		const json = JSON.parse(toJson(conversation));
		assert.equal(json.messages.length, 3);
		assert.equal(json.location, undefined);
	});

	test('a continuation stays within its budget and keeps the end', () => {
		const prompt = continuationPrompt(conversation, '/x.md', 45);
		assert.match(prompt, /`\/x\.md`/);
		assert.match(prompt, /lastlast/);
		assert.doesNotMatch(prompt, /first/);
	});
});
