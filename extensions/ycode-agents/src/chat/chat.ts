import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Conversation } from '../engine/conversation';
import { Engine, ImageUpload } from '../engine/engine';
import { ACCESS, choices, findModel, providerName, readiness, usableSelection, withChoice } from '../engine/providers';
import { Subscription } from '../engine/rpc';
import { Decision, InteractionMode, ModelSelection, RuntimeMode, ThreadShell, TurnItem } from '../engine/wire';
import { localFolders } from '../folders';
import { CodeContext, codePrompt, location } from '../prompts';
import { AgentService } from '../service';
import { sortThreads, Thread, threadPhase, toThread } from '../threads';
import { AgentSetup } from './agentSetup';
import { CheckpointFiles } from './checkpoints';
import { renderChatPage } from './page';
import { toAgentCards, toComposer, toViewItem, ViewState } from './viewModel';

type Message =
	| { type: 'ready' | 'install' | 'connect' | 'new' | 'pickModel' | 'pickAccess' | 'stop' | 'agents' | 'back' | 'openFolder' | 'refreshAgents' }
	| { type: 'send'; text: string; images: ImageUpload[]; contexts: string[]; worktree: boolean }
	| { type: 'answer'; requestId: string; decision?: Decision; answers?: Record<string, unknown> }
	| { type: 'pickChoice'; id: string }
	| { type: 'mode'; mode: InteractionMode }
	| { type: 'diff' | 'diffAll' | 'undo' | 'output' | 'implement'; itemId: string; path?: string }
	| { type: 'mention'; query: string; seq: number }
	| { type: 'select'; threadId: string }
	| { type: 'openFile'; path: string; line?: number }
	| { type: 'openLink'; url: string }
	| { type: 'agent'; id: string; action: 'install' | 'signIn' | 'signOut' };

const FLUSH_MS = 40;
const IMPLEMENT = 'Implement this plan.';

/** One chat page: the conversation it shows, and everything the user does in it. */
export class Chat implements vscode.Disposable {
	private readonly disposables: vscode.Disposable[] = [];
	private readonly setup = new AgentSetup(() => this.postState());
	private loaded = false;
	private failure: string | undefined;
	private screen: ViewState['screen'] = 'chat';
	private threadId: string | undefined;
	/** The engine lists a new thread a moment after it was made, so one that is missing is only gone if it was there before. */
	private wasListed = false;
	private conversation = new Conversation();
	private subscription: Subscription | undefined;
	private readonly changedItems = new Set<string>();
	private allChanged = false;
	private flushTimer: NodeJS.Timeout | undefined;
	private readonly contexts = new Map<string, CodeContext>();
	/** For the page to show once it can. */
	private readonly queue: object[] = [];

