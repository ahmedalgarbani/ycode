import * as vscode from 'vscode';
import { DEFAULT_LIST } from './changelists';
import { GitError } from './git';
import { FORCE_WITH_LEASE } from './gitApi';
import { Change, Commit, Ref } from './model';
import { ResetMode } from './repository';
import { Session, Sessions } from './session';

const OVERWRITTEN = /local changes to the following files would be overwritten/;
const NOT_MERGED = /not fully merged/;
const NAME_PROBLEM = 'This is not a valid name.';

/** What the user asked for: questions first, then Git, then the outcome. Used by both views and all commands. */
export class Actions {
	constructor(private readonly sessions: Sessions, private readonly setMessage: (message: string) => void) { }

	/** Runs Git with progress. Conflicts are a normal outcome that the commit view helps to resolve. */
	private async run(session: Session, title: string, task: () => Promise<void>): Promise<boolean> {
		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
			return true;
		} catch (error) {
			if (!(await session.local.status()).changes.some(change => change.kind === 'conflict')) {
				throw error;
			}
			await vscode.commands.executeCommand('ycode.git.commit.focus');
			void vscode.window.showWarningMessage(`${title}: some files have conflicts. Resolve them in the Commit view, then continue.`);
			return false;
		} finally {
			// VS Code's own Git state feeds the status bar and the editor decorations.
			await session.remote.status().catch(() => undefined);
			await this.sessions.refresh();
		}
	}

	private async confirm(message: string, detail: string, action: string): Promise<boolean> {
		return await vscode.window.showWarningMessage(message, { modal: true, detail }, action) === action;
	}

	// --- Commit view

	async commit(session: Session, paths: readonly string[], message: string, amend: boolean): Promise<boolean> {
		const snapshot = session.snapshot;
		if (!snapshot) {
			return false;
		}
		const changes = this.sessions.findChanges(session, paths);
		if (!message.trim()) {
			throw new Error('Write a commit message first.');
		}
		if (changes.length === 0 && !amend) {
			throw new Error('Select the files to commit first.');
		}
		const unsaved = vscode.workspace.textDocuments.filter(document => document.isDirty && changes.some(change => this.sessions.uri(session, change.path).toString() === document.uri.toString()));
		for (const document of unsaved) {
			await document.save();
		}
		const { status, operation } = snapshot;
		if (operation && status.changes.some(change => change.kind !== 'untracked' && !changes.includes(change))
			&& !await this.confirm(`Commit all changes to finish the ${operation}?`, 'Git cannot commit only some of the files now.', 'Commit All')) {
			return false;
		}
		if (amend && status.upstream && status.ahead === 0
			&& !await this.confirm('Amend a commit that was already pushed?', 'You will need a force push, and others who have this commit will have to deal with the change.', 'Amend')) {
			return false;
		}
		return this.run(session, 'Committing', () => session.local.commit(changes, message, amend));
	}

	async rollback(session: Session, changes: readonly Change[]): Promise<void> {
		const tracked = changes.filter(change => change.kind !== 'untracked');
		if (tracked.length === 0) {
			throw new Error('Select changed files to roll back. Unversioned files can only be deleted.');
		}
		if (await this.confirm(`Roll back ${count(tracked, 'file')}?`, `${names(tracked)}\n\nYour changes in them are lost.`, 'Rollback')) {
			await this.run(session, 'Rolling back', () => session.local.rollback(tracked));
		}
	}

	async deleteFiles(session: Session, changes: readonly Change[]): Promise<void> {
		if (changes.length && await this.confirm(`Delete ${count(changes, 'file')}?`, names(changes), 'Move to Trash')) {
			await this.run(session, 'Deleting', async () => {
				for (const change of changes) {
					await vscode.workspace.fs.delete(this.sessions.uri(session, change.path), { useTrash: true });
				}
			});
		}
	}

	async resolve(session: Session, paths: readonly string[], side?: 'ours' | 'theirs'): Promise<void> {
		await this.run(session, 'Resolving', () => session.local.resolve(paths, side));
	}

	async finishOperation(session: Session, how: 'continue' | 'abort'): Promise<void> {
		const { operation, status } = session.snapshot ?? {};
		if (!operation) {
			return;
		}
		if (how === 'abort') {
			if (await this.confirm(`Abort the ${operation}?`, 'Conflicts you resolved so far are lost.', 'Abort')) {
				await this.run(session, `Aborting the ${operation}`, () => session.local.abortOperation(operation));
			}
			return;
		}
		if (status?.changes.some(change => change.kind === 'conflict')) {
			throw new Error('Resolve the conflicts first.');
		}
		await this.run(session, `Continuing the ${operation}`, () => session.local.continueOperation(operation));
	}

	async newChangelist(session: Session, paths: readonly string[] = []): Promise<void> {
		const name = await vscode.window.showInputBox({ title: 'New changelist', prompt: 'New changes are added to it.' });
		if (name?.trim()) {
			await this.sessions.updateLists(session, lists => {
				lists.move(paths, name.trim());
				lists.activate(name.trim());
			});
		}
	}

	async moveToChangelist(session: Session, paths: readonly string[]): Promise<void> {
		const create = { label: '$(add) New changelist…' };
		const pick = await vscode.window.showQuickPick([...session.lists.names.map(label => ({ label })), create], { title: `Move ${paths.length} file(s) to another changelist` });
		if (pick === create) {
			await this.newChangelist(session, paths);
		} else if (pick) {
			await this.sessions.updateLists(session, lists => lists.move(paths, pick.label));
		}
	}

	async removeChangelist(session: Session, name: string): Promise<void> {
		if (name === DEFAULT_LIST) {
			throw new Error(`“${DEFAULT_LIST}” is the default changelist and always exists.`);
		}
		await this.sessions.updateLists(session, lists => lists.remove(name));
	}

	async stash(session: Session, changes?: readonly Change[]): Promise<void> {
		if (!(changes ?? session.snapshot?.status.changes)?.length) {
			throw new Error('There are no changes to stash.');
		}
		const message = await vscode.window.showInputBox({ title: changes ? `Stash ${count(changes, 'file')}` : 'Stash all changes', prompt: 'Name', value: `Changes on ${session.snapshot?.status.branch ?? 'detached HEAD'}` });
		if (message !== undefined) {
			await this.run(session, 'Stashing', () => session.local.stash(message, changes));
		}
	}

	async useStash(session: Session, hash: string, action: 'apply' | 'pop' | 'drop'): Promise<void> {
		if (action !== 'drop' || await this.confirm('Drop this stash?', 'The changes in it are lost.', 'Drop')) {
			await this.run(session, { apply: 'Applying stash', pop: 'Popping stash', drop: 'Dropping stash' }[action], () => session.local.useStash(hash, action));
		}
	}

	// --- Remotes

	async fetch(session: Session): Promise<void> {
		await this.run(session, 'Fetching', () => session.remote.fetch({ all: true, prune: true }));
	}

	async update(session: Session): Promise<void> {
		const upstream = session.snapshot?.status.upstream;
		if (!upstream) {
			throw new Error('The current branch has no remote branch to update from. Push it first.');
		}
		const settings = vscode.workspace.getConfiguration('ycode.git');
		let method = settings.get<string>('updateMethod');
		if (method === 'ask') {
			const pick = await vscode.window.showQuickPick([
				{ label: 'Merge', detail: 'Merge incoming changes into the current branch.', method: 'merge' },
				{ label: 'Rebase', detail: 'Put your commits on top of the incoming changes.', method: 'rebase' },
			], { title: `Update project from ${upstream}`, placeHolder: 'Change “ycode.git.updateMethod” to always use one of them' });
			method = pick?.method;
		}
		if (!method) {
			return;
		}
		let incoming = 0;
		const done = await this.run(session, `Updating from ${upstream}`, async () => {
			await session.remote.fetch();
			incoming = (await session.local.status()).behind;
			if (incoming > 0) {
				await (method === 'rebase' ? session.local.rebase(upstream) : session.local.merge(upstream));
			}
		});
		if (done) {
			void vscode.window.showInformationMessage(incoming ? `Updated: ${incoming} new commit(s) from ${upstream}.` : 'All files are up to date.');
		}
	}

	/** Shows what would be sent before sending it. */
	async push(session: Session): Promise<void> {
		const status = await session.local.status();
		const { branch, upstream } = status;
		if (!branch) {
			throw new Error('Check out a branch before pushing.');
		}
		const remotes = session.remote.state.remotes;
		if (remotes.length === 0) {
			await vscode.commands.executeCommand('git.publish');
			return;
		}
		let remote = remotes.find(({ name }) => upstream?.startsWith(`${name}/`))?.name;
		const target = remote ? upstream!.slice(remote.length + 1) : branch;
		remote ??= remotes.length === 1 ? remotes[0].name : await vscode.window.showQuickPick(remotes.map(({ name }) => name), { title: 'Push to which remote?' });
		if (!remote) {
			return;
		}
		// The upstream may be configured but not exist yet, or no longer.
		const commits = await session.local.outgoing(upstream).catch(() => session.local.outgoing(undefined));
		if (commits.length === 0 && upstream && status.behind === 0) {
			void vscode.window.showInformationMessage('Nothing to push.');
			return;
		}
		const push = { label: '$(repo-push) Push', description: `${branch} → ${remote}/${target}`, force: undefined as number | undefined };
		const force = { label: '$(warning) Force push', description: `replaces ${remote}/${target}, unless someone else pushed to it since your last fetch`, force: FORCE_WITH_LEASE };
		const pick = await vscode.window.showQuickPick([
			push, ...status.behind > 0 ? [force] : [],
			{ label: count(commits, 'commit'), kind: vscode.QuickPickItemKind.Separator, force: undefined },
			...commits.map(commit => ({ label: commit.subject, description: `${commit.author} · ${commit.hash.slice(0, 8)}`, force: undefined })),
		], { title: `Push ${count(commits, 'commit')} to ${remote}/${target}`, placeHolder: 'Press Enter to push' });
		if (!pick || (pick !== push && pick !== force)) {
			return;
		}
		if (pick === force && !await this.confirm(`Force push to ${remote}/${target}?`, `${status.behind} commit(s) that are only on the remote are removed from the branch.`, 'Force Push')) {
			return;
		}
		if (await this.run(session, `Pushing to ${remote}/${target}`, () => session.remote.push(remote, target === branch ? branch : `${branch}:${target}`, !upstream, pick.force))) {
			void vscode.window.showInformationMessage(`Pushed ${count(commits, 'commit')} to ${remote}/${target}.`);
		}
	}

	// --- Branches

	async checkout(session: Session, target: Ref | string): Promise<void> {
		const name = typeof target === 'string' ? target.slice(0, 8) : target.label;
		const title = `Checking out ${name}`;
		let blocked = '';
		await this.run(session, title, async () => {
			try {
				await session.local.checkout(target);
			} catch (error) {
				if (!(error instanceof GitError) || !OVERWRITTEN.test(error.output)) {
					throw error;
				}
				blocked = error.output.split('\n').filter(line => line.startsWith('\t')).map(line => line.trim()).join('\n');
			}
		});
		if (!blocked) {
			return;
		}
		const answer = await vscode.window.showWarningMessage(`Your changes would be overwritten by checking out ${name}.`, {
			modal: true, detail: `${blocked}\n\nSmart Checkout takes your changes along. Force Checkout discards them.`,
		}, 'Smart Checkout', 'Force Checkout');
		if (answer) {
			await this.run(session, title, () => answer === 'Smart Checkout' ? session.local.smartCheckout(target) : session.local.checkout(target, { force: true }));
		}
	}

	async newBranch(session: Session, from = 'HEAD', label = session.snapshot?.status.branch ?? 'HEAD'): Promise<void> {
		const name = await this.askName(session, `New branch from ${label}`);
		if (name) {
			await this.run(session, `Creating ${name}`, () => session.local.createBranch(name, from, true));
		}
	}

	async renameBranch(session: Session, ref: Ref): Promise<void> {
		const name = await this.askName(session, `Rename ${ref.label}`, ref.label);
		if (name && name !== ref.label) {
			await this.run(session, `Renaming ${ref.label}`, () => session.local.renameBranch(ref.label, name));
		}
	}

	private async askName(session: Session, title: string, value?: string): Promise<string | undefined> {
		const name = await vscode.window.showInputBox({
			title, value, prompt: 'Branch name',
			validateInput: async input => !input.trim() || await session.local.isValidBranchName(input.trim()) ? undefined : NAME_PROBLEM,
		});
		return name?.trim();
	}

	async deleteRef(session: Session, ref: Ref): Promise<void> {
		if (ref.kind === 'remote') {
			const [remote, ...rest] = ref.label.split('/');
			const branch = rest.join('/');
			if (await this.confirm(`Delete ${branch} on ${remote}?`, 'It is deleted for everyone who uses this remote.', 'Delete')) {
				await this.run(session, `Deleting ${ref.label}`, () => session.remote.push(remote, `:refs/heads/${branch}`));
			}
			return;
		}
		if (!await this.confirm(`Delete ${ref.kind === 'tag' ? 'tag' : 'branch'} ${ref.label}?`, 'Only the local one is deleted.', 'Delete')) {
			return;
		}
		if (ref.kind === 'tag') {
			await this.run(session, `Deleting ${ref.label}`, () => session.local.deleteTag(ref.label));
			return;
		}
		let unmerged = false;
		await this.run(session, `Deleting ${ref.label}`, () => session.local.deleteBranch(ref.label).catch(error => {
			unmerged = error instanceof GitError && NOT_MERGED.test(error.output);
			if (!unmerged) {
				throw error;
			}
		}));
		if (unmerged && await this.confirm(`${ref.label} has commits that are not merged.`, 'They are lost if no other branch has them.', 'Delete Anyway')) {
			await this.run(session, `Deleting ${ref.label}`, () => session.local.deleteBranch(ref.label, true));
		}
	}

	async merge(session: Session, ref: Ref): Promise<void> {
		await this.run(session, `Merging ${ref.label}`, () => session.local.merge(ref.name));
	}

	async rebase(session: Session, ref: Ref): Promise<void> {
		await this.run(session, `Rebasing onto ${ref.label}`, () => session.local.rebase(ref.name));
	}

	/** The current branch is updated in place; any other only if it can simply move forward. */
	async updateBranch(session: Session, ref: Ref): Promise<void> {
		if (ref.current) {
			await this.update(session);
			return;
		}
		await this.run(session, `Updating ${ref.label}`, async () => {
			await session.remote.fetch();
			await session.local.fastForward(ref);
		});
	}

	// --- Commits

	async newTag(session: Session, hash: string): Promise<void> {
		const name = await vscode.window.showInputBox({ title: `New tag on ${hash.slice(0, 8)}`, prompt: 'Tag name' });
		if (!name?.trim()) {
			return;
		}
		if (!await session.local.isValidBranchName(name.trim())) {
			throw new Error(NAME_PROBLEM);
		}
		const message = await vscode.window.showInputBox({ title: `New tag ${name.trim()}`, prompt: 'Message (optional)' });
		if (message !== undefined) {
			await this.run(session, `Creating ${name}`, () => session.local.createTag(name.trim(), hash, message));
		}
	}

	async cherryPick(session: Session, commit: Commit): Promise<void> {
		await this.run(session, `Cherry-picking ${commit.hash.slice(0, 8)}`, () => session.local.cherryPick(commit));
	}

	async revert(session: Session, commit: Commit): Promise<void> {
		await this.run(session, `Reverting ${commit.hash.slice(0, 8)}`, () => session.local.revert(commit));
	}

	async reset(session: Session, commit: Commit): Promise<void> {
		const branch = session.snapshot?.status.branch ?? 'HEAD';
		const modes: (vscode.QuickPickItem & { mode: ResetMode })[] = [
			{ label: 'Soft', detail: 'Files stay as they are; the differences are staged.', mode: 'soft' },
			{ label: 'Mixed', detail: 'Files stay as they are; the differences are not staged.', mode: 'mixed' },
			{ label: 'Hard', detail: 'Files go back to the selected commit. Local changes are lost.', mode: 'hard' },
		];
		const pick = await vscode.window.showQuickPick(modes, { title: `Reset ${branch} to ${commit.hash.slice(0, 8)} “${commit.subject}”` });
		if (pick && (pick.mode !== 'hard' || await this.confirm(`Hard reset ${branch}?`, 'All local changes in tracked files are lost.', 'Reset'))) {
			await this.run(session, `Resetting ${branch}`, () => session.local.reset(commit.hash, pick.mode));
		}
	}

	/** The commit disappears, its changes and its message come back to the commit view. */
	async undoCommit(session: Session, commit: Commit): Promise<void> {
		const status = await session.local.status();
		if (status.head !== commit.hash) {
			throw new Error('Only the latest commit can be undone.');
		}
		if (commit.parents.length === 0) {
			throw new Error('The first commit cannot be undone.');
		}
		if (status.upstream && status.ahead === 0 && !await this.confirm('Undo a commit that was already pushed?', 'You will need a force push afterwards.', 'Undo Commit')) {
			return;
		}
		const message = await session.local.headMessage();
		if (await this.run(session, 'Undoing the commit', () => session.local.reset(commit.parents[0], 'soft'))) {
			this.setMessage(message);
			await vscode.commands.executeCommand('ycode.git.commit.focus');
		}
	}
}

const count = (items: readonly unknown[], noun: string) => `${items.length} ${noun}${items.length === 1 ? '' : 's'}`;

function names(changes: readonly Change[]): string {
	const shown = changes.slice(0, 10).map(change => change.path);
	return [...shown, ...changes.length > shown.length ? [`and ${changes.length - shown.length} more`] : []].join('\n');
}
