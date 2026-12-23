import * as fs from 'node:fs';
import * as path from 'node:path';
import { Git, GitError } from './git';
import { Change, Commit, LOG_FORMAT, parseLog, parseNameStatus, parseRefs, parseStashes, parseStatus, Ref, REF_FORMAT, Stash, STASH_FORMAT, Status } from './model';

export type Operation = 'merge' | 'rebase' | 'cherry-pick' | 'revert';

export interface LogFilter {
	/** Full ref names; all branches and tags when empty. */
	readonly ref?: string;
	readonly text?: string;
	readonly author?: string;
	/** Anything Git understands, such as "1 week ago". */
	readonly since?: string;
	readonly path?: string;
}

export interface CommitDetails {
	readonly message: string;
	readonly changes: readonly Change[];
}

export type ResetMode = 'soft' | 'mixed' | 'hard';

const HASH = /^[0-9a-f]{4,64}$/;

/** What a user can do to a local repository, in terms of Git commands. */
export class LocalRepository {
	private gitDir: Promise<string> | undefined;

	constructor(private readonly git: Git) { }

	get root(): string {
		return this.git.root;
	}

	async status(): Promise<Status> {
		return parseStatus(await this.git.run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']));
	}

	/** What was interrupted by a conflict and has to be continued or aborted. */
	async operation(): Promise<Operation | undefined> {
		const dir = await (this.gitDir ??= this.git.run(['rev-parse', '--absolute-git-dir']).then(output => output.trim()));
		const has = (name: string) => fs.existsSync(path.join(dir, name));
		return has('rebase-merge') || has('rebase-apply') ? 'rebase' : has('MERGE_HEAD') ? 'merge' : has('CHERRY_PICK_HEAD') ? 'cherry-pick' : has('REVERT_HEAD') ? 'revert' : undefined;
	}

	async continueOperation(operation: Operation): Promise<void> {
		if (operation === 'merge' || operation === 'rebase') {
			// Other local changes were stashed when these began, so all there is belongs to the result.
			await this.git.run(['add', '--update']);
		}
		await this.git.run([operation, '--continue']);
	}

	async abortOperation(operation: Operation): Promise<void> {
		await this.git.run([operation, '--abort']);
	}

	// --- History

	async log(filter: LogFilter, limit: number): Promise<Commit[]> {
		if (!(await this.status()).head) {
			return [];
		}
		const args = ['log', '-z', '--date-order', '--decorate=full', `--format=${LOG_FORMAT}`, `--max-count=${limit}`];
		const text = filter.text?.trim();
		if (text && HASH.test(text)) {
			try {
				return parseLog(await this.git.run([...args, '--no-walk', `${text}^{commit}`, '--']));
			} catch {
				// Not a commit, so it is a word to look for.
			}
		}
		if (text) {
			args.push('--regexp-ignore-case', '--fixed-strings', `--grep=${text}`);
		}
		if (filter.author) {
			args.push('--regexp-ignore-case', `--author=${filter.author}`);
		}
		if (filter.since) {
			args.push(`--since=${filter.since}`);
		}
		args.push(...filter.ref ? [filter.ref] : ['HEAD', '--branches', '--remotes', '--tags'], '--');
		if (filter.path) {
			args.push(filter.path);
		}
		return parseLog(await this.git.run(args));
	}

	async refs(): Promise<Ref[]> {
		return parseRefs(await this.git.run(['for-each-ref', '--sort=-committerdate', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes', 'refs/tags']));
	}

	/** A merge is compared with the branch it was made on. */
	async details(hash: string): Promise<CommitDetails> {
		const [parents, ...message] = (await this.git.run(['show', '--no-patch', '--format=%P%n%B', hash, '--'])).split('\n');
		const parent = parents.split(' ')[0];
		const changes = await this.git.run(['diff-tree', '-r', '-z', '-M', '--name-status', '--no-commit-id', ...parent ? [parent, hash] : ['--root', hash]]);
		return { message: message.join('\n').trim(), changes: parseNameStatus(changes) };
	}

	async headMessage(): Promise<string> {
		return (await this.git.run(['log', '-1', '--format=%B'])).trim();
	}

	/** Commits that a push would send. */
	async outgoing(upstream: string | undefined): Promise<Commit[]> {
		const range = upstream ? [`${upstream}..HEAD`] : ['HEAD', '--not', '--remotes'];
		return parseLog(await this.git.run(['log', '-z', '--decorate=full', `--format=${LOG_FORMAT}`, '--max-count=200', ...range, '--']));
	}

	// --- Working tree

	/** Commits the files as they are on disk and nothing else, whatever is staged. */
	async commit(changes: readonly Change[], message: string, amend = false): Promise<void> {
		if ((await this.status()).changes.some(change => change.kind === 'conflict')) {
			throw new GitError('Resolve the conflicts first.', '');
		}
		const args = ['commit', '--quiet', `--message=${message}`, ...amend ? ['--amend'] : []];
		const added = changes.filter(change => change.needsAdd).map(change => change.path);
		if (added.length) {
			await this.git.runOn(added, ['add']);
		}
		try {
			if (await this.operation()) {
				// Git cannot record half a merge.
				await this.git.run([...args, '--all']);
			} else {
				await this.git.runOn(pathsOf(changes), [...args, '--only']);
			}
		} catch (error) {
			if (added.length) {
				await this.git.runOn(added, ['reset', '--quiet']).catch(() => undefined);
			}
			throw error;
		}
	}

	/** Puts tracked files back to the last commit. Files that were only added stay on disk, unversioned. */
	async rollback(changes: readonly Change[]): Promise<void> {
		const added = changes.filter(change => change.kind === 'added').map(change => change.path);
		const tracked = changes.filter(change => change.kind !== 'added' && change.kind !== 'untracked');
		if (added.length) {
			await this.git.runOn(added, ['rm', '--quiet', '--cached', '--force']);
		}
		if (tracked.length) {
			await this.git.runOn(pathsOf(tracked), ['restore', '--source=HEAD', '--staged', '--worktree']);
		}
	}

	/** During a rebase Git swaps the meaning of the two sides; callers name the side, not the person. */
	async resolve(paths: readonly string[], side?: 'ours' | 'theirs'): Promise<void> {
		if (side) {
			await this.git.runOn(paths, ['checkout', `--${side}`]);
		}
		await this.git.runOn(paths, ['add']);
	}

	// --- Stash

	async stashes(): Promise<Stash[]> {
		return parseStashes(await this.git.run(['stash', 'list', '-z', `--format=${STASH_FORMAT}`]));
	}

	async stash(message: string, changes?: readonly Change[]): Promise<void> {
		const args = ['stash', 'push', '--include-untracked', '--message', message];
		if (!changes) {
			await this.git.run(args);
			return;
		}
		// Git does not find paths that are gone from both the index and the disk.
		await this.git.runOn(pathsOf(changes), ['reset', '--quiet']);
		await this.git.runOn(pathsOf(changes), args);
	}

	/** Positions shift when another window stashes, so the entry is looked up by its hash. */
	async useStash(hash: string, action: 'apply' | 'pop' | 'drop'): Promise<void> {
		const stash = (await this.stashes()).find(entry => entry.hash === hash);
		if (!stash) {
			throw new GitError('This stash no longer exists.', '');
		}
		await this.git.run(['stash', action, '--quiet', stash.ref]);
	}

	// --- Branches and commits

	/** Checks out a branch, a tag or a commit. A remote branch gets a local one that tracks it. */
	async checkout(target: Pick<Ref, 'kind' | 'label'> | string, options: { force?: boolean } = {}): Promise<void> {
		const force = options.force ? ['--force'] : [];
		if (typeof target === 'string' || target.kind === 'tag') {
			await this.git.run(['checkout', '--quiet', ...force, '--detach', typeof target === 'string' ? target : `refs/tags/${target.label}`, '--']);
			return;
		}
		if (target.kind === 'remote') {
			const local = target.label.slice(target.label.indexOf('/') + 1);
			const exists = (await this.refs()).some(ref => ref.name === `refs/heads/${local}`);
			await this.git.run(['checkout', '--quiet', ...force, ...exists ? [local] : ['-b', local, '--track', target.label], '--']);
			return;
		}
		await this.git.run(['checkout', '--quiet', ...force, target.label, '--']);
	}

	/** Takes local changes along: stash, check out, put them back. */
	async smartCheckout(target: Pick<Ref, 'kind' | 'label'> | string): Promise<void> {
		await this.git.run(['stash', 'push', '--quiet', '--message', 'Smart checkout']);
		try {
			await this.checkout(target);
		} finally {
			await this.git.run(['stash', 'pop', '--quiet']);
		}
	}

	async createBranch(name: string, from: string, checkout: boolean): Promise<void> {
		await this.git.run(checkout ? ['checkout', '--quiet', '--no-track', '-b', name, from, '--'] : ['branch', '--no-track', name, from]);
	}

	async isValidBranchName(name: string): Promise<boolean> {
		return this.git.run(['check-ref-format', '--branch', name]).then(() => true, () => false);
	}

	async renameBranch(from: string, to: string): Promise<void> {
		await this.git.run(['branch', '--move', from, to]);
	}

	async deleteBranch(name: string, force = false): Promise<void> {
		await this.git.run(['branch', force ? '-D' : '-d', '--', name]);
	}

	async createTag(name: string, commit: string, message: string): Promise<void> {
		await this.git.run(['tag', ...message ? ['--annotate', '--message', message] : [], '--', name, commit]);
	}

	async deleteTag(name: string): Promise<void> {
		await this.git.run(['tag', '--delete', '--', name]);
	}

	async merge(ref: string): Promise<void> {
		// Refs are given in full because names can be ambiguous, but the message should read as usual.
		const [, kind, name] = /^refs\/(heads|remotes)\/(.+)$/.exec(ref) ?? [];
		const message = name ? ['-m', `Merge ${kind === 'heads' ? 'branch' : 'remote-tracking branch'} '${name}'`] : ['--no-edit'];
		await this.git.run(['merge', ...message, '--autostash', ref]);
	}

	async rebase(onto: string): Promise<void> {
		await this.git.run(['rebase', '--autostash', onto]);
	}

	/** Moves a branch that is not checked out to its upstream, if nothing is lost by it. */
	async fastForward(ref: Ref): Promise<void> {
		if (!ref.upstream) {
			throw new GitError(`${ref.label} has no remote branch.`, '');
		}
		await this.git.run(['fetch', '--quiet', '.', `${ref.upstream}:${ref.name}`]);
	}

	/** A merge commit is applied as the change it made to the branch it is on. */
	async cherryPick(commit: Pick<Commit, 'hash' | 'parents'>): Promise<void> {
		await this.git.run(['cherry-pick', ...mainline(commit), commit.hash]);
	}

	async revert(commit: Pick<Commit, 'hash' | 'parents'>): Promise<void> {
		await this.git.run(['revert', '--no-edit', ...mainline(commit), commit.hash]);
	}

	async reset(hash: string, mode: ResetMode): Promise<void> {
		await this.git.run(['reset', '--quiet', `--${mode}`, hash, '--']);
	}
}

const pathsOf = (changes: readonly Change[]) => changes.flatMap(change => change.from ? [change.from, change.path] : [change.path]);

const mainline = ({ parents }: Pick<Commit, 'parents'>) => parents.length > 1 ? ['--mainline', '1'] : [];
