import * as vscode from 'vscode';
import { Actions } from './actions';
import { Ref } from './model';
import { Session } from './session';

type Item = vscode.QuickPickItem & { readonly run?: () => unknown };

const separator = (label: string): Item => ({ label, kind: vscode.QuickPickItemKind.Separator });

async function pick(items: Item[], title: string, placeHolder: string): Promise<void> {
	await (await vscode.window.showQuickPick(items, { title, placeHolder, matchOnDescription: true }))?.run?.();
}

/** The branch menu: common actions first, then every branch with its own actions. */
export async function showBranches(session: Session, actions: Actions): Promise<void> {
	const refs = await session.local.refs();
	const item = (ref: Ref): Item => ({
		label: `${ref.current ? '$(star-full)' : ref.kind === 'tag' ? '$(tag)' : '$(git-branch)'} ${ref.label}`,
		description: [ref.upstream?.replace('refs/remotes/', ''), ref.track].filter(Boolean).join(' · '),
		run: () => showBranchActions(session, actions, ref),
	});
	const of = (kind: Ref['kind']) => refs.filter(ref => ref.kind === kind).sort((a, b) => Number(b.current) - Number(a.current)).map(item);
	await pick([
		{ label: '$(arrow-down) Update Project…', run: () => actions.update(session) },
		{ label: '$(git-commit) Commit…', run: () => vscode.commands.executeCommand('ycode.git.commit.focus') },
		{ label: '$(repo-push) Push…', run: () => actions.push(session) },
		{ label: '$(add) New Branch…', run: () => actions.newBranch(session) },
		{ label: '$(refresh) Fetch', run: () => actions.fetch(session) },
		separator('Local'), ...of('local'),
		separator('Remote'), ...of('remote'),
		separator('Tags'), ...of('tag'),
	], 'Git Branches', 'Search for branches and actions');
}

async function showBranchActions(session: Session, actions: Actions, ref: Ref): Promise<void> {
	const current = session.snapshot?.status.branch ?? 'HEAD';
	await pick([
		...ref.current ? [] : [{ label: '$(check) Checkout', run: () => actions.checkout(session, ref) }],
		{ label: `$(add) New Branch from “${ref.label}”…`, run: () => actions.newBranch(session, ref.name, ref.label) },
		...ref.current ? [] : [
			separator(''),
			{ label: `$(git-merge) Merge “${ref.label}” into “${current}”`, run: () => actions.merge(session, ref) },
			{ label: `$(git-pull-request) Rebase “${current}” onto “${ref.label}”`, run: () => actions.rebase(session, ref) },
		],
		separator(''),
		...ref.kind === 'local' && ref.upstream ? [{ label: '$(arrow-down) Update', run: () => actions.updateBranch(session, ref) }] : [],
		...ref.current ? [{ label: '$(repo-push) Push…', run: () => actions.push(session) }] : [],
		...ref.kind === 'local' ? [{ label: '$(edit) Rename…', run: () => actions.renameBranch(session, ref) }] : [],
		...ref.current ? [] : [{ label: '$(trash) Delete', run: () => actions.deleteRef(session, ref) }],
	], ref.label, 'Choose an action');
}
