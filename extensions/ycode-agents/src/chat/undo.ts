import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

function run(git: string, cwd: string, args: readonly string[], input?: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const child = spawn(git, args, { cwd, windowsHide: true });
		const output: Buffer[] = [];
		let errors = '';
		child.stdout.on('data', chunk => output.push(chunk));
		child.stderr.on('data', chunk => errors += chunk);
		child.stdin.on('error', () => { /* reported by close */ });
		child.once('error', reject);
		child.once('close', code => code === 0 ? resolve(Buffer.concat(output)) : reject(new Error(errors.trim() || `git ${args[0]} failed (${code}).`)));
		child.stdin.end(input);
	});
}

/** Takes back what changed between two saved states, and nothing else. */
export class Undo {
	private constructor(private readonly git: string, private readonly root: string, private readonly before: string, private readonly after: string) { }

	static async create(git: string, folder: string, before: string, after: string): Promise<Undo> {
		const root = (await run(git, folder, ['rev-parse', '--show-toplevel'])).toString().replace(/\r?\n$/, '');
		return new Undo(git, root, before, after);
	}

	/** Keeps later edits elsewhere in the same files. Returns false, and changes nothing, if they overlap. */
	async reverse(): Promise<boolean> {
		const patch = await run(this.git, this.root, ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', this.before, this.after]);
		if (patch.length === 0) {
			return true;
		}
		return run(this.git, this.root, ['apply', '--reverse', '--whitespace=nowarn'], patch).then(() => true, () => false);
	}

	/** Puts the files back as they were, including edits made since. */
	async restore(): Promise<void> {
		const fields = (await run(this.git, this.root, ['diff', '--name-status', '--no-renames', '-z', this.before, this.after])).toString().split('\0');
		const existed: string[] = [];
		for (let i = 0; i + 1 < fields.length; i += 2) {
			if (fields[i] === 'A') {
				await fs.rm(path.join(this.root, fields[i + 1]), { force: true });
			} else {
				existed.push(fields[i + 1]);
			}
		}
		if (existed.length) {
			await run(this.git, this.root, ['restore', `--source=${this.before}`, '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], Buffer.from(existed.join('\0')));
		}
	}
}
