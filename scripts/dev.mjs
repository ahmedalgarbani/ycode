#!/usr/bin/env node
// Compiles and starts YCode from source. Arguments are passed on, e.g. a folder to open.
import path from 'node:path';
import fs from 'node:fs';
import { pnpm, run, source } from './run.mjs';

if (!fs.existsSync(path.join(source, 'node_modules'))) {
	pnpm('install', '--frozen-lockfile');
}
pnpm('run', 'compile-client');
run(path.join(source, 'scripts', process.platform === 'win32' ? 'code.bat' : 'code.sh'), ...process.argv.slice(2).map(arg => path.resolve(arg)));
