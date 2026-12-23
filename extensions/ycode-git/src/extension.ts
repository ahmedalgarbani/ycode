import * as vscode from 'vscode';
import { Actions } from './actions';
import { showBranches } from './branches';
import { CommitView } from './commitView';
import { gitApi } from './gitApi';
import { LogView } from './logView';
import { Change, Commit, Ref, Stash } from './model';
import { Session, Sessions } from './session';
import { StashView } from './stashView';

type Layout = 'androidStudio' | 'vscode';

/** What a row in one of the web views says about itself when its menu is opened. */
interface RowContext {
	readonly paths?: readonly string[];
	readonly list?: string;
	readonly hash?: string;
	readonly ref?: string;
}

const layout = () => vscode.workspace.getConfiguration('ycode.git').get<Layout>('layout');

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const log = vscode.window.createOutputChannel('YCode Git', { log: true });
	context.subscriptions.push(log);

	const run = async (task: () => unknown) => {
		try {
			await task();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log.error(message);
			if (await vscode.window.showErrorMessage(message, 'Show Log')) {
				log.show();
			}
		}
	};
	const command = (id: string, task: (...args: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, (...args) => run(() => task(...args))));

	// These two work before a repository, or even Git, is there.
	command('ycode.git.switchLayout', switchLayout);
	command('ycode.git.openCommit', () => vscode.commands.executeCommand(layout() === 'vscode' ? 'workbench.view.scm' : `${CommitView.viewId}.focus`));

	const sessions = new Sessions(await gitApi(), context.workspaceState, log);
	const commitView = new CommitView(context.extensionUri, sessions, () => actions, run);
	const actions = new Actions(sessions, message => commitView.setMessage(message));
	const logView = new LogView(context.extensionUri, sessions, ref => actions.checkout(active(), ref), run);
	const webview = { webviewOptions: { retainContextWhenHidden: true } };
	context.subscriptions.push(
		sessions,
		vscode.window.registerWebviewViewProvider(CommitView.viewId, commitView, webview),
		vscode.window.registerWebviewViewProvider(LogView.viewId, logView, webview),
		vscode.window.registerTreeDataProvider('ycode.git.stashes', new StashView(sessions)),
	);

	function active(): Session {
		if (!sessions.active) {
			throw new Error('Open a folder with a Git repository first.');
		}
		return sessions.active;
	}

	/** Commands get their files from the clicked row, the selected rows or the file in the editor. */
	function targets(session: Session, row?: RowContext | vscode.Uri): Change[] {
		if (row instanceof vscode.Uri) {
			const file = sessions.pathOf(session, row);
			return file === undefined ? [] : sessions.findChanges(session, [file]);
		}
		const clicked = row?.paths ?? [];
		return sessions.findChanges(session, clicked.length && !clicked.every(path => commitView.selection.includes(path)) ? clicked : commitView.selection);
	}

	const onChanges = (id: string, task: (session: Session, changes: Change[]) => unknown) => command(id, row => {
		const session = active();
		const changes = targets(session, row);
		if (changes.length === 0) {
			throw new Error('Select a changed file first.');
		}
		return task(session, changes);
	});
	const paths = (changes: readonly Change[]) => changes.map(change => change.path);
	onChanges('ycode.git.rollback', (session, changes) => actions.rollback(session, changes));
	onChanges('ycode.git.deleteFiles', (session, changes) => actions.deleteFiles(session, changes));
	onChanges('ycode.git.moveToChangelist', (session, changes) => actions.moveToChangelist(session, paths(changes)));
	onChanges('ycode.git.stashFiles', (session, changes) => actions.stash(session, changes));
	onChanges('ycode.git.acceptYours', (session, changes) => actions.resolve(session, paths(changes), session.snapshot?.operation === 'rebase' ? 'theirs' : 'ours'));
	onChanges('ycode.git.acceptTheirs', (session, changes) => actions.resolve(session, paths(changes), session.snapshot?.operation === 'rebase' ? 'ours' : 'theirs'));
	onChanges('ycode.git.markResolved', (session, changes) => actions.resolve(session, paths(changes)));
	onChanges('ycode.git.openFile', (session, [change]) => vscode.window.showTextDocument(sessions.uri(session, change.path)));

	const onList = (id: string, task: (session: Session, list: string) => unknown) => command(id, (row: RowContext) => row.list && task(active(), row.list));
	onList('ycode.git.activateChangelist', (session, list) => sessions.updateLists(session, lists => lists.activate(list)));
	onList('ycode.git.removeChangelist', (session, list) => actions.removeChangelist(session, list));
	command('ycode.git.newChangelist', (row?: RowContext) => {
		// From a file's menu, the file moves to the new list.
		const session = active();
		return actions.newChangelist(session, row?.paths ? paths(targets(session, row)) : []);
	});

	command('ycode.git.refresh', async () => {
		await active().remote.status();
		await sessions.refresh();
		await logView.load(true);
	});
	command('ycode.git.selectRepository', async () => {
		const pick = await vscode.window.showQuickPick(sessions.all.map(session => ({ label: session.name, description: session.local.root, session })), { placeHolder: 'Select a repository' });
		if (pick) {
			sessions.select(pick.session);
		}
	});
	command('ycode.git.branches', (sourceControl?: vscode.SourceControl) => {
		// The status bar has one item per repository.
		const session = sessions.all.find(({ remote }) => remote.rootUri.toString() === sourceControl?.rootUri?.toString());
		if (session) {
			sessions.select(session);
		}
		return showBranches(active(), actions);
	});
	command('ycode.git.fetch', () => actions.fetch(active()));
	command('ycode.git.update', () => actions.update(active()));
	command('ycode.git.push', () => actions.push(active()));
	command('ycode.git.newBranch', () => actions.newBranch(active()));
	command('ycode.git.stashAll', () => actions.stash(active()));
	command('ycode.git.applyStash', (stash: Stash) => actions.useStash(active(), stash.hash, 'apply'));
	command('ycode.git.popStash', (stash: Stash) => actions.useStash(active(), stash.hash, 'pop'));
	command('ycode.git.dropStash', (stash: Stash) => actions.useStash(active(), stash.hash, 'drop'));

	command('ycode.git.showHistory', async (uri = vscode.window.activeTextEditor?.document.uri) => {
		const repository = uri && sessions.api.getRepository(uri);
		const session = repository && sessions.all.find(({ remote }) => remote.rootUri.toString() === repository.rootUri.toString());
		if (!session) {
			throw new Error('This file is not in a Git repository.');
		}
		sessions.select(session);
		await logView.showHistory(sessions.pathOf(session, uri)!);
	});

	const onCommit = (id: string, task: (session: Session, commit: Commit) => unknown) => command(id, (row: RowContext) => {
		const commit = row.hash && logView.findCommit(row.hash);
		return commit && task(active(), commit);
	});
	onCommit('ycode.git.commit.copyHash', (_, commit) => vscode.env.clipboard.writeText(commit.hash));
	onCommit('ycode.git.commit.checkout', (session, commit) => actions.checkout(session, commit.hash));
	onCommit('ycode.git.commit.newBranch', (session, commit) => actions.newBranch(session, commit.hash, commit.hash.slice(0, 8)));
	onCommit('ycode.git.commit.newTag', (session, commit) => actions.newTag(session, commit.hash));
	onCommit('ycode.git.commit.cherryPick', (session, commit) => actions.cherryPick(session, commit));
	onCommit('ycode.git.commit.revert', (session, commit) => actions.revert(session, commit));
	onCommit('ycode.git.commit.reset', (session, commit) => actions.reset(session, commit));
	onCommit('ycode.git.commit.undo', (session, commit) => actions.undoCommit(session, commit));

	const onRef = (id: string, task: (session: Session, ref: Ref) => unknown) => command(id, (row: RowContext) => {
		const ref = row.ref && logView.findRef(row.ref);
		return ref && task(active(), ref);
	});
	onRef('ycode.git.branch.checkout', (session, ref) => actions.checkout(session, ref));
	onRef('ycode.git.branch.newBranch', (session, ref) => actions.newBranch(session, ref.name, ref.label));
	onRef('ycode.git.branch.merge', (session, ref) => actions.merge(session, ref));
	onRef('ycode.git.branch.rebase', (session, ref) => actions.rebase(session, ref));
	onRef('ycode.git.branch.update', (session, ref) => actions.updateBranch(session, ref));
	onRef('ycode.git.branch.rename', (session, ref) => actions.renameBranch(session, ref));
	onRef('ycode.git.branch.delete', (session, ref) => actions.deleteRef(session, ref));
}

async function switchLayout(): Promise<void> {
	const current = layout();
	const items: (vscode.QuickPickItem & { layout: Layout })[] = [
		{ label: 'Android Studio', detail: 'Commit view with changelists and check boxes, Git window with branches and log.', layout: 'androidStudio' },
		{ label: 'VS Code', detail: 'Source Control view with staged changes.', layout: 'vscode' },
	];
	const pick = await vscode.window.showQuickPick(items.map(item => ({ ...item, description: item.layout === current ? 'current' : undefined })), { title: 'Git layout' });
	if (pick && pick.layout !== current) {
		await vscode.workspace.getConfiguration('ycode.git').update('layout', pick.layout, vscode.ConfigurationTarget.Global);
	}
}
