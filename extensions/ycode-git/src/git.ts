import { spawn } from 'node:child_process';

export class GitError extends Error {
	constructor(message: string, readonly output: string) {
		super(message);
	}
}

/** Runs local Git commands. Anything that talks to a remote goes through VS Code's Git extension, which handles sign-in. */
export class Git {
	constructor(private readonly executable: string, readonly root: string, private readonly log: (line: string) => void = () => { }) { }

	/**
	 * Paths go through stdin: thousands of them do not fit into a command line, least of all on Windows.
	 * They are names, not patterns. That is only said here, because `git stash` leaves unversioned files behind when told so for no paths.
	 */
	runOn(paths: readonly string[], args: readonly string[]): Promise<string> {
		return this.run(['--literal-pathspecs', ...args, '--pathspec-from-file=-', '--pathspec-file-nul'], paths.join('\0'));
	}

	run(args: readonly string[], input?: string): Promise<string> {
		this.log(`git ${args.join(' ')}`);
		return new Promise((resolve, reject) => {
			const child = spawn(this.executable, ['--no-optional-locks', ...args], {
				cwd: this.root,
				// Messages are matched in English; an editor or a prompt would wait forever.
				env: { ...process.env, LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' },
				windowsHide: true,
			});
			const stdout: Buffer[] = [];
			const stderr: Buffer[] = [];
			child.stdout.on('data', chunk => stdout.push(chunk));
			child.stderr.on('data', chunk => stderr.push(chunk));
			child.once('error', reject);
			child.once('close', code => {
				const out = Buffer.concat(stdout).toString('utf8');
				if (code === 0) {
					resolve(out);
					return;
				}
				const errors = Buffer.concat(stderr).toString('utf8').trim();
				const text = errors || out.trim() || `git ${args.find(arg => !arg.startsWith('-'))} failed (${code}).`;
				this.log(text);
				reject(new GitError(text.replace(/^(error|fatal): /, ''), `${out}\n${errors}`));
			});
			child.stdin.on('error', () => { /* reported by close */ });
			child.stdin.end(input ?? '');
		});
	}
}
