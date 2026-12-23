import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { firstUserText, Json, message, titleFrom, toIso, toolCall, uriToPath } from './files';
import { Message, Reader, Roots } from './types';

/** These databases belong to other, possibly running, programs: read-only, and never held open. */
function withDatabase<T>(file: string, use: (database: DatabaseSync) => T): T {
	const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
	const database = new DatabaseSync(file, { readOnly: true });
	try {
		database.exec('PRAGMA busy_timeout = 2000');
		return use(database);
	} finally {
		database.close();
	}
}

const parse = (value: unknown): Json => {
	try {
		return JSON.parse(typeof value === 'string' ? value : Buffer.from(value as Uint8Array).toString('utf8')) ?? {};
	} catch {
		return {};
	}
};

const hasTable = (database: DatabaseSync, name: string) => database.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;

/** Reads T3 Code's storage directly, so it works whether or not T3 Code is running. */
export function t3CodeReader(source: string, dataDir: string): Reader {
	const file = path.join(dataDir, 'userdata', 'statev2.sqlite');
	return {
		source,
		list() {
			if (!fs.existsSync(file)) {
				return { conversations: [], notes: [] };
			}
			return withDatabase(file, database => ({
				conversations: database.prepare(`
					SELECT thread.thread_id AS id, thread.title, thread.updated_at AS updatedAt, project.workspace_root AS workspace
					FROM orchestration_v2_projection_threads thread LEFT JOIN projection_projects project USING (project_id)
					WHERE thread.deleted_at IS NULL AND EXISTS (SELECT 1 FROM orchestration_v2_projection_messages WHERE thread_id = thread.thread_id)
				`).all().map(row => ({ source, id: String(row['id']), title: titleFrom(String(row['title'])), workspace: row['workspace'] ? String(row['workspace']) : undefined, updatedAt: String(row['updatedAt']), location: file })),
				notes: [],
			}));
		},
		read: summary => withDatabase(file, database => ({
			...summary,
			messages: database.prepare(`
				SELECT role, created_at AS at, payload_json AS payload FROM orchestration_v2_projection_messages
				WHERE thread_id = ? AND role IN ('user', 'assistant') ORDER BY created_at, message_id
			`).all(summary.id).flatMap(row => message(row['role'] as 'user' | 'assistant', parse(row['payload']).text, row['at'])),
		})),
	};
}

/** Cursor stores a conversation's order in `composerData:<id>` and each message in `bubbleId:<id>:<message>`. */
export function cursorReader({ appData }: Roots): Reader {
	const source = 'Cursor';
	const file = path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');

	function bubbles(database: DatabaseSync, id: string, composer: Json, limit = Infinity): Message[] {
		const inline: Json[] = Array.isArray(composer.conversation) ? composer.conversation : [];
		const headers: Json[] = composer.fullConversationHeadersOnly ?? [];
		const select = database.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
		const messages: Message[] = [];
		for (const header of inline.length ? inline : headers) {
			const bubble = inline.length ? header : parse(select.get(`bubbleId:${id}:${header.bubbleId}`)?.['value'] ?? '{}');
			const type = bubble.type ?? header.type;
			messages.push(...message(type === 1 ? 'user' : 'assistant', bubble.text, bubble.createdAt));
			if (bubble.toolFormerData?.name) {
				messages.push(...toolCall(bubble.toolFormerData.name, bubble.toolFormerData.rawArgs, bubble.createdAt));
			}
			if (messages.length >= limit) {
				break;
			}
		}
		return messages;
	}

	return {
		source,
		list() {
			if (!fs.existsSync(file)) {
				return { conversations: [], notes: [] };
			}
			return withDatabase(file, database => {
				if (!hasTable(database, 'cursorDiskKV')) {
					return { conversations: [], notes: ['Cursor\'s storage has an unknown layout.'] };
				}
				// A range instead of LIKE, so the index is used: this table can hold gigabytes of messages.
				const rows = database.prepare(`SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'`).iterate();
				const conversations = [];
				for (const row of rows) {
					const id = String(row['key']).slice('composerData:'.length);
					const composer = parse(row['value']);
					const first = bubbles(database, id, composer, 1);
					if (first.length) {
						conversations.push({
							source, id, location: file,
							title: titleFrom(composer.name || firstUserText(first) || first[0].text),
							workspace: uriToPath(composer.workspaceIdentifier?.uri?.external),
							updatedAt: toIso(composer.lastUpdatedAt ?? composer.createdAt) ?? new Date(0).toISOString(),
						});
					}
				}
				return { conversations, notes: [] };
			});
		},
		read: summary => withDatabase(file, database => {
			const row = database.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${summary.id}`);
			return { ...summary, messages: bubbles(database, summary.id, parse(row?.['value'] ?? '{}')) };
		}),
	};
}
