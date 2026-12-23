import * as path from 'node:path';
import { firstUserText, Json, listDir, message, parseLines, readJson, readText, summarize, titleFrom, toolCall, uriToPath } from './files';
import { Message, Reader, Roots } from './types';

/** Editors that keep VS Code's built-in chat history, by the name of their user data folder. */
const EDITORS: Record<string, string> = {
	'Code': 'VS Code',
	'Code - Insiders': 'VS Code Insiders',
	'Code - OSS': 'Code - OSS',
	'VSCodium': 'VSCodium',
	'Windsurf': 'Windsurf (chat view)',
	'YCode': 'YCode (chat view)',
};

export function vscodeReaders({ appData }: Roots): Reader[] {
	return Object.entries(EDITORS).map(([folder, source]) => {
		const user = path.join(appData, folder, 'User');
		const isSession = (file: string) => /\.jsonl?$/.test(file);
		return {
			source,
			list() {
				const perWorkspace = listDir(path.join(user, 'workspaceStorage')).flatMap(dir => {
					const files = listDir(path.join(dir, 'chatSessions')).filter(isSession);
					const about = files.length ? readJson(path.join(dir, 'workspace.json')) : undefined;
					return files.map(file => ({ file, workspace: uriToPath(about?.folder ?? about?.workspace) }));
				});
				const withoutWorkspace = listDir(path.join(user, 'globalStorage', 'emptyWindowChatSessions')).filter(isSession).map(file => ({ file, workspace: undefined }));
				const workspaces = new Map([...perWorkspace, ...withoutWorkspace].map(({ file, workspace }) => [file, workspace]));
				return {
					conversations: summarize([...workspaces.keys()], file => {
						const session = loadSession(file);
						const messages = sessionMessages(session);
						return messages.length ? { source, id: path.basename(file).replace(/\.\w+$/, ''), title: titleFrom(session.customTitle || firstUserText(messages)), workspace: workspaces.get(file), location: file } : undefined;
					}),
					notes: [],
				};
			},
			read: summary => ({ ...summary, messages: sessionMessages(loadSession(summary.location)) }),
		};
	});
}

/** Older sessions are one JSON object; newer ones a log of changes to it. */
export function loadSession(file: string): Json {
	return file.endsWith('.jsonl') ? replay(parseLines(readText(file))) : JSON.parse(readText(file));
}

const enum Change { Initial = 0, Set = 1, Push = 2, Delete = 3 }

function replay(entries: Json[]): Json {
	let state: Json = {};
	for (const { kind, k: keys, v: value, i: index } of entries) {
		if (kind === Change.Initial) {
			state = value;
			continue;
		}
		if (!Array.isArray(keys) || keys.length === 0 || keys.some(key => key === '__proto__')) {
			continue;
		}
		const parent = keys.slice(0, -1).reduce((node, key) => node?.[key], state);
		const last = keys.at(-1);
		if (parent === undefined || parent === null) {
			continue;
		}
		if (kind === Change.Set) {
			parent[last] = value;
		} else if (kind === Change.Delete) {
			delete parent[last];
		} else if (kind === Change.Push) {
			const list: unknown[] = parent[last] ??= [];
			if (index !== undefined) {
				list.length = index;
			}
			for (const item of value ?? []) {
				list.push(item);
			}
		}
	}
	return state;
}

function sessionMessages(session: Json): Message[] {
	return ((session.requests ?? []) as Json[]).filter(request => !request.isHidden && !request.hiddenFromTranscript).flatMap(request => [
		...message('user', typeof request.message === 'string' ? request.message : request.message?.text, request.timestamp),
		...responseMessages(request.response ?? [], request.responseTimestamp ?? request.timestamp),
	]);
}

/** Text arrives in fragments, with references to files in the middle of sentences. */
function responseMessages(parts: Json[], at: unknown): Message[] {
	const messages: Message[] = [];
	let text = '';
	const flush = () => {
		messages.push(...message('assistant', text, at));
		text = '';
	};
	for (const part of parts) {
		if (part.kind === undefined || part.kind === 'markdownContent' || part.kind === 'markdownVuln') {
			text += markdown(part.content ?? part);
		} else if (part.kind === 'inlineReference') {
			const target = part.inlineReference?.uri ?? part.inlineReference?.location?.uri ?? part.inlineReference;
			text += `\`${part.name ?? part.inlineReference?.name ?? path.posix.basename(target?.path ?? '')}\``;
		} else if (part.kind === 'toolInvocationSerialized') {
			flush();
			messages.push(...toolCall(markdown(part.pastTenseMessage ?? part.invocationMessage) || part.toolId, undefined, at));
		}
	}
	flush();
	return messages;
}

function markdown(value: unknown): string {
	return typeof value === 'string' ? value : typeof (value as Json)?.value === 'string' ? (value as Json).value : '';
}
