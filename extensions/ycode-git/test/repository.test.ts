import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Git } from '../src/git';
import { Status } from '../src/model';
import { LocalRepository } from '../src/repository';

/** Every operation against real Git, because what matters is what ends up in the repository. */
describe('repository', () => {
	let root: string;
	let repository: LocalRepository;

	const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	const write = (file: string, text: string) => {
		fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		fs.writeFileSync(path.join(root, file), text);
	};
	const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
	const exists = (file: string) => fs.existsSync(path.join(root, file));
	const show = (status: Status) => status.changes.map(change => `${change.kind} ${change.path}`);
	const pick = async (...paths: string[]) => (await repository.status()).changes.filter(change => paths.includes(change.path));
	const committed = () => git('show', '--no-renames', '--format=', '--name-status', 'HEAD').split('\n').map(line => line.replace('\t', ' '));
	const commitAll = async (message: string) => repository.commit((await repository.status()).changes, message);

	beforeEach(async () => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ycode-git-')));
		git('init', '--quiet', '--initial-branch=main');
		for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.com'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
			git('config', key, value);
		}
		repository = new LocalRepository(new Git('git', root));
		write('a.txt', 'a\n');
		write('b.txt', 'b\n');
		write('dir/c d.txt', 'some text that is long enough to be found again\nafter a rename\n');
		await commitAll('first');
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

	test('status names every kind of change', async () => {
		write('a.txt', 'changed\n');
		fs.rmSync(path.join(root, 'b.txt'));
		git('mv', 'dir/c d.txt', 'dir/é.txt');
		write('new.txt', 'n');
		write('staged.txt', 's');
		git('add', 'staged.txt');
		const status = await repository.status();
		assert.deepEqual(show(status), ['modified a.txt', 'deleted b.txt', 'renamed dir/é.txt', 'untracked new.txt', 'added staged.txt']);
		assert.equal(status.changes[2].from, 'dir/c d.txt');
		assert.equal(status.branch, 'main');
	});

	test('commits exactly the chosen files, whatever is staged', async () => {
		write('a.txt', 'changed\n');
		write('b.txt', 'changed\n');
		git('add', 'b.txt');
		git('mv', 'dir/c d.txt', 'moved.txt');
		write('new.txt', 'n');
		write('other.txt', 'o');
		await repository.commit(await pick('a.txt', 'new.txt', 'moved.txt'), 'Subject\n\n# not a comment');
		assert.deepEqual(committed(), ['M a.txt', 'D dir/c d.txt', 'A moved.txt', 'A new.txt']);
		assert.deepEqual(show(await repository.status()), ['modified b.txt', 'untracked other.txt']);
		assert.equal(git('diff', '--cached', '--name-only'), 'b.txt');
		assert.equal(await repository.headMessage(), 'Subject\n\n# not a comment');
	});

	test('commits staged and unstaged deletions, and a file removed from the index only', async () => {
		git('rm', '--quiet', 'a.txt');
		fs.rmSync(path.join(root, 'b.txt'));
		git('rm', '--quiet', '--cached', 'dir/c d.txt');
		write('dir/c d.txt', 'kept');
		assert.deepEqual(show(await repository.status()), ['deleted a.txt', 'deleted b.txt', 'modified dir/c d.txt']);
		await commitAll('gone');
		assert.deepEqual((await repository.status()).changes, []);
		assert.equal(git('ls-files'), 'dir/c d.txt');
	});

	test('a file whose name looks like a pattern is only itself', async () => {
		if (process.platform === 'win32') {
			return;
		}
		write('*.txt', 'star');
		write('a.txt', 'changed');
		await repository.commit(await pick('*.txt'), 'star');
		assert.deepEqual(committed(), ['A *.txt']);
	});

	test('a commit that a hook rejects leaves new files unversioned', async () => {
		write('.git/hooks/pre-commit', '#!/bin/sh\necho no >&2\nexit 1\n');
		fs.chmodSync(path.join(root, '.git/hooks/pre-commit'), 0o755);
		write('new.txt', 'n');
		await assert.rejects(commitAll('x'), /no/);
		assert.deepEqual(show(await repository.status()), ['untracked new.txt']);
	});

	test('amend changes the message alone, or adds files', async () => {
		await repository.commit([], 'renamed', true);
		write('a.txt', 'more');
		await repository.commit(await pick('a.txt'), 'renamed again', true);
		assert.equal(git('rev-list', '--count', 'HEAD'), '1');
		assert.equal(git('show', 'HEAD:a.txt'), 'more');
	});

	test('rollback restores files, undoes renames and keeps added files on disk', async () => {
		write('a.txt', 'x');
		fs.rmSync(path.join(root, 'b.txt'));
		git('mv', 'dir/c d.txt', 'moved.txt');
		write('added.txt', 'keep me');
		git('add', 'added.txt');
		await repository.rollback((await repository.status()).changes);
		assert.deepEqual(show(await repository.status()), ['untracked added.txt']);
		assert.equal(read('a.txt'), 'a\n');
		assert.equal(exists('moved.txt'), false);
	});

	test('stashes only the chosen files and finds the stash again after others were added', async () => {
		write('a.txt', 'mine');
		write('b.txt', 'other');
		write('new.txt', 'n');
		await repository.stash('part', await pick('a.txt', 'new.txt'));
		assert.deepEqual(show(await repository.status()), ['modified b.txt']);
		const [{ hash, message }] = await repository.stashes();
		assert.match(message, /part$/);
		await repository.stash('rest');
		await repository.useStash(hash, 'pop');
		assert.equal(read('a.txt'), 'mine');
		assert.equal(exists('new.txt'), true);
		assert.equal((await repository.stashes()).length, 1);
	});

	test('stashing everything takes unversioned files along and brings them back', async () => {
		write('a.txt', 'mine\n');
		write('new.txt', 'new');
		await repository.stash('all');
		assert.deepEqual((await repository.status()).changes, []);
		assert.equal(fs.existsSync(path.join(root, 'new.txt')), false);
		await repository.useStash((await repository.stashes())[0].hash, 'pop');
		assert.deepEqual([read('a.txt'), read('new.txt')], ['mine\n', 'new']);
	});

	test('a renamed file can be stashed', async () => {
		git('mv', 'dir/c d.txt', 'moved.txt');
		await repository.stash('rename', (await repository.status()).changes);
		assert.deepEqual((await repository.status()).changes, []);
		assert.equal(exists('dir/c d.txt'), true);
	});

	test('smart checkout takes changes along where a plain one refuses', async () => {
		await repository.createBranch('feature', 'HEAD', true);
		write('a.txt', 'a\nfeature\n');
		await commitAll('feature');
		await repository.checkout({ kind: 'local', label: 'main' });
		write('a.txt', 'mine\na\n');
		await assert.rejects(repository.checkout({ kind: 'local', label: 'feature' }), (error: any) => /would be overwritten/.test(error.output));
		write('b.txt', 'mine');
		git('checkout', '--quiet', 'a.txt');
		await repository.smartCheckout({ kind: 'local', label: 'feature' });
		assert.equal((await repository.status()).branch, 'feature');
		assert.equal(read('b.txt'), 'mine');
		assert.equal((await repository.stashes()).length, 0);
	});

	test('a conflict is reported, blocks the commit, and can be resolved and continued', async () => {
		await repository.createBranch('feature', 'HEAD', true);
		write('a.txt', 'feature\n');
		await commitAll('feature');
		await repository.checkout({ kind: 'local', label: 'main' });
		write('a.txt', 'main\n');
		await commitAll('main');

		await assert.rejects(repository.merge('refs/heads/feature'));
		assert.equal(await repository.operation(), 'merge');
		assert.deepEqual(show(await repository.status()), ['conflict a.txt']);
		await assert.rejects(commitAll('markers'), /Resolve the conflicts/);
		await repository.abortOperation('merge');

		await assert.rejects(repository.rebase('refs/heads/feature'));
		assert.equal(await repository.operation(), 'rebase');
		await repository.resolve(['a.txt'], 'theirs');
		await repository.continueOperation('rebase');
		assert.equal(await repository.operation(), undefined);
		assert.equal(read('a.txt'), 'main\n');
		assert.deepEqual((await repository.log({}, 10)).map(commit => commit.subject), ['main', 'feature', 'first']);
	});

	test('a merge is committed as a whole', async () => {
		await repository.createBranch('feature', 'HEAD', true);
		write('a.txt', 'feature\n');
		write('b.txt', 'feature\n');
		await commitAll('feature');
		await repository.checkout({ kind: 'local', label: 'main' });
		write('a.txt', 'main\n');
		await commitAll('main');
		await assert.rejects(repository.merge('refs/heads/feature'));
		await repository.resolve(['a.txt'], 'ours');
		await repository.commit((await repository.status()).changes, 'merged');
		const [merge] = await repository.log({}, 1);
		assert.equal(merge.parents.length, 2);
		assert.deepEqual((await repository.details(merge.hash)).changes, [{ path: 'b.txt', kind: 'modified' }]);
	});

	test('log filters by text, hash, author, branch and file', async () => {
		await repository.createBranch('feature', 'HEAD', true);
		write('b.txt', '2');
		await commitAll('Fix [the] Bug\n\nbody');
		const [fix, first] = await repository.log({}, 10);
		assert.deepEqual(fix.refs, ['refs/heads/feature']);
		const subjects = async (filter: object) => (await repository.log(filter, 10)).map(commit => commit.subject);
		assert.deepEqual(await subjects({ text: '[the] bug' }), ['Fix [the] Bug']);
		assert.deepEqual(await subjects({ text: first.hash.slice(0, 8) }), ['first']);
		assert.deepEqual(await subjects({ text: 'dead' }), []);
		assert.deepEqual(await subjects({ author: 'nobody' }), []);
		assert.deepEqual(await subjects({ ref: 'refs/heads/main' }), ['first']);
		assert.deepEqual(await subjects({ path: 'b.txt' }), ['Fix [the] Bug', 'first']);
		assert.equal((await repository.details(fix.hash)).message, 'Fix [the] Bug\n\nbody');
		assert.equal((await repository.details(first.hash)).changes.length, 3);
	});

	test('branches, tags, cherry-pick, revert and reset', async () => {
		await repository.createBranch('feature', 'HEAD', true);
		write('a.txt', '2');
		await commitAll('two');
		const [two] = await repository.log({}, 1);
		await repository.createTag('v1', two.hash, 'note');
		await repository.checkout({ kind: 'local', label: 'main' });
		await assert.rejects(repository.deleteBranch('feature'), (error: any) => /not fully merged/.test(error.output));
		await repository.cherryPick(two);
		assert.equal(read('a.txt'), '2');
		await repository.revert((await repository.log({ ref: 'HEAD' }, 1))[0]);
		assert.equal(read('a.txt'), 'a\n');
		await repository.reset(two.parents[0], 'hard');
		await repository.deleteBranch('feature', true);
		const refs = await repository.refs();
		assert.deepEqual(refs.map(ref => [ref.label, ref.kind, ref.current]).sort(), [['main', 'local', true], ['v1', 'tag', false]]);
		assert.equal(refs.find(ref => ref.kind === 'tag')?.commit, two.hash);
		await repository.checkout({ kind: 'tag', label: 'v1' });
		assert.equal((await repository.status()).branch, undefined);
		assert.deepEqual([await repository.isValidBranchName('a b'), await repository.isValidBranchName('-x'), await repository.isValidBranchName('a/b')], [false, false, true]);
	});

	test('remote branches: outgoing commits, tracking checkout and fast-forward', async () => {
		const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'ycode-git-remote-'));
		git('init', '--quiet', '--bare', remote);
		git('remote', 'add', 'origin', remote);
		assert.equal((await repository.outgoing(undefined)).length, 1);
		git('branch', 'feature');
		git('push', '--quiet', '--set-upstream', 'origin', 'main', 'feature');
		write('a.txt', '2');
		await commitAll('two');
		const status = await repository.status();
		assert.deepEqual([status.upstream, status.ahead, status.behind], ['origin/main', 1, 0]);
		assert.deepEqual((await repository.outgoing(status.upstream)).map(commit => commit.subject), ['two']);

		git('push', '--quiet', 'origin', 'main:feature');
		git('fetch', '--quiet');
		const feature = (await repository.refs()).find(ref => ref.name === 'refs/heads/feature')!;
		assert.equal(feature.track, 'behind 1');
		await repository.fastForward(feature);
		assert.equal(git('rev-parse', 'feature'), status.head);
		await repository.deleteBranch('feature');
		await repository.checkout({ kind: 'remote', label: 'origin/feature' });
		assert.equal((await repository.status()).upstream, 'origin/feature');
		fs.rmSync(remote, { recursive: true, force: true, maxRetries: 5 });
	});

	test('an empty repository has no log and takes a first commit', async () => {
		fs.rmSync(path.join(root, '.git'), { recursive: true, force: true, maxRetries: 5 });
		git('init', '--quiet');
		git('config', 'user.name', 'Test');
		git('config', 'user.email', 'test@example.com');
		git('config', 'commit.gpgsign', 'false');
		assert.deepEqual(await repository.log({}, 10), []);
		await repository.commit(await pick('a.txt'), 'first');
		assert.deepEqual(committed(), ['A a.txt']);
	});
});
