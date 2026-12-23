import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { EngineError, HostClient } from './hostClient';
import { localFolders } from './folders';
import { latestThread, parseThreads, Thread, threadPath } from './threads';

const NO_PROJECT = /No T3 Code project matches/;
const NO_MODEL = /no default model/;
const ALREADY_EXISTS = /already exists/;

export type StartResult = { readonly kind: 'started'; readonly threadId: string } | { readonly kind: 'needsModel' };

const LAST_MODEL = 'lastModel';
type LastModel = Pick<Thread, 'providerInstanceId' | 'model' | 'updatedAt'>;

/** What the rest of the extension needs from the engine, in terms of folders and threads. */
export class AgentService implements vscode.Disposable {
	private readonly disconnected = new vscode.EventEmitter<void>();
	readonly onDidDisconnect = this.disconnected.event;
	private readonly prepared = new vscode.EventEmitter<void>();
	/** The engine runs and knows this window's folders. */
	readonly onDidPrepare = this.prepared.event;
	readonly dataDir: string;
	private readonly client: HostClient;
	private installing: Promise<void> | undefined;
	private preparing: Promise<void> | undefined;

	constructor(private readonly context: vscode.ExtensionContext, readonly log: vscode.LogOutputChannel) {
		const settings = () => vscode.workspace.getConfiguration('ycode.agents');
		context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => this.preparing = undefined));
		this.dataDir = settings().get<string>('dataDirectory') || path.join(os.homedir(), '.ycode', 'agents');
		this.client = new HostClient({
			dataDir: this.dataDir,
			launcher: context.asAbsolutePath('vendor/t3-launcher/bin/t3.mjs'),
			telemetry: settings().get('engineTelemetry', false),
			editorCommand: { electron: process.execPath, cli: path.join(vscode.env.appRoot, 'out', 'cli.js') },
		}, path.join(__dirname, 'host.js'), {
			keepRunning: () => settings().get('keepRunning', false),
			onDisconnected: () => this.onDisconnected(),
			log: message => log.info(message),
		});
	}

	get isInstalled(): boolean {
		return this.client.isInstalled;
	}

	get isConnected(): boolean {
		return this.client.current !== undefined;
	}

	install(): Promise<void> {
		return this.installing ??= Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Downloading the agent engine', cancellable: true }, (_, token) => {
			const abort = new AbortController();
			token.onCancellationRequested(() => abort.abort());
			return this.client.install(text => this.log.info(text.trim()), abort.signal);
		})).finally(() => this.installing = undefined);
	}

	/** Starts the engine if needed, adds this window's folders to it and gives its page the IDE's colours. */
	prepare(): Promise<void> {
		return this.preparing ??= (async () => {
			await this.client.connect();
			try {
				for (const folder of localFolders()) {
					await this.ensureProject(folder.uri.fsPath);
				}
				await this.applyTheme();
			} catch (error) {
				// The engine is usable without either.
				this.log.warn(`Could not prepare the workspace: ${error instanceof Error ? error.message : error}`);
			}
			this.prepared.fire();
		})().catch(error => {
			this.preparing = undefined;
			throw error;
		});
	}

	/** Applied once per version of the theme file, so a theme the user picks later stays. */
	private async applyTheme(): Promise<void> {
		const file = this.context.asAbsolutePath('media/engine-theme.json');
		const version = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
		if (this.context.globalState.get('engineTheme') !== version) {
			await this.client.run(['theme', 'set', file, '--id', 'ycode']);
			await this.context.globalState.update('engineTheme', version);
		}
	}

	private onDisconnected(): void {
		this.preparing = undefined;
		this.disconnected.fire();
	}

	async openUrl(target: string): Promise<string> {
		await this.prepare();
		return this.client.openUrl(target === '/' ? await this.homeTarget() : target);
	}

	/**
	 * The engine's own start page opens the project used last in any window, where a prompt would
	 * change the wrong folder. The latest thread of this window's folders keeps it here.
	 */
	private async homeTarget(): Promise<string> {
		try {
			const threads = (await Promise.all(localFolders().map(folder => this.listThreads(folder.uri.fsPath)))).flat();
			const latest = latestThread(threads);
			return latest ? await this.threadUrl(latest.threadId) : '/';
		} catch (error) {
			this.log.warn(`Could not find the latest thread: ${error instanceof Error ? error.message : error}`);
			return '/';
		}
	}

	async threadUrl(threadId: string): Promise<string> {
		return threadPath((await this.client.connect()).environmentId, threadId);
	}

	/** Makes the folder known to the engine, which lists projects rather than arbitrary folders. */
	async ensureProject(folder: string): Promise<void> {
		try {
			await this.client.run(['project', 'add', folder]);
			this.log.info(`Added project ${folder}`);
		} catch (error) {
			if (!(error instanceof EngineError) || !ALREADY_EXISTS.test(error.message)) {
				throw error;
			}
		}
	}

	async listThreads(folder: string): Promise<Thread[]> {
		try {
			const threads = parseThreads(await this.client.run(['thread', 'list', '--project', folder, '--json']));
			await this.rememberModel(threads);
			return threads;
		} catch (error) {
			if (error instanceof EngineError && NO_PROJECT.test(error.message)) {
				return [];
			}
			throw error;
		}
	}

	/** Kept across folders and windows, so that the first task in a new folder does not have to ask. */
	private async rememberModel(threads: readonly Thread[]): Promise<void> {
		const known = this.context.globalState.get<LastModel>(LAST_MODEL);
		const newest = threads.reduce<LastModel | undefined>((last, thread) => !last || thread.updatedAt > last.updatedAt ? thread : last, known);
		if (newest && newest !== known) {
			const { providerInstanceId, model, updatedAt } = newest;
			await this.context.globalState.update(LAST_MODEL, { providerInstanceId, model, updatedAt });
		}
	}

	async startThread(folder: string, prompt: string, options: { title?: string; worktreeBase?: string } = {}): Promise<StartResult> {
		await this.ensureProject(folder);
		const args = ['thread', 'start', folder, '-', '--json'];
		// Without a title of ours the first line would be used, which is only right for typed tasks.
		args.push(...options.title ? ['--title', options.title] : ['--generate-title']);
		if (options.worktreeBase) {
			args.push('--worktree', options.worktreeBase);
		}
		const run = async (model: string[]) => JSON.parse(await this.client.run([...args, ...model], prompt)).threadId as string;
		try {
			return { kind: 'started', threadId: await run([]) };
		} catch (error) {
			if (!(error instanceof EngineError) || !NO_MODEL.test(error.message)) {
				throw error;
			}
		}
		// Without a default model, carry on with the one used last: here if possible, else in any folder.
		const last = latestThread(await this.listThreads(folder)) ?? this.context.globalState.get<LastModel>(LAST_MODEL);
		return last ? { kind: 'started', threadId: await run(['--provider', last.providerInstanceId, '--model', last.model]) } : { kind: 'needsModel' };
	}

	async sendToThread(threadId: string, prompt: string): Promise<void> {
		await this.client.run(['thread', 'send', threadId, '-', '--json'], prompt);
	}

	async stop(): Promise<void> {
		await this.client.stop();
		this.onDisconnected();
	}

	dispose(): void {
		this.client.dispose();
		this.disconnected.dispose();
		this.prepared.dispose();
	}
}
