import * as vscode from 'vscode';
import { localFolders } from './folders';
import { AgentService } from './service';
import { sortThreads, Thread, threadChanges, ThreadChange, threadPhase, ThreadPhase, toThread } from './threads';

const ICONS: Record<ThreadPhase, vscode.ThemeIcon> = {
	attention: new vscode.ThemeIcon('bell-dot', new vscode.ThemeColor('notificationsWarningIcon.foreground')),
	running: new vscode.ThemeIcon('loading~spin'),
	failed: new vscode.ThemeIcon('error', new vscode.ThemeColor('notificationsErrorIcon.foreground')),
	done: new vscode.ThemeIcon('pass'),
};

const LABELS: Record<ThreadPhase, string> = { attention: 'needs your answer', running: 'running', failed: 'failed', done: 'done' };

export type Node = { readonly kind: 'folder'; readonly folder: vscode.WorkspaceFolder } | { readonly kind: 'thread'; readonly thread: Thread };

/** Threads of the open folders: the tree, the status bar entry and the notifications. */
export class ThreadsView implements vscode.TreeDataProvider<Node>, vscode.Disposable {
	private readonly changed = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this.changed.event;
	private readonly tree: vscode.TreeView<Node>;
	private readonly status = vscode.window.createStatusBarItem('ycode.agents.status', vscode.StatusBarAlignment.Left, 0);
	private phases = new Map<string, ThreadPhase>();
	private readonly disposables: vscode.Disposable[];

	constructor(private readonly service: AgentService, private readonly onThreadChanged: (change: ThreadChange) => void) {
		this.tree = vscode.window.createTreeView('ycode.agents.threads', { treeDataProvider: this });
		this.status.name = 'Agents';
		this.status.command = 'ycode.agents.openManager';
		this.disposables = [
			this.changed, this.tree, this.status,
			service.onDidChange(what => what !== 'providers' && this.refresh()),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.refresh()),
		];
		this.render();
	}

	allThreads(folder?: vscode.WorkspaceFolder): Thread[] {
		return sortThreads(this.service.threadsOf(folder?.uri.fsPath).map(toThread));
	}

	private refresh(): void {
		const all = this.service.threadsOf().map(toThread);
		const changes = threadChanges(this.phases, all);
		this.phases = new Map(all.map(thread => [thread.threadId, threadPhase(thread)]));
		changes.forEach(this.onThreadChanged);
		this.render();
	}

	private render(): void {
		const count = (phase: ThreadPhase) => this.allThreads().filter(thread => threadPhase(thread) === phase).length;
		const running = count('running');
		const attention = count('attention');
		const parts = [running && `${running} running`, attention && `${attention} waiting for you`].filter(Boolean);
		this.status.text = `$(${running ? 'loading~spin' : 'organization'}) ${parts.length ? parts.join(', ') : 'Agents'}`;
		this.status.tooltip = 'Open Agent Manager';
		this.status.backgroundColor = attention ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
		this.status.show();
		this.tree.badge = attention ? { value: attention, tooltip: `${attention} waiting for you` } : undefined;
		this.changed.fire();
	}

	getChildren(node?: Node): Node[] {
		const folders = localFolders();
		if (!node && folders.length > 1) {
			return folders.map(folder => ({ kind: 'folder', folder }));
		}
		return this.allThreads(node?.kind === 'folder' ? node.folder : undefined).map(thread => ({ kind: 'thread', thread }));
	}

	getTreeItem(node: Node): vscode.TreeItem {
		if (node.kind === 'folder') {
			return new vscode.TreeItem(node.folder.name, vscode.TreeItemCollapsibleState.Expanded);
		}
		const { thread } = node;
		const phase = threadPhase(thread);
		const item = new vscode.TreeItem(thread.title);
		item.id = thread.threadId;
		item.iconPath = ICONS[phase];
		item.description = phase === 'done' ? thread.model : LABELS[phase];
		item.tooltip = `${thread.title}\n${LABELS[phase]} · ${thread.providerInstanceId} / ${thread.model}\n${new Date(thread.updatedAt).toLocaleString()}`;
		item.contextValue = 'thread';
		item.command = { command: 'ycode.agents.openThread', title: 'Open', arguments: [node] };
		return item;
	}

	dispose(): void {
		vscode.Disposable.from(...this.disposables).dispose();
	}
}
