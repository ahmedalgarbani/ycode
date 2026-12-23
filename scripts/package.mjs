#!/usr/bin/env node
// Turns the application built by build.mjs into the files people download, in ./dist.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pnpm, root, source } from './run.mjs';

const target = `${process.platform}-${process.arch}`;
const dist = path.join(root, 'dist');
const app = path.join(dist, `YCode-${target}`);
const exec = (command, args, cwd = dist) => execFileSync(command, args, { cwd, stdio: 'inherit' });

if (process.platform === 'win32') {
	// The installer is made from the build output next to the source tree, not from the copy in ./dist.
	pnpm('run', 'gulp', `vscode-${target}-inno-updater`);
	pnpm('run', 'gulp', `vscode-${target}-user-setup`);
	fs.copyFileSync(path.join(source, '.build', target, 'user-setup', 'YCodeSetup.exe'), path.join(dist, `YCodeSetup-${process.arch}.exe`));
	// Windows' own tar, which writes zip files; Git's does not.
	exec(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-c', '-f', `YCode-${target}.zip`, `YCode-${target}`]);
} else if (process.platform === 'darwin') {
	// Apple silicon runs signed code only. An ad-hoc signature is enough, though not to satisfy Gatekeeper.
	const bundle = path.join(app, 'YCode.app');
	exec('codesign', ['--force', '--deep', '--sign', '-', bundle]);
	exec('codesign', ['--verify', '--deep', '--strict', bundle]);
	exec('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundle, `YCode-${target}.zip`]);
} else {
	exec('tar', ['-czf', `YCode-${target}.tar.gz`, `YCode-${target}`]);
}
