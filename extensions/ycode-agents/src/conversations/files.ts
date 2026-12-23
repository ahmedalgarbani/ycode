import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Message, Role, Summary } from './types';

const MAX_FILE_BYTES = 200 * 1024 * 1024;
/** Enough for the opening message; listing must not read hundreds of megabytes of transcripts. */
const HEAD_BYTES = 256 * 1024;
const MAX_TITLE = 90;
const MAX_TOOL_TEXT = 600;

export type Json = Record<string, any>;

export function listDir(dir: string): string[] {
	try {
		return fs.readdirSync(dir).map(name => path.join(dir, name));
	} catch {
		return [];
	}
}

export function readText(file: string): string {
	const { size } = fs.statSync(file);
	if (size > MAX_FILE_BYTES) {
		throw new Error(`${file} is too large to read (${Math.round(size / 1024 / 1024)} MB).`);
	}
	return fs.readFileSync(file, 'utf8');
}

export function readHead(file: string): string {
	const handle = fs.openSync(file, 'r');
	try {
		const buffer = Buffer.alloc(HEAD_BYTES);
		return buffer.toString('utf8', 0, fs.readSync(handle, buffer, 0, HEAD_BYTES, 0));
	} finally {
		fs.closeSync(handle);
	}
}

export function readJson(file: string): Json | undefined {
	try {
		return JSON.parse(readText(file));
	} catch {
		return undefined;
	}
}

/** A tool may be writing the last line right now, so lines that do not parse are skipped. */
export function parseLines(text: string): Json[] {
	return text.split('\n').flatMap(line => {
		try {
			const value = JSON.parse(line);
			return value !== null && typeof value === 'object' ? [value] : [];
		} catch {
			return [];
		}
	});
}

export function modified(file: string): string {
	return fs.statSync(file).mtime.toISOString();
}

export function toIso(value: unknown): string | undefined {
	if (typeof value !== 'string' && typeof value !== 'number') {
		return undefined;
	}
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function uriToPath(uri: unknown): string | undefined {
	try {
		return typeof uri === 'string' ? fileURLToPath(uri) : undefined;
	} catch {
		return undefined;
	}
}

export function titleFrom(text: string | undefined): string {
	const line = (text ?? '').split('\n').map(part => part.trim()).find(part => part !== '') ?? 'Untitled';
	return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
}

export const firstUserText = (messages: readonly Message[]) => messages.find(message => message.role === 'user')?.text;

export function message(role: Role, text: unknown, at?: unknown): Message[] {
	const trimmed = typeof text === 'string' ? text.trim() : '';
	return trimmed ? [{ role, text: trimmed, at: toIso(at) }] : [];
}

export function toolCall(name: unknown, input: unknown, at?: unknown): Message[] {
	const details = input === undefined ? '' : typeof input === 'string' ? input : JSON.stringify(input);
	const text = details ? `${name}: ${details}` : String(name);
	return message('tool', text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}…` : text, at);
}

/** Lists transcript files, skipping any that cannot be read rather than failing the whole list. */
export function summarize(files: readonly string[], create: (file: string) => Omit<Summary, 'updatedAt'> | undefined): Summary[] {
	return files.flatMap(file => {
		try {
			const summary = create(file);
			return summary ? [{ ...summary, updatedAt: modified(file) }] : [];
		} catch {
			return [];
		}
	});
}
