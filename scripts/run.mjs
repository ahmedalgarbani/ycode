import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const root = path.dirname(import.meta.dirname);
export const source = path.resolve(process.env.YCODE_VSCODE_DIR ?? path.join(root, 'vscode'));

if (!fs.existsSync(path.join(source, 'package.json'))) {
	console.error('Run "node scripts/prepare.mjs" first.');
	process.exit(1);
}

const wanted = fs.readFileSync(path.join(source, '.nvmrc'), 'utf8').trim();
if (process.versions.node.split('.')[0] !== wanted.split('.')[0]) {
	console.error(`VS Code builds with Node.js ${wanted}; this is ${process.versions.node}.`);
	process.exit(1);
}

/** Runs a command in the VS Code source tree and stops the script if it fails. */
export function run(command, ...args) {
	console.log(`> ${command} ${args.join(' ')}`);
	// npm and pnpm are .cmd files on Windows, which only a shell can start. The arguments are all constants.
	const { status, error } = spawnSync(command, args, { cwd: source, stdio: 'inherit', shell: process.platform === 'win32' });
	if (status !== 0) {
		console.error(error?.message ?? `${command} failed (${status}).`);
		process.exit(status || 1);
	}
}

/** Uses the pnpm version that VS Code pins. */
export function pnpm(...args) {
	const { packageManager } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
	run('npx', '--yes', packageManager, ...args);
}
