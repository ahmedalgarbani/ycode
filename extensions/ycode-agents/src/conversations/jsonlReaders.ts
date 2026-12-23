import * as fs from 'node:fs';
import * as path from 'node:path';
import { firstUserText, Json, listDir, message, parseLines, readHead, readJson, readText, summarize, titleFrom, toolCall } from './files';
import { Message, Reader, Roots, Summary } from './types';

const ANTIGRAVITY_FULL = 'transcript_full.jsonl';
const ANTIGRAVITY_SHORT = 'transcript.jsonl';

/**
 * Antigravity keeps the conversation itself in `conversations/`, encrypted in older versions. The
 * agent's own readable log and the documents it wrote are under `brain/<conversation>/`.
 */
export function antigravityReader({ home }: Roots): Reader {
	const source = 'Antigravity';
	const roots = listDir(path.join(home, '.gemini')).filter(dir => /^antigravity/.test(path.basename(dir)));
	const transcriptOf = (dir: string) => [ANTIGRAVITY_FULL, ANTIGRAVITY_SHORT].map(name => path.join(dir, '.system_generated', 'logs', name)).find(file => fs.existsSync(file));
	const artifactsOf = (dir: string) => listDir(dir).filter(file => file.endsWith('.md'));

	return {
		source,
		list() {
			const seen = new Set<string>();
			const conversations = roots.flatMap(root => summarize(listDir(path.join(root, 'brain')), dir => {
				const id = path.basename(dir);
				const transcript = transcriptOf(dir);
				if (seen.has(id) || (!transcript && artifactsOf(dir).length === 0)) {
					return undefined;
				}
				seen.add(id);
				const opening = transcript ? firstUserText(antigravityMessages(parseLines(readHead(transcript)))) : titleFrom(fs.readFileSync(artifactsOf(dir)[0], 'utf8')).replace(/^#+\s*/, '');
				return { source, id, title: titleFrom(opening), location: dir };
			}));
			const unreadable = new Set(roots.flatMap(root => listDir(path.join(root, 'conversations')))
				.filter(file => /\.(pb|db)$/.test(file)).map(file => path.basename(file).replace(/\.\w+$/, '')).filter(id => !seen.has(id)));
			return {
				conversations,
				notes: unreadable.size ? [`${unreadable.size} Antigravity conversation(s) exist only in Antigravity's own encrypted or binary format and cannot be exported.`] : [],
			};
		},
		read(summary) {
			const transcript = transcriptOf(summary.location);
			return {
				...summary,
				messages: transcript ? antigravityMessages(parseLines(readText(transcript))) : [],
				artifacts: artifactsOf(summary.location).map(file => ({ name: path.basename(file), text: readText(file) })),
			};
		},
	};
}

function antigravityMessages(steps: Json[]): Message[] {
	return steps.flatMap(step => {
		switch (step.type) {
			case 'USER_INPUT': {
				const text = String(step.content ?? '');
				return message('user', /<USER_REQUEST[^>]*>([\s\S]*?)<\/USER_REQUEST>/.exec(text)?.[1] ?? text, step.created_at);
			}
			case 'PLANNER_RESPONSE':
				return [
					...message('assistant', step.content, step.created_at),
					...(Array.isArray(step.tool_calls) ? step.tool_calls : []).flatMap((call: Json) => toolCall(call.name, call.args, step.created_at)),
				];
			default:
				return [];
		}
	});
}

export function claudeCodeReader({ home }: Roots): Reader {
	const source = 'Claude Code';
	return {
		source,
		list: () => ({
			conversations: summarize(listDir(path.join(home, '.claude', 'projects')).flatMap(listDir).filter(file => file.endsWith('.jsonl')), file => {
				const lines = parseLines(readHead(file));
				const messages = claudeMessages(lines);
				return messages.length ? { source, id: path.basename(file, '.jsonl'), title: titleFrom(firstUserText(messages)), workspace: lines.find(line => line.cwd)?.cwd, location: file } : undefined;
			}),
			notes: [],
		}),
		read: summary => ({ ...summary, messages: claudeMessages(parseLines(readText(summary.location))) }),
	};
}

function claudeMessages(lines: Json[]): Message[] {
	return lines.flatMap(line => {
		if ((line.type !== 'user' && line.type !== 'assistant') || line.isMeta || line.isSidechain) {
			return [];
		}
		const content = line.message?.content;
		const blocks: Json[] = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
		return blocks.flatMap(block => {
			if (block.type === 'tool_use') {
				return toolCall(block.name, block.input, line.timestamp);
			}
			// Tagged text is what the tool itself added, not what the person wrote.
			const injected = line.type === 'user' && /^\s*<(system-reminder|local-command|command-)/.test(block.text ?? '');
			return block.type === 'text' && !injected ? message(line.type, withoutEngineNote(block.text), line.timestamp) : [];
		});
	});
}

/** T3 Code starts messages sent through its command line with a note to the agent. */
const withoutEngineNote = (text: unknown) => typeof text === 'string' ? text.replace(/^\[T3 Code: [^\]]*\]\s*/, '') : text;

