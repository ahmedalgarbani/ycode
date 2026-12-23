#!/usr/bin/env node
// Builds the application for this machine into ./dist/YCode-<platform>-<arch>.
import fs from 'node:fs';
import path from 'node:path';
import { pnpm, root, source } from './run.mjs';

const target = `${process.platform}-${process.arch}`;
pnpm('install', '--frozen-lockfile');
pnpm('run', 'gulp', `vscode-${target}-min`);

// Source maps are a third of the size and only useful to people debugging YCode itself.
const built = path.join(path.dirname(source), `VSCode-${target}`);
for (const file of fs.readdirSync(built, { recursive: true, encoding: 'utf8' })) {
	if (file.endsWith('.map')) {
		fs.rmSync(path.join(built, file));
	}
}

const output = path.join(root, 'dist', `YCode-${target}`);
fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.cpSync(built, output, { recursive: true, verbatimSymlinks: true });
console.log(`Built ${output}`);
