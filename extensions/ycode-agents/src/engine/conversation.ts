import { Checkpoint, Run, RuntimeRequest, ThreadEvent, TurnItem } from './wire';

const ACTIVE = new Set(['preparing', 'starting', 'running', 'waiting']);

/** One conversation, kept up to date from the engine's events. */
export class Conversation {
	private readonly items = new Map<string, TurnItem>();
	/** Entries a fork took over from its origin come first; their numbers belong to another conversation. */
	private inherited: string[] = [];
	private readonly runs = new Map<string, Run>();
	private readonly requests = new Map<string, RuntimeRequest>();
	private readonly checkpoints = new Map<string, Checkpoint>();

	/** Returns the entries to draw again, or 'all'. */
	apply(event: ThreadEvent): 'all' | readonly string[] {
		if (event.kind === 'snapshot') {
			const { projection } = event;
			this.fill(this.items, projection.visibleTurnItems.map(({ item }) => item));
			this.fill(this.runs, projection.runs);
			this.fill(this.requests, projection.runtimeRequests);
			this.fill(this.checkpoints, projection.checkpoints);
			this.inherited = projection.visibleTurnItems.filter(({ visibility }) => visibility === 'inherited').map(({ item }) => item.id);
			return 'all';
		}
		if (event.kind !== 'event') {
			return [];
		}
		const { type, payload } = event.event;
		switch (type) {
			case 'turn-item.updated': {
				const item = payload as TurnItem;
				this.items.set(item.id, item);
				return [item.id];
			}
			case 'run.created':
			case 'run.updated': {
				const run = payload as Run;
				const before = this.runs.get(run.id);
				this.runs.set(run.id, run);
				// Going back removes a run together with everything it did.
				return run.status === 'rolled_back' || before?.status === 'rolled_back' ? 'all' : [];
			}
			case 'runtime-request.updated': {
				const request = payload as RuntimeRequest;
				this.requests.set(request.id, request);
				return [...this.items.values()].filter(item => item.requestId === request.id).map(item => item.id);
			}
			case 'checkpoint.captured': {
				const checkpoint = payload as Checkpoint;
				this.checkpoints.set(checkpoint.id, checkpoint);
				return [...this.items.values()].filter(item => item.checkpointId === checkpoint.id).map(item => item.id);
			}
			default:
				return [];
		}
	}

	private fill<T extends { readonly id: string }>(map: Map<string, T>, values: readonly T[]): void {
		map.clear();
		values.forEach(value => map.set(value.id, value));
	}

	get activeRun(): Run | undefined {
		return [...this.runs.values()].find(run => ACTIVE.has(run.status));
	}

	get list(): TurnItem[] {
		const inherited = new Set(this.inherited);
		const own = [...this.items.values()].filter(item => !inherited.has(item.id) && (item.runId === null || this.runs.get(item.runId)?.status !== 'rolled_back'));
		return [...this.inherited.map(id => this.items.get(id)!), ...own.sort((a, b) => a.ordinal - b.ordinal)];
	}

	item(id: string): TurnItem | undefined {
		return this.items.get(id);
	}

	isPending(requestId: string | undefined): boolean {
		return requestId !== undefined && this.requests.get(requestId)?.status === 'pending';
	}

	/** The state of the files after a run, and the one it started from. */
	checkpointPair(id: string | undefined): { readonly before: Checkpoint; readonly after: Checkpoint } | undefined {
		const after = id === undefined ? undefined : this.checkpoints.get(id);
		const before = after?.parentCheckpointId ? this.checkpoints.get(after.parentCheckpointId) : undefined;
		return before && after ? { before, after } : undefined;
	}
}
