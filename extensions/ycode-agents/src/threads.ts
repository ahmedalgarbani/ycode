/** Pure model of the engine's thread list. */

export interface Thread {
	readonly threadId: string;
	readonly title: string;
	readonly status: string;
	readonly model: string;
	readonly providerInstanceId: string;
	readonly waitingForInput?: boolean;
	readonly settled?: boolean;
	readonly parentThreadId?: string | null;
	readonly updatedAt: string;
}

export type ThreadPhase = 'attention' | 'running' | 'failed' | 'done';

const RUNNING = new Set(['preparing', 'queued', 'starting', 'running', 'waiting']);

export function threadPhase(thread: Thread): ThreadPhase {
	if (thread.waitingForInput) {
		return 'attention';
	}
	if (RUNNING.has(thread.status)) {
		return 'running';
	}
	return thread.status === 'failed' ? 'failed' : 'done';
}

export function parseThreads(json: string): Thread[] {
	const value: unknown = JSON.parse(json);
	return Array.isArray(value) ? value.filter((item): item is Thread => typeof item?.threadId === 'string' && typeof item.title === 'string' && typeof item.status === 'string') : [];
}

/** The top-level thread that changed last. */
export function latestThread(threads: readonly Thread[]): Thread | undefined {
	return threads.filter(thread => !thread.parentThreadId).reduce<Thread | undefined>((last, thread) => !last || thread.updatedAt > last.updatedAt ? thread : last, undefined);
}

const ORDER: Record<ThreadPhase, number> = { attention: 0, running: 1, failed: 2, done: 2 };

/** Threads that need you first, then running ones, then the most recent. Subagents stay under their parent. */
export function sortThreads(threads: readonly Thread[]): Thread[] {
	return threads
		.filter(thread => !thread.parentThreadId && !thread.settled)
		.sort((a, b) => ORDER[threadPhase(a)] - ORDER[threadPhase(b)] || b.updatedAt.localeCompare(a.updatedAt));
}

export interface ThreadChange {
	readonly thread: Thread;
	readonly phase: Exclude<ThreadPhase, 'running'>;
}

/** What is worth telling the user about: a running thread that stopped, or any that now waits for an answer. */
export function threadChanges(before: ReadonlyMap<string, ThreadPhase>, threads: readonly Thread[]): ThreadChange[] {
	const changes: ThreadChange[] = [];
	for (const thread of threads) {
		const was = before.get(thread.threadId);
		const phase = threadPhase(thread);
		if (thread.parentThreadId || was === undefined || was === phase || phase === 'running') {
			continue;
		}
		if (phase === 'attention' || was === 'running') {
			changes.push({ thread, phase });
		}
	}
	return changes;
}

export const threadPath = (environmentId: string, threadId: string) =>
	`/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
