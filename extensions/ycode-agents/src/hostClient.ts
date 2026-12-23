import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { engineEnv, engineExecutable, hostLockPath, hostLogPath, hostStatePath, isEngineInstalled, vpnProxy } from './paths';
import { CONTROL_PREFIX, HostConfig, HostState, SECRET_HEADER } from './protocol';

const START_TIMEOUT_MS = 90_000;
/** Of the engine version that the launcher is pinned to. */
const PROTOCOL_VERSION = 2;

export class EngineError extends Error {
	constructor(message: string, readonly stderr = '') {
		super(message);
	}
}

/** This window's connection to the shared agent host. */
export class HostClient {
	private state: HostState | undefined;
	private starting: Promise<HostState> | undefined;
	private lease: http.ClientRequest | undefined;

	constructor(
		private readonly config: HostConfig,
		private readonly hostScript: string,
		private readonly options: { keepRunning(): boolean; onDisconnected(): void; log(message: string): void },
	) { }

	get isInstalled(): boolean {
		return isEngineInstalled(this.config);
	}

	get current(): HostState | undefined {
		return this.state;
	}

	/** Downloads the engine release the bundled launcher is pinned to, and checks its published checksum. */
	install(onOutput: (text: string) => void, signal: AbortSignal): Promise<void> {
		fs.mkdirSync(this.config.dataDir, { recursive: true, mode: 0o700 });
		return new Promise((resolve, reject) => {
			const child = spawn(process.execPath, [this.config.launcher, '--version'], {
				env: { ...engineEnv(process.env, this.config), ELECTRON_RUN_AS_NODE: '1' },
				stdio: ['ignore', 'pipe', 'pipe'],
				windowsHide: true,
				signal,
			});
			let output = '';
			const collect = (chunk: Buffer) => { output += chunk; onOutput(String(chunk)); };
			child.stdout.on('data', collect);
			child.stderr.on('data', collect);
			child.once('error', reject);
			child.once('exit', code => code === 0 && this.isInstalled
				? resolve()
				: reject(new EngineError(output.trim() || `The download stopped (${code}).`)));
		});
	}

	/** Connects to the running host, or starts one. */
	connect(): Promise<HostState> {
		if (this.state) {
			return Promise.resolve(this.state);
		}
		return this.starting ??= this.doConnect().finally(() => this.starting = undefined);
	}

	private async doConnect(): Promise<HostState> {
		const state = await this.findRunning() ?? await this.launch();
		this.state = state;
		this.holdLease(state);
		return state;
	}

	private async findRunning(): Promise<HostState | undefined> {
		try {
			const state: HostState = JSON.parse(fs.readFileSync(hostStatePath(this.config.dataDir), 'utf8'));
			if (await this.request(state, 'ping') !== 'ok') {
				return undefined;
			}
			if (state.vpn !== vpnProxy()) {
				this.options.log('The VPN was turned on or off, so the agent host starts again');
				await this.stopHost(state);
				return undefined;
			}
			return state;
		} catch {
			return undefined;
		}
	}

	/** Agents must not go on without a VPN that is on now, or with one that is gone. */
	async followVpn(): Promise<void> {
		await this.findRunning();
	}

	private async launch(): Promise<HostState> {
		const { dataDir } = this.config;
		fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
		let exited: number | undefined;
		let launched = false;
		const deadline = Date.now() + START_TIMEOUT_MS;
		while (Date.now() < deadline && exited === undefined) {
			const state = await this.findRunning();
			if (state) {
				return state;
			}
			// Tried every round: another window's host may be shutting down and about to let go.
			if (!launched && this.takeLock()) {
				launched = true;
				this.spawnHost(code => exited = code);
			}
			await new Promise(resolve => setTimeout(resolve, 200));
		}
		if (exited !== undefined) {
			fs.rmSync(hostLockPath(dataDir), { force: true });
		}
		const lastError = fs.existsSync(hostLogPath(dataDir)) ? fs.readFileSync(hostLogPath(dataDir), 'utf8').match(/^error: (.*)$/m)?.[1] : undefined;
		throw new EngineError(lastError ?? 'The agent host did not start.');
	}

	private spawnHost(onExit: (code: number) => void): void {
		const { dataDir } = this.config;
		const logFile = fs.openSync(hostLogPath(dataDir), 'w', 0o600);
		const child = spawn(process.execPath, [this.hostScript], {
			detached: true,
			windowsHide: true,
			cwd: dataDir,
			stdio: ['ignore', logFile, logFile],
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', YCODE_HOST_CONFIG: JSON.stringify(this.config) },
		});
		fs.closeSync(logFile);
		child.once('error', () => onExit(-1));
		child.once('exit', code => onExit(code ?? -1));
		if (child.pid) {
			fs.writeFileSync(hostLockPath(dataDir), String(child.pid));
		}
		child.unref();
		this.options.log(`Started agent host ${child.pid}`);
	}

