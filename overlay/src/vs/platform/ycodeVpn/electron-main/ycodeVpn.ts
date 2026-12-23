/*---------------------------------------------------------------------------------------------
 *  Copyright (c) YCode contributors. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { app, session, Session, webContents, WebContents } from 'electron';
import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import * as fs from 'fs';
import { createInterface } from 'readline';
import { join } from '../../../base/common/path.js';
import { isWindows } from '../../../base/common/platform.js';
import { IConfigurationService } from '../../configuration/common/configuration.js';
import { ILogService } from '../../log/common/log.js';

/** Nothing listens there, so nothing gets out while the tunnel's proxy is not running yet. */
const BLOCKED = 'http://127.0.0.1:9';
const START_TIMEOUT_MS = 10_000;
const RESTART_DELAY_MS = 1_000;

let proxy: string | undefined;
let bypass: readonly string[] = [];
const VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];

/** From the `http.proxy` setting, for while the VPN is off. */
let userProxy: { readonly session: Session; readonly config: Electron.ProxyConfig } | undefined;

/** The window code applies the user's own proxy through this, so that it cannot replace the VPN. */
export function applyUserProxy(session: Session, config: Electron.ProxyConfig): void {
	userProxy = { session, config };
	if (!proxy) {
		void session.setProxy(config);
		void app.setProxy(config);
	}
}

/** For every process that YCode starts. `YCODE_VPN_PROXY` also outranks the user's proxy settings. */
export function vpnEnvironment(): { [key: string]: string } {
	if (!proxy) {
		return {};
	}
	const env: { [key: string]: string } = { YCODE_VPN_PROXY: proxy, NODE_USE_ENV_PROXY: '1' };
	for (const name of VARIABLES) {
		env[name] = env[name.toLowerCase()] = name === 'NO_PROXY' ? bypass.join(',') : proxy;
	}
	return env;
}

/**
 * Runs WireGuard in a helper process and sends all of YCode's traffic through it: windows, webviews, extensions,
 * terminals and agents. If the helper or the tunnel fails, connections fail too; they never go around it.
 */
export class YCodeVpn {
	private readonly sessions = new Set<Session>();
	private readonly originalEnv = Object.fromEntries(Object.keys(process.env).map(key => [key, process.env[key]]));
	private helper: ChildProcessWithoutNullStreams | undefined;
	private wanted = false;
	private queue = Promise.resolve();

