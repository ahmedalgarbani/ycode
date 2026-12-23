import { Conversation, Role } from './types';

const HEADINGS: Record<Role, string> = { user: 'User', assistant: 'Assistant', tool: 'Tool' };

export function toMarkdown(conversation: Conversation): string {
	const about = [
		`- Source: ${conversation.source}`,
		conversation.workspace && `- Workspace: ${conversation.workspace}`,
		`- Updated: ${conversation.updatedAt}`,
		`- ID: ${conversation.id}`,
	].filter(Boolean).join('\n');
	const parts = [`# ${conversation.title}`, about];
	for (const message of conversation.messages) {
		parts.push(message.role === 'tool'
			? `> **Tool** ${message.text.replaceAll('\n', '\n> ')}`
			: `## ${HEADINGS[message.role]}${message.at ? ` · ${message.at}` : ''}\n\n${message.text}`);
	}
	for (const artifact of conversation.artifacts ?? []) {
		parts.push(`---\n\n## Artifact: ${artifact.name}\n\n${artifact.text.trim()}`);
	}
	return `${parts.join('\n\n')}\n`;
}

export function toJson(conversation: Conversation): string {
	const { location: _, ...rest } = conversation;
	return `${JSON.stringify({ format: 'ycode-conversation', version: 1, ...rest }, null, 2)}\n`;
}

/** Valid on every platform. The id keeps conversations with the same title apart. */
export function fileName(conversation: Conversation, extension: string): string {
	const clean = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
	const title = [...clean(conversation.title)].slice(0, 60).join('').replace(/-+$/, '');
	const id = clean(conversation.id).slice(-8);
	return `${conversation.updatedAt.slice(0, 10)}-${clean(conversation.source)}-${title}-${id}.${extension}`;
}

/** Hands a conversation to a new agent: the full text by path, and as much of its end as is sensible inline. */
export function continuationPrompt(conversation: Conversation, file: string, budget = 24_000): string {
	const recent: string[] = [];
	let used = 0;
	for (const message of conversation.messages.filter(item => item.role !== 'tool').reverse()) {
		const text = `${HEADINGS[message.role]}:\n${message.text}`;
		if (recent.length > 0 && used + text.length > budget) {
			break;
		}
		recent.unshift(text.length > budget ? `…${text.slice(-budget)}` : text);
		used += text.length;
	}
	return [
		`Continue a conversation that started in ${conversation.source}. The full transcript is in \`${file}\`; read it if you need earlier details.`,
		'Check the current state of the files before relying on what the transcript says about them. Then summarise briefly where things stand and what is left, and wait for my next instruction.',
		`Most recent messages:\n\n<transcript>\n${recent.join('\n\n')}\n</transcript>`,
	].join('\n\n');
}
