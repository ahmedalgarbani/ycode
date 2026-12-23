#!/usr/bin/env node
// Builds the application for this machine into ./dist/YCode-<platform>-<arch>.
import fs from 'node:fs';
import path from 'node:path';
import { pnpm, root, source } from './run.mjs';

const target = `${process.platform}-${process.arch}`;
pnpm('install', '--frozen-lockfile');
pnpm('run', 'gulp', `vscode-${target}-min`);

const output = path.join(root, 'dist', `YCode-${target}`);
fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(path.dirname(output), { recursive: true });
fs.cpSync(path.join(path.dirname(source), `VSCode-${target}`), output, { recursive: true, verbatimSymlinks: true });
console.log(`Built ${output}`);
