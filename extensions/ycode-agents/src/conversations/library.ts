import * as path from 'node:path';
import { antigravityReader, claudeCodeReader, codexReader, geminiCliReader } from './jsonlReaders';
import { cursorReader, t3CodeReader } from './sqliteReaders';
import { Conversation, ListResult, Reader, Roots, Summary } from './types';
import { vscodeReaders } from './vscodeReader';

function readers(roots: Roots): Reader[] {
	return [
		t3CodeReader('YCode', roots.ycodeData),
		t3CodeReader('T3 Code', path.join(roots.home, '.t3')),
		antigravityReader(roots),
		...vscodeReaders(roots),
		cursorReader(roots),
		claudeCodeReader(roots),
		codexReader(roots),
		geminiCliReader(roots),
	];
}

/** Everything found on this machine, newest first. A tool whose data cannot be read only adds a note. */
export function listConversations(roots: Roots): ListResult {
	const conversations: Summary[] = [];
	const notes: string[] = [];
	for (const reader of readers(roots)) {
		try {
			const result = reader.list();
			conversations.push(...result.conversations);
			notes.push(...result.notes);
		} catch (error) {
			notes.push(`${reader.source}: ${error instanceof Error ? error.message : error}`);
		}
	}
	conversations.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	return { conversations, notes };
}

export function readConversation(roots: Roots, summary: Summary): Conversation {
	const reader = readers(roots).find(candidate => candidate.source === summary.source);
	if (!reader) {
		throw new Error(`Unknown source ${summary.source}`);
	}
	return reader.read(summary);
}
