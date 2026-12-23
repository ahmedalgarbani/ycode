import * as path from 'node:path';
import * as vscode from 'vscode';

/** Agents run on this machine, so only folders on its disk can be used. */
export function localFolders(): vscode.WorkspaceFolder[] {
	return (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
}

export const relativeTo = (folder: vscode.WorkspaceFolder, uri: vscode.Uri) =>
	path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