	constructor(private readonly webview: vscode.Webview, extensionUri: vscode.Uri, private readonly service: AgentService, private readonly files: CheckpointFiles, private readonly wide: boolean, run: (task: () => unknown) => Promise<void>, private readonly onTitle: (title: string | undefined) => void) {
		this.disposables.push(
			webview.onDidReceiveMessage((message: Message) => run(() => this.onMessage(message))),
			service.onDidChange(what => what === 'connection' ? this.onConnection() : this.postState()),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.postState()),
		);
		renderChatPage(webview, extensionUri, wide);
	}

	get currentThread(): string | undefined {
		return this.threadId;
	}

	// --- From the rest of the IDE

	open(threadId: string | undefined): void {
		this.screen = 'chat';
		if (threadId !== this.threadId || !threadId) {
			this.threadId = threadId;
			this.wasListed = false;
			this.watch();
		}
		this.postState();
		this.post({ type: 'focus' });
	}

	showAgents(): void {
		this.screen = 'agents';
		this.postState();
	}

	/** Puts text into the box for the user to finish and send. */
	draft(text: string): void {
		this.post({ type: 'draft', text });
	}

	addContext(context: CodeContext): void {
		const label = location(context);
		this.contexts.set(label, context);
		this.post({ type: 'context', label });
	}

	// --- Connection

	private async connect(): Promise<void> {
		this.failure = undefined;
		if (this.service.isInstalled) {
			this.postState();
			try {
				await this.service.connect();
				const folder = localFolders()[0];
				if (folder) {
					await this.service.ensureProject(folder.uri.fsPath);
				}
			} catch (error) {
				this.failure = error instanceof Error ? error.message : String(error);
			}
		}
		this.postState();
	}

	private async install(): Promise<void> {
		this.post({ type: 'setup', phase: 'working', text: 'Downloading…' });
		try {
			await this.service.install(text => {
				const line = text.trim().split(/[\r\n]+/).at(-1);
				if (line) {
					this.post({ type: 'setup', phase: 'working', text: line });
				}
			});
		} catch (error) {
			this.failure = error instanceof Error && error.name === 'AbortError' ? undefined : String(error instanceof Error ? error.message : error);
			this.postState();
			return;
		}
		await this.connect();
	}

	private onConnection(): void {
		if (this.service.engine) {
			this.watch();
		} else if (!this.failure) {
			this.failure = 'The agents stopped.';
		}
		this.postState();
	}

	/** Follows the current thread, from the start. */
	private watch(): void {
		this.subscription?.cancel();
		this.subscription = undefined;
		const conversation = this.conversation = new Conversation();
		this.changed('all');
		const { threadId } = this;
		if (threadId && this.service.engine) {
			const subscription = this.subscription = this.service.engine.watch(threadId, event => {
				if (this.conversation === conversation) {
					this.changed(conversation.apply(event));
				}
			});
			subscription.done.catch(error => this.service.log.warn(`Thread ${threadId}: ${error.message}`));
		}
	}

	// --- To the page

	private post(message: object): void {
		if (this.loaded) {
			void this.webview.postMessage(message);
		} else {
			this.queue.push(message);
		}
	}

	/** Agents write faster than anyone reads, so changes are sent in batches. */
	private changed(items: 'all' | readonly string[]): void {
		if (items === 'all') {
			this.allChanged = true;
		} else {
			items.forEach(item => this.changedItems.add(item));
		}
		this.flushTimer ??= setTimeout(() => {
			this.flushTimer = undefined;
			this.flush();
		}, FLUSH_MS);
	}

	private flush(): void {
		const all = this.allChanged;
		const items = this.conversation.list.flatMap((item, order) => all || this.changedItems.has(item.id) ? [toViewItem(this.conversation, item, order)] : []);
		this.allChanged = false;
		this.changedItems.clear();
		if (this.loaded && (all || items.length)) {
			this.post({ type: 'items', all, items });
		}
		this.postState();
	}

	private postState(): void {
		if (!this.loaded) {
			return;
		}
		const { engine } = this.service;
		if (!engine) {
			this.post(this.failure ? { type: 'setup', phase: this.service.isInstalled ? 'failed' : 'install', text: this.failure }
				: { type: 'setup', phase: this.service.isInstalled ? 'working' : 'install', text: this.service.isInstalled ? 'Starting agents…' : undefined });
			return;
		}
		const thread = this.thread(engine);
		if (!thread && this.wasListed) {
			// Deleted or archived, here or in another window.
			this.threadId = undefined;
			this.watch();
		}
		this.wasListed = !!thread;
		this.onTitle(thread?.title);
		this.post({ type: 'state', state: this.state(engine, thread) });
	}

	private thread(engine = this.service.engine): ThreadShell | undefined {
		return this.threadId === undefined ? undefined : engine?.threads.get(this.threadId);
	}

	private state(engine: Engine, thread: ThreadShell | undefined): ViewState {
		const { defaults } = this.service;
		const selection = thread?.modelSelection ?? defaults.modelSelection;
		const folder = this.folder(engine, thread);
		return {
			screen: this.screen === 'chat' && !thread && !defaults.modelSelection ? 'agents' : this.screen,
			folder: folder && path.basename(folder),
			isRepository: !!folder && fs.existsSync(path.join(folder, '.git')),
			thread: thread && {
				id: thread.id, title: thread.title, running: this.conversation.activeRun !== undefined,
				place: thread.worktreePath ? thread.branch ?? path.basename(thread.worktreePath) : undefined,
				parent: thread.lineage.parentThreadId ?? undefined,
			},
			groups: this.groups(engine),
			agents: toAgentCards(engine.providers, this.setup.progress),
			composer: toComposer(engine.providers, selection, thread?.runtimeMode ?? defaults.runtimeMode, thread?.interactionMode ?? defaults.interactionMode),
		};
	}

	/** The manager lists every project; the panel stays with the open folders. */
	private groups(engine: Engine): ViewState['groups'] {
		const rows = (threads: readonly ThreadShell[]) => sortThreads(threads.map(toThread)).map((thread: Thread) => ({ id: thread.threadId, title: thread.title, phase: threadPhase(thread), updatedAt: thread.updatedAt }));
		if (!this.wide) {
			return [{ name: '', threads: rows(this.service.threadsOf()) }];
		}
		return [...engine.projects.values()]
			.map(project => ({ name: project.title, threads: rows([...engine.threads.values()].filter(thread => thread.projectId === project.id)) }))
			.filter(group => group.threads.length)
			.sort((a, b) => b.threads[0].updatedAt.localeCompare(a.threads[0].updatedAt));
	}

	private folder(engine: Engine, thread: ThreadShell | undefined): string | undefined {
		if (thread) {
			return engine.folderOf(thread);
		}
		const active = vscode.window.activeTextEditor && vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri);
		const folders = localFolders();
		return (folders.find(folder => folder === active) ?? folders[0])?.uri.fsPath;
	}

	// --- From the page

	private async onMessage(message: Message): Promise<void> {
		switch (message.type) {
			case 'ready':
				this.loaded = true;
				this.queue.splice(0).forEach(queued => this.post(queued));
				this.changed('all');
				return this.service.engine ? this.postState() : this.connect();
			case 'install':
				return this.install();
			case 'connect':
				return this.connect();
			case 'openFolder':
				return void vscode.commands.executeCommand('workbench.action.files.openFolder');
			case 'openLink':
				return void (/^(https?|mailto):/i.test(message.url) && vscode.env.openExternal(vscode.Uri.parse(message.url)));
		}
		const engine = await this.service.connect();
		switch (message.type) {
			case 'new':
				return this.open(undefined);
			case 'select':
				return this.open(message.threadId);
			case 'agents':
				return this.showAgents();
			case 'back':
				this.screen = 'chat';
				return this.postState();
			case 'refreshAgents':
				return engine.refreshProviders();
			case 'agent':
				return this.setUpAgent(engine, message.id, message.action);
			case 'pickModel':
				return this.pickModel(engine);
			case 'pickChoice':
				return this.pickChoice(engine, message.id);
			case 'pickAccess':
				return this.pickAccess(engine);
			case 'mode':
				await this.service.setDefaults({ interactionMode: message.mode });
				if (this.threadId) {
					await engine.setMode(this.threadId, message.mode);
				}
				return this.postState();
			case 'send':
				return this.send(engine, message);
			case 'mention': {
				const folder = this.folder(engine, this.thread());
				const entries = folder ? await engine.searchFiles(folder, message.query) : [];
				return this.post({ type: 'mentions', seq: message.seq, entries: entries.map(entry => entry.path) });
			}
			case 'openFile':
				return this.openFile(engine, message.path, message.line);
		}
		const { threadId } = this;
		if (!threadId) {
			return;
		}
		switch (message.type) {
			case 'stop': {
				const run = this.conversation.activeRun;
				return run && engine.stop(threadId, run.id);
			}
			case 'answer':
				return engine.answer(threadId, message.requestId, message.answers ? { answers: message.answers } : { decision: message.decision ?? 'decline' });
			case 'output': {
				const item = await engine.fullItem(threadId, message.itemId);
				const { output } = item ?? {};
				return this.post({ type: 'output', itemId: message.itemId, text: typeof output === 'string' ? output : output === undefined ? '' : JSON.stringify(output, undefined, 2) });
			}
			case 'diff':
			case 'diffAll':
			case 'undo':
			case 'implement': {
				const item = this.conversation.item(message.itemId);
				return item && this.onItem(engine, threadId, item, message.type, message.path);
			}
		}
	}

	private async onItem(engine: Engine, threadId: string, item: TurnItem, action: 'diff' | 'diffAll' | 'undo' | 'implement', file?: string): Promise<void> {
		if (action === 'implement') {
			await engine.setMode(threadId, 'default');
			await this.service.setDefaults({ interactionMode: 'default' });
			await engine.send(threadId, IMPLEMENT, { planId: item.planId });
			return;
		}
		const pair = this.conversation.checkpointPair(item.checkpointId);
		const thread = this.thread(engine);
		const folder = thread && engine.folderOf(thread);
		if (!pair || !folder) {
			return;
		}
		if (action === 'diffAll') {
			await this.files.openAll(folder, pair.before, pair.after, item.files ?? []);
		} else if (action === 'diff' && file && item.files?.some(({ path }) => path === file)) {
			await this.files.openFile(folder, pair.before, pair.after, file);
		} else if (action === 'undo') {
			if (this.conversation.activeRun) {
				throw new Error('Stop the agent first.');
			}
			if (await this.files.undo(folder, pair.before, pair.after, item.files ?? [])) {
				void vscode.window.setStatusBarMessage('$(check) The changes were undone.', 5000);
			}
		}
	}

	private async send(engine: Engine, message: Extract<Message, { type: 'send' }>): Promise<void> {
		let sent = false;
		try {
			const text = message.contexts.reduce((prompt, label) => {
				const context = this.contexts.get(label);
				return context ? codePrompt(prompt, context) : prompt;
			}, message.text.trim());
			const thread = this.thread(engine);
			if (thread) {
				await engine.send(thread.id, text, { images: message.images });
			} else {
				const folder = this.folder(engine, undefined);
				if (!folder) {
					throw new Error('Open a folder first. Agents work in a folder.');
				}
				const threadId = await this.service.startThread(folder, { text, images: message.images, worktreeBase: message.worktree ? 'HEAD' : undefined });
				if (!threadId) {
					this.showAgents();
					return;
				}
				this.open(threadId);
			}
			sent = true;
			message.contexts.forEach(label => this.contexts.delete(label));
		} finally {
			this.post({ type: 'sent', sent });
		}
	}

	private async openFile(engine: Engine, name: string, line?: number): Promise<void> {
		const folder = this.folder(engine, this.thread());
		if (!folder) {
			return;
		}
		const uri = vscode.Uri.file(path.resolve(folder, name));
		// Anything that looks like a path is a link in the page, so many are not files.
		if (await vscode.workspace.fs.stat(uri).then(stat => stat.type === vscode.FileType.File, () => false)) {
			const position = new vscode.Position(Math.max((line ?? 1) - 1, 0), 0);
			await vscode.window.showTextDocument(uri, { selection: new vscode.Range(position, position) });
		} else {
			void vscode.window.setStatusBarMessage(`${name} was not found.`, 3000);
		}
	}

	// --- Choices

	private async select(engine: Engine, modelSelection: ModelSelection): Promise<void> {
		await this.service.setDefaults({ modelSelection });
		if (this.threadId) {
			await engine.setModel(this.threadId, modelSelection);
		}
		this.postState();
	}

	private selection(engine: Engine): ModelSelection | undefined {
		return this.thread(engine)?.modelSelection ?? usableSelection(engine.providers, this.service.defaults.modelSelection);
	}

	private async pickModel(engine: Engine): Promise<void> {
		const current = this.selection(engine);
		type Item = vscode.QuickPickItem & { readonly selection?: ModelSelection };
		const ready = engine.providers.filter(provider => provider.enabled && readiness(provider) === 'ready');
		const manage: Item = { label: '$(gear) Add or manage agents…', alwaysShow: true };
		const items = ready.flatMap((provider): Item[] => [
			{ label: providerName(provider), kind: vscode.QuickPickItemKind.Separator },
			...provider.models.filter(model => !model.isLegacy || model.slug === current?.model).map(model => ({
				label: model.name,
				description: provider.instanceId === current?.instanceId && model.slug === current.model ? '$(check)' : undefined,
				selection: { instanceId: provider.instanceId, model: model.slug },
			})),
		]);
		const pick = await vscode.window.showQuickPick<Item>([...items, { label: '', kind: vscode.QuickPickItemKind.Separator }, manage], { title: 'Model', placeHolder: 'Search models' });
		if (pick === manage) {
			this.showAgents();
		} else if (pick?.selection) {
			await this.select(engine, pick.selection);
		}
	}

	private async pickChoice(engine: Engine, id: string): Promise<void> {
		const selection = this.selection(engine);
		const option = choices(findModel(engine.providers, selection)?.model).find(option => option.id === id);
		if (!selection || !option) {
			return;
		}
		const pick = await vscode.window.showQuickPick((option.options ?? []).map(({ id: value, label, isDefault }) => ({ label, description: isDefault ? 'default' : undefined, value })), { title: option.label });
		if (pick) {
			await this.select(engine, withChoice(selection, id, pick.value));
		}
	}

	private async pickAccess(engine: Engine): Promise<void> {
		const supported = findModel(engine.providers, this.selection(engine))?.provider.supportedRuntimeModes;
		const items = ACCESS.filter(({ mode }) => !supported || supported.includes(mode)).map(({ mode, label, detail }): vscode.QuickPickItem & { mode: RuntimeMode } => ({ label, detail, mode }));
		const pick = await vscode.window.showQuickPick(items, { title: 'What may the agent do without asking?' });
		if (pick) {
			await this.service.setDefaults({ runtimeMode: pick.mode });
			if (this.threadId) {
				await engine.setAccess(this.threadId, pick.mode);
			}
			this.postState();
		}
	}

	private async setUpAgent(engine: Engine, id: string, action: 'install' | 'signIn' | 'signOut'): Promise<void> {
		const provider = engine.providers.find(({ instanceId }) => instanceId === id);
		if (!provider) {
			return;
		}
		if (action === 'install') {
			await this.setup.install(engine, id);
		} else if (action === 'signIn') {
			await this.setup.signIn(engine, id, providerName(provider));
		} else {
			await engine.signOut(id);
			await engine.refreshProviders();
		}
	}

	dispose(): void {
		clearTimeout(this.flushTimer);
		this.subscription?.cancel();
		vscode.Disposable.from(...this.disposables).dispose();
	}
}
