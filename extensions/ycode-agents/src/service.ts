import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Engine, NewThread } from './engine/engine';
import { RpcClient } from './engine/rpc';
import { usableSelection } from './engine/providers';
import { InteractionMode, ModelSelection, Project, RuntimeMode, ThreadShell } from './engine/wire';
import { localFolders } from './folders';
import { HostClient } from './hostClient';
import { threadPhase, toThread } from './threads';

/** How the next conversation starts: whatever was used last. */
export interface Defaults {
	readonly modelSelection?: ModelSelection;
	readonly runtimeMode: RuntimeMode;
	readonly interactionMode: InteractionMode;
}

const DEFAULTS = 'chatDefaults';

/** The agents of this window: installs and starts the engine, and keeps a connection to it. */
export class AgentService implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<'threads' | 'providers' | 'connection'>();
	readonly onDidChange = this.changed.event;
	readonly dataDir: string;
	private readonly client: HostClient;
	private installing: Promise<void> | undefined;
	private connecting: Promise<Engine> | undefined;
	private current: Engine | undefined;

	constructor(private readonly context: vscode.ExtensionContext, readonly log: vscode.LogOutputChannel) {
		const settings = () => vscode.workspace.getConfiguration('ycode.agents');
		this.dataDir = settings().get<string>('dataDirectory') || path.join(os.homedir(), '.ycode', 'agents');
		this.client = new HostClient({
			dataDir: this.dataDir,
			launcher: context.asAbsolutePath('vendor/t3-launcher/bin/t3.mjs'),
			telemetry: settings().get('engineTelemetry', false),
			editorCommand: { electron: process.execPath, cli: path.join(vscode.env.appRoot, 'out', 'cli.js') },
		}, path.join(__dirname, 'host.js'), {
			keepRunning: () => settings().get('keepRunning', false),
			onDisconnected: () => this.current?.close(),
			log: message => log.info(message),
		});
		void this.client.followVpn();
	}

	get isInstalled(): boolean {
		return this.client.isInstalled;
	}

	/** The connection, if there is one now. */
	get engine(): Engine | undefined {
		return this.current;
	}

	install(onOutput: (text: string) => void = () => { }): Promise<void> {
		return this.installing ??= Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Setting up agents', cancellable: true }, (_, token) => {
			const abort = new AbortController();
			token.onCancellationRequested(() => abort.abort());
			return this.client.install(text => {
				this.log.info(text.trim());
				onOutput(text);
			}, abort.signal);
		})).finally(() => this.installing = undefined);
	}

	/** Starts the engine if needed and connects to it. */
	connect(): Promise<Engine> {
		return this.connecting ??= (async () => {
			const socket = await this.client.openSocket();
			const rpc = new RpcClient(socket as never, () => {
				this.current = this.connecting = undefined;
				this.changed.fire('connection');
			});
			const engine = await Engine.open(rpc, what => this.current && this.changed.fire(what));
			this.current = engine;
			this.changed.fire('connection');
			return engine;
		})().catch(error => {
			this.connecting = undefined;
			throw error;
		});
	}

	/** Agents of any window that are in the middle of something. */
	get runningCount(): number {
		return [...this.current?.threads.values() ?? []].filter(thread => threadPhase(toThread(thread)) === 'running').length;
	}

	// --- Folders

	projectOf(folder: string): Project | undefined {
		const wanted = comparable(folder);
		return [...this.current?.projects.values() ?? []].find(project => comparable(project.workspaceRoot) === wanted);
	}

	/** The engine only works in folders it knows. */
	async ensureProject(folder: string): Promise<Project> {
		const engine = await this.connect();
		return this.projectOf(folder) ?? engine.addProject(folder);
	}

	/** Conversations of the open folders, or of one of them. */
	threadsOf(folder?: string): ThreadShell[] {
		const projects = new Set((folder ? [folder] : localFolders().map(({ uri }) => uri.fsPath)).map(path => this.projectOf(path)?.id));
		return [...this.current?.threads.values() ?? []].filter(thread => projects.has(thread.projectId));
	}

	// --- Defaults

	get defaults(): Defaults {
		const saved = this.context.globalState.get<Partial<Defaults>>(DEFAULTS);
		return {
			runtimeMode: saved?.runtimeMode ?? 'auto-accept-edits',
			interactionMode: saved?.interactionMode ?? 'default',
			modelSelection: usableSelection(this.current?.providers ?? [], saved?.modelSelection),
		};
	}

	async setDefaults(change: Partial<Defaults>): Promise<void> {
		await this.context.globalState.update(DEFAULTS, { ...this.context.globalState.get<Partial<Defaults>>(DEFAULTS), ...change });
	}

	/** Returns the new thread, or undefined while no agent is ready to use. */
	async startThread(folder: string, thread: Pick<NewThread, 'text' | 'title' | 'images' | 'worktreeBase'>): Promise<string | undefined> {
		const project = await this.ensureProject(folder);
		const { modelSelection, runtimeMode, interactionMode } = this.defaults;
		return modelSelection && this.current?.startThread({ ...thread, projectId: project.id, modelSelection, runtimeMode, interactionMode });
	}

	// --- The engine's own page, for settings that have no place in the IDE yet

	async openPage(target: string): Promise<string> {
		const file = this.context.asAbsolutePath('media/engine-theme.json');
		const version = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
		// Once per version of the file, so that a theme the user picks there stays.
		if (this.context.globalState.get('engineTheme') !== version) {
			await this.client.run(['theme', 'set', file, '--id', 'ycode']);
			await this.context.globalState.update('engineTheme', version);
		}
		return this.client.openUrl(target);
	}

	async stop(): Promise<void> {
		await this.client.stop();
		this.current?.close();
	}

	dispose(): void {
		this.current?.close();
		this.client.dispose();
		this.changed.dispose();
	}
}

function comparable(folder: string): string {
	let real = path.resolve(folder);
	try {
		real = fs.realpathSync.native(real);
	} catch {
		// A folder that is gone is still known by its name.
	}
	return process.platform === 'linux' ? real : real.toLowerCase();
}
