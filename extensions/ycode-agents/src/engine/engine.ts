import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { RpcClient, Subscription } from './rpc';
import { AuthInteraction, AuthState, ConfigEvent, Decision, InstallState, InteractionMode, ModelSelection, Project, Provider, RuntimeMode, ShellEvent, ThreadEvent, ThreadShell, TurnItem } from './wire';

export interface ImageUpload {
	readonly name: string;
	readonly mimeType: string;
	readonly sizeBytes: number;
	readonly dataUrl: string;
}

export interface NewThread {
	readonly projectId: string;
	readonly text: string;
	readonly title?: string;
	readonly images?: readonly ImageUpload[];
	readonly modelSelection: ModelSelection;
	readonly runtimeMode: RuntimeMode;
	readonly interactionMode: InteractionMode;
	/** Works on its own branch in a separate copy that starts from this commit or branch. */
	readonly worktreeBase?: string;
}

const id = () => crypto.randomUUID();

/** A live connection: lists that stay current, and what one can do with threads and agents. */
export class Engine {
	readonly projects = new Map<string, Project>();
	readonly threads = new Map<string, ThreadShell>();
	providers: readonly Provider[] = [];

	private constructor(private readonly rpc: RpcClient, private readonly onChange: (what: 'threads' | 'providers') => void) { }

	/** Resolves when both lists have arrived. */
	static async open(rpc: RpcClient, onChange: (what: 'threads' | 'providers') => void): Promise<Engine> {
		const engine = new Engine(rpc, onChange);
		await Promise.all([
			engine.follow<ShellEvent>('orchestration.subscribeShell', event => engine.onShell(event), 'threads'),
			engine.follow<ConfigEvent>('subscribeServerConfig', event => engine.onConfig(event), 'providers'),
		]);
		return engine;
	}

	private follow<T>(method: string, apply: (event: T) => boolean, what: 'threads' | 'providers'): Promise<void> {
		return new Promise((resolve, reject) => {
			this.rpc.subscribe<T>(method, {}, event => {
				if (apply(event)) {
					resolve();
					this.onChange(what);
				}
			}).done.catch(reject);
		});
	}

	private onShell(event: ShellEvent): boolean {
		switch (event.kind) {
			case 'snapshot':
				this.projects.clear();
				this.threads.clear();
				event.snapshot.projects.forEach(project => this.projects.set(project.id, project));
				event.snapshot.threads.forEach(thread => this.threads.set(thread.id, thread));
				return true;
			case 'project.updated':
				this.projects.set(event.project.id, event.project);
				return true;
			case 'project.removed':
				return this.projects.delete(event.projectId);
			case 'thread.updated':
				if (event.location === 'active') {
					this.threads.set(event.thread.id, event.thread);
					return true;
				}
				return this.threads.delete(event.thread.id);
			case 'thread.removed':
				return event.location === 'active' && this.threads.delete(event.threadId);
			default:
				return false;
		}
	}

	private onConfig(event: ConfigEvent): boolean {
		const providers = event.type === 'snapshot' ? event.config.providers : event.type === 'providerStatuses' ? event.payload.providers : undefined;
		if (providers) {
			this.providers = providers;
		}
		return providers !== undefined;
	}

	/** The folder a thread works in. */
	folderOf(thread: ThreadShell): string | undefined {
		return thread.worktreePath ?? this.projects.get(thread.projectId)?.workspaceRoot;
	}

	async addProject(folder: string): Promise<Project> {
		const project = await this.rpc.request<Project>('projects.mutate', { type: 'project.create', commandId: id(), projectId: id(), title: path.basename(folder) || folder, workspaceRoot: folder });
		this.projects.set(project.id, project);
		return project;
	}

	private command(type: string, fields: object): Promise<unknown> {
		return this.rpc.request('orchestration.dispatchCommand', { type, commandId: id(), ...fields });
	}

	// --- Threads

	async startThread(thread: NewThread): Promise<string> {
		const threadId = id();
		const messageId = id();
		await this.rpc.request('orchestration.launchThread', {
			commandId: id(), threadId,
			projectId: thread.projectId,
			title: (thread.title ?? thread.text.trim().split('\n')[0].slice(0, 80)) || 'New task',
			generateTitle: !thread.title,
			modelSelection: thread.modelSelection,
			runtimeMode: thread.runtimeMode,
			interactionMode: thread.interactionMode,
			workspaceStrategy: thread.worktreeBase ? { type: 'worktree', baseRef: thread.worktreeBase } : { type: 'root' },
			initialMessage: { messageId, text: thread.text, attachments: await this.upload(threadId, messageId, thread.images) },
		});
		return threadId;
	}

