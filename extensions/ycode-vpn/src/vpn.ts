import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { fileName, parseConfig, Server } from './config';

/** From the main process: how to reach the helper, or why it does not run. */
interface Active {
	readonly proxy?: string;
	readonly control?: string;
	readonly token?: string;
	readonly error?: string;
}

export interface Status {
	readonly state: 'off' | 'connecting' | 'connected';
	readonly server?: string;
	readonly error?: string;
	readonly endpoint?: string;
	readonly connectedAt?: string;
	readonly lastHandshake?: string;
	readonly rxBytes?: number;
	readonly txBytes?: number;
	readonly ip?: string;
	readonly country?: string;
}

const POLL_MS = 1_000;
const VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];

/** The user's configurations and the state of the connection. The connection itself belongs to the main process. */
export class Vpn implements vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChange = this.changed.event;
	private readonly directory: string;
	private readonly timer: NodeJS.Timeout;
	private polling = false;
	private last = '';
	private restarting = false;
	status: Status = { state: 'off' };

	constructor(private readonly context: vscode.ExtensionContext) {
		this.directory = context.globalStorageUri.fsPath;
		fs.mkdirSync(path.join(this.directory, 'configs'), { recursive: true, mode: 0o700 });
		this.setTerminalEnvironment();
		this.timer = setInterval(() => void this.poll(), POLL_MS);
		void this.poll();
	}

	get isEnabled(): boolean {
		return vscode.workspace.getConfiguration('ycode.vpn').get('enabled', false);
	}

	// --- Configurations

	get servers(): Server[] {
		return this.files().flatMap(file => {
			try {
				return [parseConfig(fs.readFileSync(this.path(file), 'utf8'), file)];
			} catch {
				return [];
			}
		});
	}

	get selected(): string | undefined {
		const { servers } = this;
		const chosen = this.read('selected');
		return (servers.find(({ file }) => file === chosen) ?? servers[0])?.file;
	}

	private files(): string[] {
		return fs.readdirSync(path.join(this.directory, 'configs')).filter(file => file.endsWith('.conf')).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	}

	private path(file: string): string {
		return path.join(this.directory, 'configs', path.basename(file));
	}

	private read(file: string): string | undefined {
		try {
			return fs.readFileSync(path.join(this.directory, file), 'utf8').trim();
		} catch {
			return undefined;
		}
	}

	/** Keeps a copy, which only the user can read, because it holds the private key. */
	async add(name: string, text: string): Promise<Server> {
		const same = this.files().find(file => fs.readFileSync(this.path(file), 'utf8') === text);
		const file = same ?? fileName(name, this.files());
		const server = parseConfig(text, file);
		fs.writeFileSync(this.path(file), text, { mode: 0o600 });
		if (!this.read('selected')) {
			this.select(file);
		}
		this.changed.fire();
		return server;
	}

	async remove(file: string): Promise<void> {
		const inUse = this.selected === file;
		fs.rmSync(this.path(file), { force: true });
		if (inUse) {
			this.select(this.servers[0]?.file ?? '');
			if (this.isEnabled) {
				await (this.selected ? this.reconnect() : this.setEnabled(false));
			}
		}
		this.changed.fire();
	}

	private select(file: string): void {
		fs.writeFileSync(path.join(this.directory, 'selected'), file, { mode: 0o600 });
	}

	// --- Connection

	async use(file: string): Promise<void> {
		this.select(file);
		if (this.isEnabled) {
			this.status = { state: 'connecting', server: file };
			await this.reconnect();
		}
		this.changed.fire();
	}

	async setEnabled(on: boolean): Promise<void> {
		if (on) {
			const { selected } = this;
			if (!selected) {
				throw new Error('Add a WireGuard configuration file first.');
			}
			this.select(selected);
		}
		await vscode.workspace.getConfiguration('ycode.vpn').update('enabled', on, vscode.ConfigurationTarget.Global);
	}

	private get active(): Active | undefined {
		try {
			return JSON.parse(this.read('active.json') ?? '');
		} catch {
			return undefined;
		}
	}

	private async request(method: string, action: string): Promise<Response> {
		const { active } = this;
		return fetch(`${active?.control}/${action}`, { method, headers: { 'X-Ycode-Token': active?.token ?? '' }, signal: AbortSignal.timeout(5_000) });
	}

	private async reconnect(): Promise<void> {
		if (this.active?.control) {
			await this.request('POST', 'reconnect');
		}
	}

	private async poll(): Promise<void> {
		if (this.polling || this.restarting) {
			return;
		}
		this.polling = true;
		try {
			const { active } = this;
			this.status = !this.isEnabled ? { state: 'off' }
				: active?.control ? await (await this.request('GET', 'status')).json() as Status
					: { state: 'connecting', error: active?.error };
			await this.followProxy(active);
		} catch (error) {
			this.status = { state: 'connecting', error: error instanceof Error ? error.message : String(error) };
		} finally {
			this.polling = false;
		}
		const now = JSON.stringify(this.status);
		if (now !== this.last) {
			this.last = now;
			this.changed.fire();
		}
	}

	/** Extensions get their proxy when they start. Starting them again also ends connections made without the VPN, or with it. */
	private async followProxy(active: Active | undefined): Promise<void> {
		const settled = this.isEnabled ? !!active?.proxy : active === undefined;
		if (!settled || active?.proxy === process.env['YCODE_VPN_PROXY']) {
			return;
		}
		// Once for each change: something that keeps the variable from arriving must not cause a loop.
		const target = active?.proxy ?? '';
		if (this.context.workspaceState.get('restartedFor') === target) {
			return;
		}
		this.restarting = true;
		await this.context.workspaceState.update('restartedFor', target);
		await vscode.commands.executeCommand('workbench.action.restartExtensionHost');
	}

	/** Terminals start with the environment of the login shell, so they are told separately. */
	private setTerminalEnvironment(): void {
		const { environmentVariableCollection: collection } = this.context;
		collection.clear();
		collection.persistent = false;
		collection.description = 'Sends terminals through the VPN.';
		const { env } = process;
		if (env['YCODE_VPN_PROXY']) {
			for (const name of [...VARIABLES, ...VARIABLES.map(name => name.toLowerCase()), 'NODE_USE_ENV_PROXY']) {
				collection.replace(name, env[name] ?? '');
			}
			void this.context.workspaceState.update('restartedFor', env['YCODE_VPN_PROXY']);
		} else {
			void this.context.workspaceState.update('restartedFor', '');
		}
	}

	dispose(): void {
		clearInterval(this.timer);
		this.changed.dispose();
	}
}
