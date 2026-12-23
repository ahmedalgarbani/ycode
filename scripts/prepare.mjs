#!/usr/bin/env node
// Creates the YCode source tree in ./vscode: the pinned VS Code release plus everything in this repository.
// Safe to run again after editing the extension, the overlay or the branding.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildVpn } from './build-vpn.mjs';

const root = path.dirname(import.meta.dirname);
const target = path.resolve(process.env.YCODE_VSCODE_DIR ?? path.join(root, 'vscode'));
const upstream = readJson(path.join(root, 'upstream.json'));

function readJson(file) {
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function git(...args) {
	return execFileSync('git', args, { cwd: target, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
}

function fetchUpstream() {
	if (!fs.existsSync(path.join(target, '.git'))) {
		console.log(`Fetching VS Code ${upstream.tag}…`);
		fs.mkdirSync(target, { recursive: true });
		git('init', '--quiet');
		// Patches need the line endings of the repository, also on Windows.
		git('config', 'core.autocrlf', 'false');
		git('remote', 'add', 'origin', upstream.repository);
	}
	const has = () => {
		try {
			return git('rev-parse', '--verify', 'HEAD') === upstream.commit;
		} catch {
			return false;
		}
	};
	if (!has()) {
		// By commit, not by tag: a tag can be moved.
		git('fetch', '--quiet', '--depth', '1', 'origin', upstream.commit);
		git('checkout', '--quiet', '--force', upstream.commit);
	}
}

function applyPatches() {
	const dir = path.join(root, 'patches');
	for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.patch')).sort()) {
		const file = path.join(dir, name);
		const changed = git('apply', '--numstat', file).split('\n').map(line => line.split('\t')[2]);
		git('checkout', upstream.commit, '--', ...changed);
		git('apply', file);
		console.log(`Applied ${name}`);
	}
}

function copyExtensions() {
	const generated = new Set(['out', 'dist', 'node_modules', 'bin']);
	for (const name of fs.readdirSync(path.join(root, 'extensions'))) {
		const destination = path.join(target, 'extensions', name);
		fs.rmSync(destination, { recursive: true, force: true });
		fs.cpSync(path.join(root, 'extensions', name), destination, { recursive: true, filter: source => !generated.has(path.basename(source)) });
	}
}

function copySources() {
	fs.cpSync(path.join(root, 'overlay', 'src'), path.join(target, 'src'), { recursive: true });
}

function applyProduct() {
	const product = JSON.parse(git('show', `${upstream.commit}:product.json`));
	const overlay = readJson(path.join(root, 'overlay', 'product.json'));
	fs.writeFileSync(path.join(target, 'product.json'), `${JSON.stringify({ ...product, ...overlay }, null, '\t')}\n`);
}

function applyBranding() {
	const branding = path.join(root, 'branding');
	const copy = (from, ...to) => to.forEach(file => fs.copyFileSync(path.join(branding, from), path.join(target, file)));
	copy('icon.png', 'resources/linux/code.png', 'resources/server/code-512.png', 'resources/server/code-192.png', 'resources/win32/code_150x150.png', 'resources/win32/code_70x70.png');
	copy('icon.ico', 'resources/win32/code.ico', 'resources/server/favicon.ico');
	copy('icon.icns', 'resources/darwin/code.icns');
	copy('icon.svg', 'src/vs/workbench/browser/media/code-icon.svg');
	const letterpress = fs.readFileSync(path.join(branding, 'letterpress.svg'), 'utf8');
	for (const [name, color, opacity] of [['dark', '#fff', 0.06], ['light', '#000', 0.08], ['hcDark', '#fff', 0.2], ['hcLight', '#000', 0.2]]) {
		fs.writeFileSync(path.join(target, `src/vs/workbench/browser/parts/editor/media/letterpress-${name}.svg`), letterpress.replaceAll('COLOR_OPACITY', String(opacity)).replaceAll('COLOR', color));
	}
}

fetchUpstream();
applyPatches();
copySources();
copyExtensions();
buildVpn(path.join(target, 'extensions', 'ycode-vpn', 'bin'));
applyProduct();
applyBranding();
console.log(`YCode source is ready in ${target}`);