	/** While the agent works, it gets the message as soon as it can take one. */
	async send(threadId: string, text: string, options: { images?: readonly ImageUpload[]; modelSelection?: ModelSelection; planId?: string } = {}): Promise<void> {
		const messageId = id();
		await this.command('message.dispatch', {
			threadId, messageId, text, createdBy: 'user',
			attachments: await this.upload(threadId, messageId, options.images),
			...options.modelSelection && { modelSelection: options.modelSelection },
			...options.planId && { sourcePlanRef: { threadId, planId: options.planId } },
			deliveryIntent: 'auto',
			dispatchMode: { type: 'start_immediately' },
		});
	}

	private async upload(threadId: string, messageId: string, images: readonly ImageUpload[] = []): Promise<readonly unknown[]> {
		if (images.length === 0) {
			return [];
		}
		const attachments = images.map(image => ({ type: 'image', ...image }));
		return (await this.rpc.request<{ attachments: readonly unknown[] }>('assets.persistChatAttachments', { threadId, messageId, attachments })).attachments;
	}

	watch(threadId: string, onEvent: (event: ThreadEvent) => void): Subscription {
		return this.rpc.subscribe('orchestration.subscribeThread', { threadId }, onEvent);
	}

	/** Events leave out long outputs. */
	async fullItem(threadId: string, itemId: string): Promise<TurnItem | null> {
		return (await this.rpc.request<{ item: TurnItem | null }>('orchestration.getTurnItem', { threadId, itemId })).item;
	}

	async stop(threadId: string, runId: string): Promise<void> {
		await this.command('run.interrupt', { threadId, runId });
	}

	async answer(threadId: string, requestId: string, answer: { decision: Decision } | { answers: Record<string, unknown> }): Promise<void> {
		await this.command('runtime-request.respond', { threadId, requestId, ...answer });
	}

	async setModel(threadId: string, modelSelection: ModelSelection): Promise<void> {
		await this.command('thread.model-selection.set', { threadId, modelSelection });
	}

	async setAccess(threadId: string, runtimeMode: RuntimeMode): Promise<void> {
		await this.command('thread.runtime-mode.set', { threadId, runtimeMode });
	}

	async setMode(threadId: string, interactionMode: InteractionMode): Promise<void> {
		await this.command('thread.interaction-mode.set', { threadId, interactionMode });
	}

	async rename(threadId: string, title: string): Promise<void> {
		await this.command('thread.metadata.update', { threadId, title });
	}

	async archive(threadId: string): Promise<void> {
		await this.command('thread.archive', { threadId });
	}

	async delete(threadId: string): Promise<void> {
		await this.command('thread.delete', { threadId });
	}

	/** Files and conversation go back to how they were at the checkpoint. */
	async rollBack(threadId: string, scopeId: string, checkpointId: string): Promise<void> {
		await this.command('checkpoint.rollback', { threadId, scopeId, checkpointId, restoreFiles: true });
	}

	async searchFiles(folder: string, query: string): Promise<readonly { readonly path: string; readonly kind: string }[]> {
		return (await this.rpc.request<{ entries: readonly { path: string; kind: string }[] }>('projects.searchEntries', { cwd: folder, query, limit: 12 })).entries;
	}

	// --- Agents

	async refreshProviders(): Promise<void> {
		await this.rpc.request('server.refreshProviders', {});
	}

	async install(instanceId: string): Promise<void> {
		await this.rpc.request('provider.install.start', { instanceId });
	}

	watchInstall(instanceId: string, onState: (state: InstallState) => void): Subscription {
		return this.rpc.subscribe('provider.install.subscribe', { instanceId }, onState);
	}

	startSignIn(instanceId: string, methodId?: string): Promise<AuthState> {
		return this.rpc.request('provider.auth.start', { instanceId, ...methodId && { methodId } });
	}

	watchSignIn(instanceId: string, onState: (state: AuthState) => void): Subscription {
		return this.rpc.subscribe('provider.auth.subscribe', { instanceId }, onState);
	}

	async respondToSignIn(instanceId: string, flowId: string, interaction: AuthInteraction, response: object): Promise<void> {
		await this.rpc.request('provider.auth.respond', { instanceId, flowId, interactionId: interaction.id, response: { type: interaction.type, ...response } });
	}

	async completeSignIn(instanceId: string, flowId: string, callbackUrl: string): Promise<void> {
		await this.rpc.request('provider.auth.complete', { instanceId, flowId, callbackUrl });
	}

	async cancelSignIn(instanceId: string, flowId: string): Promise<void> {
		await this.rpc.request('provider.auth.cancel', { instanceId, flowId });
	}

	async signOut(instanceId: string): Promise<void> {
		await this.rpc.request('provider.auth.logout', { instanceId });
	}

	close(): void {
		this.rpc.close();
	}
}