	constructor(
		private readonly directory: string,
		private readonly appRoot: string,
		private readonly configurationService: IConfigurationService,
		private readonly logService: ILogService,
	) {
		this.publish(undefined);
		app.on('session-created', created => this.addSession(created));
		this.addSession(session.defaultSession);
		app.on('web-contents-created', (_, contents) => this.guardWebRtc(contents));
		configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('ycode.vpn')) {
				this.update();
			}
		});
	}

	/** Resolves when it is safe to open connections. */
	update(): Promise<void> {
		return this.queue = this.queue.then(() => this.doUpdate()).catch(error => this.logService.error('VPN:', error));
	}

	private async doUpdate(): Promise<void> {
		const wanted = this.configurationService.getValue<boolean>('ycode.vpn.enabled') === true;
		const rules = this.configurationService.getValue<unknown>('ycode.vpn.bypass');
		const extra = Array.isArray(rules) ? rules.filter((rule): rule is string => typeof rule === 'string' && /^[\w.*:/-]+$/.test(rule)) : [];
		const nextBypass = ['localhost', '127.0.0.1', '::1', ...extra];
		const bypassChanged = nextBypass.join() !== bypass.join();
		bypass = nextBypass;
		if (wanted === this.wanted) {
			if (wanted && bypassChanged && proxy) {
				await this.route(proxy);
			}
			return;
		}
		this.wanted = wanted;
		if (wanted) {
			await this.route(BLOCKED);
			await this.startHelper();
		} else {
			this.stopHelper();
			this.publish(undefined);
			await this.route(undefined);
		}
	}

	private async startHelper(): Promise<void> {
		fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
		const executable = join(this.appRoot, 'extensions', 'ycode-vpn', 'bin', isWindows ? 'ycode-vpn.exe' : 'ycode-vpn');
		// It ends when its standard input closes, which happens even if YCode crashes.
		const helper = this.helper = spawn(executable, ['-dir', this.directory], { windowsHide: true });
		helper.stdin.on('error', () => { /* it ended */ });
		createInterface({ input: helper.stderr }).on('line', line => this.logService.info('VPN:', line));
		const ended = new Promise<string>(resolve => {
			helper.once('error', error => resolve(error.message));
			helper.once('exit', code => resolve(`The VPN helper stopped (${code}).`));
		});
		void ended.then(reason => this.onHelperEnded(helper, reason));
		const line = await Promise.race([
			new Promise<string>(resolve => createInterface({ input: helper.stdout }).once('line', resolve)),
			ended.then(() => undefined),
			new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), START_TIMEOUT_MS)),
		]);
		if (line && this.helper === helper) {
			const info: { proxy: string } = JSON.parse(line);
			await this.route(info.proxy);
			this.publish(info);
		} else {
			helper.kill();
		}
	}

	private onHelperEnded(helper: ChildProcessWithoutNullStreams, reason: string): void {
		if (this.helper !== helper) {
			return;
		}
		this.logService.error('VPN:', reason);
		this.helper = undefined;
		this.publish({ error: reason });
		setTimeout(() => {
			this.queue = this.queue.then(async () => {
				if (this.wanted && !this.helper) {
					await this.startHelper();
				}
			}).catch(error => this.logService.error('VPN:', error));
		}, RESTART_DELAY_MS);
	}

	private stopHelper(): void {
		const { helper } = this;
		this.helper = undefined;
		helper?.stdin.end();
		helper?.kill();
	}

	/** Tells the VPN extension how to reach the helper. */
	private publish(info: object | undefined): void {
		const file = join(this.directory, 'active.json');
		if (info) {
			fs.writeFileSync(`${file}.new`, JSON.stringify(info), { mode: 0o600 });
			fs.renameSync(`${file}.new`, file);
		} else {
			// Also one that a crash left behind.
			fs.rmSync(file, { force: true });
		}
	}

	/** Undefined goes back to the settings of the system. */
	private async route(target: string | undefined): Promise<void> {
		proxy = target;
		const env = vpnEnvironment();
		for (const key of ['YCODE_VPN_PROXY', 'NODE_USE_ENV_PROXY', ...VARIABLES, ...VARIABLES.map(name => name.toLowerCase())]) {
			const value = env[key] ?? this.originalEnv[key];
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		// For requests without a session, such as those of the shared process.
		await app.setProxy(this.proxyConfig(userProxy?.session));
		await Promise.all([...this.sessions].map(async target => {
			await target.setProxy(this.proxyConfig(target));
			await target.closeAllConnections();
		}));
		webContents.getAllWebContents().forEach(contents => this.guardWebRtc(contents));
	}

	private proxyConfig(target?: Session): Electron.ProxyConfig {
		if (proxy) {
			return { mode: 'fixed_servers', proxyRules: proxy, proxyBypassRules: bypass.join(',') };
		}
		return userProxy && target === userProxy.session ? userProxy.config : { mode: 'system' };
	}

	private addSession(created: Session): void {
		this.sessions.add(created);
		if (proxy) {
			void created.setProxy(this.proxyConfig());
		}
	}

	/** WebRTC would otherwise tell pages the real address. */
	private guardWebRtc(contents: WebContents): void {
		contents.setWebRTCIPHandlingPolicy(proxy ? 'disable_non_proxied_udp' : 'default');
	}

	dispose(): void {
		this.stopHelper();
		this.publish(undefined);
	}
}
