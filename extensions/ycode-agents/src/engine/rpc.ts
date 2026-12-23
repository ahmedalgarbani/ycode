/** The engine's request protocol: JSON messages over one socket, with replies that may be streams. */

export class RpcError extends Error { }

/** The part of a WebSocket that is used, so that tests need no server. */
export interface Socket {
	send(text: string): void;
	close(): void;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: never) => void) | null;
}

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	onValue?(value: unknown): void;
}

interface Frame {
	readonly _tag: string;
	readonly requestId?: string;
	readonly values?: readonly unknown[];
	readonly exit?: { readonly _tag: 'Success'; readonly value: unknown } | { readonly _tag: 'Failure'; readonly cause: unknown };
}

export interface Subscription {
	/** Settles when the engine ends the stream. */
	readonly done: Promise<void>;
	cancel(): void;
}

const PING_INTERVAL_MS = 10_000;

export class RpcClient {
	private readonly pending = new Map<string, Pending>();
	private readonly ping: NodeJS.Timeout;
	private nextId = 1;
	private closed = false;

	constructor(private readonly socket: Socket, private readonly onClosed: () => void) {
		socket.onmessage = ({ data }) => [JSON.parse(String(data))].flat().forEach((frame: Frame) => this.onFrame(frame));
		socket.onclose = () => this.close();
		this.ping = setInterval(() => this.send({ _tag: 'Ping' }), PING_INTERVAL_MS);
	}

	request<T>(method: string, payload: unknown = {}): Promise<T> {
		return this.start(method, payload).reply as Promise<T>;
	}

	subscribe<T>(method: string, payload: unknown, onValue: (value: T) => void): Subscription {
		const { id, reply } = this.start(method, payload, onValue as (value: unknown) => void);
		return {
			done: reply.then(() => undefined),
			cancel: () => {
				const pending = this.pending.get(id);
				if (pending) {
					this.pending.delete(id);
					this.send({ _tag: 'Interrupt', requestId: id });
					pending.resolve(undefined);
				}
			},
		};
	}

	private start(method: string, payload: unknown, onValue?: (value: unknown) => void): { id: string; reply: Promise<unknown> } {
		const id = String(this.nextId++);
		const reply = new Promise((resolve, reject) => {
			if (this.closed) {
				reject(new RpcError('The connection to the agents was lost.'));
				return;
			}
			this.pending.set(id, { resolve, reject, onValue });
			this.send({ _tag: 'Request', id, tag: method, payload, headers: [] });
		});
		return { id, reply };
	}

	private onFrame(frame: Frame): void {
		const pending = frame.requestId === undefined ? undefined : this.pending.get(frame.requestId);
		if (!pending || frame.requestId === undefined) {
			return;
		}
		if (frame._tag === 'Chunk') {
			frame.values?.forEach(value => pending.onValue?.(value));
			this.send({ _tag: 'Ack', requestId: frame.requestId });
		} else if (frame._tag === 'Exit' && frame.exit) {
			this.pending.delete(frame.requestId);
			if (frame.exit._tag === 'Success') {
				pending.resolve(frame.exit.value);
			} else {
				pending.reject(new RpcError(failureMessage(frame.exit.cause), { cause: frame.exit.cause }));
			}
		}
	}

	private send(message: object): void {
		if (!this.closed) {
			this.socket.send(JSON.stringify(message));
		}
	}

	close(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		clearInterval(this.ping);
		this.socket.close();
		this.pending.forEach(pending => pending.reject(new RpcError('The connection to the agents was lost.')));
		this.pending.clear();
		this.onClosed();
	}
}

/** Failures nest their causes; the first text meant for people is the most specific one. */
export function failureMessage(cause: unknown): string {
	const queue: unknown[] = [cause];
	while (queue.length) {
		const value = queue.shift();
		if (typeof value !== 'object' || value === null) {
			continue;
		}
		const { detail, message, defect } = value as { detail?: unknown; message?: unknown; defect?: unknown };
		const text = [detail, message, defect].find(candidate => typeof candidate === 'string' && candidate.trim() !== '');
		if (typeof text === 'string') {
			return text;
		}
		queue.push(...Object.values(value));
	}
	return 'The agent engine reported an error.';
}