	/** Two windows opened together must not start two hosts. A lock left by a crashed host is taken over. */
	private takeLock(): boolean {
		const lock = hostLockPath(this.config.dataDir);
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
					throw error;
				}
			}
			if (isAlive(Number(fs.readFileSync(lock, 'utf8')))) {
				return false;
			}
			fs.rmSync(lock, { force: true });
		}
		return false;
	}

	private holdLease(state: HostState): void {
		const lease = this.lease = http.get(this.controlUrl(state, `lease?keep=${this.options.keepRunning() ? 1 : 0}`), { headers: { [SECRET_HEADER]: state.secret } }, res => {
			res.resume();
			res.on('close', ended);
		});
		const ended = () => {
			if (this.lease === lease) {
				this.lease = undefined;
				this.state = undefined;
				this.options.onDisconnected();
			}
		};
		lease.on('error', ended);
	}

	/** A one-time address that signs a frame in and shows `to`. */
	async openUrl(to: string): Promise<string> {
		const state = await this.connect();
		const ticket = await this.request(state, `ticket?to=${encodeURIComponent(to)}`);
		return `${this.origin(state)}${CONTROL_PREFIX}/open?ticket=${encodeURIComponent(ticket)}`;
	}

	/** Opens the engine's own protocol; the ticket and the secret keep other programs out. */
	async openSocket(): Promise<WebSocket> {
		const state = await this.connect();
		const ticket = await this.request(state, 'socket');
		const url = `ws://127.0.0.1:${state.proxyPort}/ws?orchestrationProtocol=${PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`;
		// Node accepts headers here; the DOM type does not know them.
		const socket: WebSocket = new (WebSocket as unknown as new (url: string, options: object) => WebSocket)(url, { headers: { [SECRET_HEADER]: state.secret } });
		await new Promise<void>((resolve, reject) => {
			socket.onopen = () => resolve();
			socket.onerror = () => reject(new EngineError('Could not connect to the agent engine.'));
		});
		return socket;
	}

	origin(state: HostState): string {
		return `http://127.0.0.1:${state.proxyPort}`;
	}

	async stop(): Promise<void> {
		const state = this.state ?? await this.findRunning();
		this.dispose();
		if (state) {
			await this.stopHost(state);
		}
	}

	private async stopHost(state: HostState): Promise<void> {
		await this.request(state, 'stop');
		for (let i = 0; i < 50 && isAlive(state.pid); i++) {
			await new Promise(resolve => setTimeout(resolve, 200));
		}
	}

	/** Lets go of the host, which stops by itself once no window needs it. */
	dispose(): void {
		const lease = this.lease;
		this.lease = undefined;
		this.state = undefined;
		lease?.destroy();
	}

	/** Runs an engine command and returns what it printed. */
	async run(args: string[], input?: string): Promise<string> {
		await this.connect();
		return new Promise((resolve, reject) => {
			const child = execFile(engineExecutable(this.config), [...args, '--base-dir', this.config.dataDir], {
				env: engineEnv(process.env, this.config),
				maxBuffer: 32 * 1024 * 1024,
				timeout: 60_000,
				windowsHide: true,
			}, (error, stdout, stderr) => error ? reject(new EngineError(firstLine(stderr) || error.message, stderr)) : resolve(stdout));
			child.stdin?.on('error', () => { /* it exited without reading */ });
			child.stdin?.end(input ?? '');
		});
	}

	private controlUrl(state: HostState, action: string): string {
		return `${this.origin(state)}${CONTROL_PREFIX}/${action}`;
	}

	private async request(state: HostState, action: string): Promise<string> {
		const reply = await fetch(this.controlUrl(state, action), { headers: { [SECRET_HEADER]: state.secret }, signal: AbortSignal.timeout(25_000) });
		if (!reply.ok) {
			throw new EngineError(`The agent host answered HTTP ${reply.status}.`);
		}
		return reply.text();
	}
}

/** Drops the log prefix and stack that the engine prints around a failure. */
export function firstLine(stderr: string): string {
	const line = stderr.split('\n').find(candidate => candidate.trim() !== '') ?? '';
	return line.replace(/^\[[\d:.]+\] \w+ \(#\d+\): /, '').replace(/^\w+Error: /, '').trim();
}

function isAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}
