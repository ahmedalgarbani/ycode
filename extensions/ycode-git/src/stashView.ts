import * as vscode from 'vscode';
import { Stash } from './model';
import { Sessions } from './session';

export class StashView implements vscode.TreeDataProvider<Stash> {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.changed.event;

	constructor(private readonly sessions: Sessions) {
		sessions.onDidChange(() => this.changed.fire());
	}

	getChildren(parent?: Stash): Stash[] {
		return parent ? [] : [...this.sessions.active?.snapshot?.stashes ?? []];
	}

	getTreeItem(stash: Stash): vscode.TreeItem {
		const item = new vscode.TreeItem(stash.message.replace(/^On [^:]+: /, ''));
		item.id = stash.hash;
		item.description = new Date(stash.date * 1000).toLocaleString();
		item.iconPath = new vscode.ThemeIcon('archive');
		item.contextValue = 'stash';
		return item;
	}
}
