/**
 * The agent host: one background process per user that owns the engine and the proxy in front of it.
 * Every window holds a connection ("lease") to it, so agents survive closing or reloading any one
 * window, and the engine stops shortly after the last window goes away or crashes.
 *
 * Started by `HostClient` with the configuration in YCODE_HOST_CONFIG.
 */
import { ChildProcess, execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { engineEnv, engineExecutable, hostLockPath, hostStatePath, vpnProxy } from './paths';
import { HostConfig, HostState } from './protocol';
import { AgentProxy } from './proxy';

const IDLE_SHUTDOWN_MS = 20_000;
const ENGINE_START_TIMEOUT_MS = 60_000;
const ENGINE_STOP_TIMEOUT_MS = 8_000;

const config: HostConfig = JSON.parse(process.env['YCODE_HOST_CONFIG'] ?? '');
delete process.env['YCODE_HOST_CONFIG'];

function log(message: string): void {
	console.log(`${new Date().toISOString()} ${message}`);
}

/** Resolves to `preferred` when it is free. Stable ports keep the page's saved preferences and sign-in. */
async function freePort(preferred?: number): Promise<number> {
	const probe = (port: number) => new Promise<number | undefined>(resolve => {
		const server = net.createServer();
		server.once('error', () => resolve(undefined));
		server.listen(port, '127.0.0.1', () => {
			const { port: bound } = server.address() as net.AddressInfo;
			server.close(() => resolve(bound));
		});
	});
	return (preferred && await probe(preferred)) || (await probe(0))!;
}

function readPorts(): { proxyPort?: number; enginePort?: number } {
	try {
		return JSON.parse(fs.readFileSync(path.join(config.dataDir, 'ports.json'), 'utf8'));
	} catch {
		return {};
	}
}

/**
 * The engine looks for a `code` command to implement "open in editor". This puts one that opens
 * this IDE ahead of any other on the engine's PATH.
 */
function writeEditorShim(): string | undefined {
	if (!config.editorCommand) {
		return undefined;
	}
	const { electron, cli } = config.editorCommand;
	const dir = path.join(config.dataDir, 'bin');
	fs.mkdirSync(dir, { recursive: true });
	if (process.platform === 'win32') {
		fs.writeFileSync(path.join(dir, 'code.cmd'), `@echo off\r\nsetlocal\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${electron}" "${cli}" %*\r\n`);
	} else {
		const quote = (value: string) => `'${value.replaceAll('\'', `'\\''`)}'`;
		fs.writeFileSync(path.join(dir, 'code'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quote(electron)} ${quote(cli)} "$@"\n`, { mode: 0o755 });
	}
	return dir;
}

class Host {
	private engine: ChildProcess | undefined;
	private proxy: AgentProxy | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	private stopping = false;
	private readonly env = engineEnv(process.env, config, writeEditorShim());

	async start(): Promise<void> {
		const ports = readPorts();
		const enginePort = await freePort(ports.enginePort);
		await this.startEngine(enginePort);

		const secret = crypto.randomBytes(32).toString('base64url');
		const proxy = this.proxy = new AgentProxy({
			enginePort,
			secret,
			issueCredential: () => this.issueCredential(),
			onLeasesChanged: (count, keepRunning) => this.onLeasesChanged(count, keepRunning),
			onStopRequested: () => void this.stop('stop requested'),
		});
		const proxyPort = await freePort(ports.proxyPort);
		await new Promise<void>((resolve, reject) => {
			proxy.server.once('error', reject);
			proxy.server.listen(proxyPort, '127.0.0.1', resolve);
		});
		fs.writeFileSync(path.join(config.dataDir, 'ports.json'), JSON.stringify({ proxyPort, enginePort }));

		const environmentId = fs.readFileSync(path.join(config.dataDir, 'userdata', 'environment-id'), 'utf8').trim();
		const state: HostState = { pid: process.pid, proxyPort, enginePort, secret, environmentId, vpn: vpnProxy() };
		const file = hostStatePath(config.dataDir);
		fs.rmSync(file, { force: true });
		fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 });
		fs.renameSync(`${file}.tmp`, file);
		log(`ready: proxy ${proxyPort}, engine ${enginePort}`);
		this.onLeasesChanged(0, false);
	}

	private async startEngine(port: number): Promise<void> {
		const engine = this.engine = spawn(engineExecutable(config), ['serve', '--host', '127.0.0.1', '--port', String(port), '--base-dir', config.dataDir], {
			env: this.env,
			cwd: config.dataDir,
			stdio: ['ignore', 'ignore', 'inherit'],
			windowsHide: true,
		});
		let failure: string | undefined;
		engine.once('error', error => failure = error.message);
		engine.once('exit', (code, signal) => {
			failure ??= `The agent engine exited (${signal ?? code}).`;
			if (!this.stopping && this.proxy) {
				log(failure);
				void this.stop('engine exited');
			}
		});
		const deadline = Date.now() + ENGINE_START_TIMEOUT_MS;
		while (!failure && Date.now() < deadline) {
			try {
				const reply = await fetch(`http://127.0.0.1:${port}/api/auth/session`, { signal: AbortSignal.timeout(2_000) });
				if (reply.ok) {
					return;
				}
			} catch {
				// Not listening yet.
			}
			await new Promise(resolve => setTimeout(resolve, 150));
		}
		throw new Error(failure ?? 'The agent engine did not start in time.');
	}

	private issueCredential(): Promise<string> {
		return new Promise((resolve, reject) => {
			execFile(engineExecutable(config), ['auth', 'pairing', 'create', '--json', '--ttl', '1m', '--label', 'YCode', '--base-dir', config.dataDir], { env: this.env, timeout: 20_000, windowsHide: true }, (error, stdout) => {
				if (error) {
					// The output may hold a credential, so only the failure itself is reported.
					reject(new Error('The agent engine did not issue a sign-in.'));
					return;
				}
				resolve(JSON.parse(stdout).credential);
			});
		});
	}

	private onLeasesChanged(count: number, keepRunning: boolean): void {
		clearTimeout(this.idleTimer);
		if (count === 0 && !keepRunning) {
			this.idleTimer = setTimeout(() => void this.stop('no windows left'), IDLE_SHUTDOWN_MS);
		}
	}

	async stop(reason: string, exitCode = 0): Promise<void> {
		if (this.stopping) {
			return;
		}
		this.stopping = true;
		log(`stopping: ${reason}`);
		fs.rmSync(hostStatePath(config.dataDir), { force: true });
		this.proxy?.server.close();
		this.proxy?.server.closeAllConnections();
		const engine = this.engine;
		if (engine?.pid && engine.exitCode === null && engine.signalCode === null) {
			await new Promise<void>(resolve => {
				const force = setTimeout(() => { engine.kill('SIGKILL'); resolve(); }, ENGINE_STOP_TIMEOUT_MS);
				engine.once('exit', () => { clearTimeout(force); resolve(); });
				engine.kill('SIGTERM');
			});
		}
		fs.rmSync(hostLockPath(config.dataDir), { force: true });
		process.exit(exitCode);
	}
}

const host = new Host();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
	process.on(signal, () => void host.stop(signal));
}
host.start().catch(error => {
	console.error(`error: ${error instanceof Error ? error.message : error}`);
	void host.stop('failed to start', 1);
});
