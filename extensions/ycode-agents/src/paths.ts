import * as fs from 'node:fs';
import * as path from 'node:path';
import { HostConfig } from './protocol';

export const hostStatePath = (dataDir: string) => path.join(dataDir, 'host.json');
export const hostLockPath = (dataDir: string) => path.join(dataDir, 'host.lock');
export const hostLogPath = (dataDir: string) => path.join(dataDir, 'host.log');

export function engineVersion(launcher: string): string {
	return JSON.parse(fs.readFileSync(path.join(path.dirname(launcher), '..', 'package.json'), 'utf8')).version;
}

function engineDir({ launcher, dataDir }: Pick<HostConfig, 'launcher' | 'dataDir'>): string {
	return path.join(dataDir, 'runtime', 'versions', engineVersion(launcher));
}

/** Where the launcher unpacks the engine for this version. */
export function engineExecutable(config: Pick<HostConfig, 'launcher' | 'dataDir'>): string {
	return path.join(engineDir(config), process.platform === 'win32' ? 't3.exe' : 't3');
}

export function isEngineInstalled(config: Pick<HostConfig, 'launcher' | 'dataDir'>): boolean {
	return fs.existsSync(path.join(engineDir(config), '.install-complete')) && fs.existsSync(engineExecutable(config));
}

/** The IDE's own variables would change how agents' child processes behave (an Electron app would run as Node). */
export function engineEnv(base: NodeJS.ProcessEnv, config: Pick<HostConfig, 'dataDir' | 'telemetry'>, binDir?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	let pathKey = 'PATH';
	for (const [key, value] of Object.entries(base)) {
		if (/^(VSCODE_|ELECTRON_|T3CODE_|CHROME_|APPLICATION_INSIGHTS_)/.test(key) || key === 'NODE_OPTIONS') {
			continue;
		}
		if (key.toUpperCase() === 'PATH') {
			pathKey = key;
		}
		env[key] = value;
	}
	env['T3CODE_HOME'] = config.dataDir;
	env['T3CODE_TELEMETRY_TIER'] = config.telemetry ? 'minimal' : 'off';
	if (binDir) {
		env[pathKey] = env[pathKey] ? `${binDir}${path.delimiter}${env[pathKey]}` : binDir;
	}
	return env;
}

/** Set by YCode in all of its processes while the VPN is on. */
export const vpnProxy = () => process.env['YCODE_VPN_PROXY'] ?? '';
