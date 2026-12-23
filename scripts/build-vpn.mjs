// Builds the VPN helper (native/vpn) for this machine.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const GOOS = { win32: 'windows', darwin: 'darwin', linux: 'linux' }[process.platform];
const GOARCH = { x64: 'amd64', arm64: 'arm64' }[process.arch];

export function buildVpn(output) {
	const file = path.join(output, `ycode-vpn${process.platform === 'win32' ? '.exe' : ''}`);
	try {
		execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', file, '.'], {
			cwd: path.join(path.dirname(import.meta.dirname), 'native', 'vpn'),
			env: { ...process.env, GOOS, GOARCH, CGO_ENABLED: '0' },
			stdio: 'inherit',
		});
	} catch (error) {
		throw error.code === 'ENOENT' ? new Error('Go is needed to build the VPN helper: https://go.dev/dl') : error;
	}
}