export function codexReader({ home }: Roots): Reader {
	const source = 'Codex';
	const sessions = path.join(process.env['CODEX_HOME'] ?? path.join(home, '.codex'), 'sessions');
	const files = () => fs.existsSync(sessions)
		? fs.readdirSync(sessions, { recursive: true, encoding: 'utf8' }).filter(name => /rollout-.*\.jsonl$/.test(name)).map(name => path.join(sessions, name))
		: [];
	return {
		source,
		list: () => ({
			conversations: summarize(files(), file => {
				const lines = parseLines(readHead(file));
				const messages = codexMessages(lines);
				return messages.length ? { source, id: path.basename(file, '.jsonl'), title: titleFrom(firstUserText(messages)), workspace: lines.find(line => line.type === 'session_meta')?.payload?.cwd, location: file } : undefined;
			}),
			notes: [],
		}),
		read: summary => ({ ...summary, messages: codexMessages(parseLines(readText(summary.location))) }),
	};
}

/** The same text appears twice: as an event, exactly as shown, and as model input mixed with instructions. */
function codexMessages(lines: Json[]): Message[] {
	const hasEvents = lines.some(line => line.type === 'event_msg' && line.payload?.type === 'user_message');
	return lines.flatMap(({ type, payload, timestamp }) => {
		if (type === 'event_msg' && payload?.type === 'user_message') {
			return message('user', payload.message, timestamp);
		}
		if (type === 'event_msg' && payload?.type === 'agent_message') {
			return message('assistant', payload.message, timestamp);
		}
		if (type !== 'response_item') {
			return [];
		}
		if (payload?.type === 'function_call' || payload?.type === 'custom_tool_call') {
			return toolCall(payload.name, payload.arguments ?? payload.input, timestamp);
		}
		if (!hasEvents && payload?.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) {
			return message(payload.role, contentText(payload.content), timestamp);
		}
		return [];
	});
}

export function geminiCliReader({ home }: Roots): Reader {
	const source = 'Gemini CLI';
	const load = (file: string) => ((readJson(file)?.messages ?? []) as Json[]).flatMap(item =>
		item.type === 'user' || item.type === 'gemini' ? message(item.type === 'user' ? 'user' : 'assistant', contentText(item.content), item.timestamp) : []);
	return {
		source,
		list: () => ({
			conversations: summarize(listDir(path.join(home, '.gemini', 'tmp')).flatMap(dir => listDir(path.join(dir, 'chats'))).filter(file => file.endsWith('.json')), file => {
				const messages = load(file);
				return messages.length ? { source, id: path.basename(file, '.json'), title: titleFrom(firstUserText(messages)), location: file } : undefined;
			}),
			notes: [],
		}),
		read: (summary: Summary) => ({ ...summary, messages: load(summary.location) }),
	};
}

function contentText(content: unknown): string {
	return typeof content === 'string' ? content : Array.isArray(content) ? content.map(part => typeof part?.text === 'string' ? part.text : '').join('') : '';
}
