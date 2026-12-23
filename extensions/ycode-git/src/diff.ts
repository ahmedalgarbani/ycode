import * as path from 'node:path';
import * as vscode from 'vscode';
import { Change } from './model';
import { Session, Sessions } from './session';

/** Opens what a change did: a diff, or just the file when there is only one side. */
async function open(before: vscode.Uri | undefined, after: vscode.Uri | undefined, title: string, options: vscode.TextDocumentShowOptions): Promise<void> {
	if (before && after) {
		await vscode.commands.executeCommand('vscode.diff', before, after, title, options);
	} else {
		await vscode.commands.executeCommand('vscode.open', before ?? after, options, title);
	}
}

export async function openLocalChange(sessions: Sessions, session: Session, change: Change, options: vscode.TextDocumentShowOptions): Promise<void> {
	const file = sessions.uri(session, change.path);
	if (change.kind === 'conflict') {
		await vscode.commands.executeCommand('git.openMergeEditor', file);
		return;
	}
	const before = change.kind === 'added' || change.kind === 'untracked' ? undefined : sessions.api.toGitUri(sessions.uri(session, change.from ?? change.path), 'HEAD');
	await open(before, change.kind === 'deleted' ? undefined : file, `${path.posix.basename(change.path)} (Local Changes)`, options);
}

export async function openCommitChange(sessions: Sessions, session: Session, hash: string, change: Change, options: vscode.TextDocumentShowOptions): Promise<void> {
	const before = change.kind === 'added' ? undefined : sessions.api.toGitUri(sessions.uri(session, change.from ?? change.path), `${hash}^`);
	const after = change.kind === 'deleted' ? undefined : sessions.api.toGitUri(sessions.uri(session, change.path), hash);
	await open(before, after, `${path.posix.basename(change.path)} (${hash.slice(0, 8)})`, options);
}
