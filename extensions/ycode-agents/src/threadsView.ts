import * as vscode from 'vscode';
import { localFolders } from './folders';
import { AgentService } from './service';
import { sortThreads, Thread, threadChanges, ThreadChange, threadPhase, ThreadPhase } from './threads';

const ACTIVE_POLL_MS = 4_000;
const IDLE_POLL_MS = 30_000;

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
	private readonly threads = new Map<string, Thread[]>();
	private phases = new Map<string, ThreadPhase>();
	private timer: NodeJS.Timeout | undefined;
	private refreshing: Promise<void> | undefined;
	private disposed = false;
	private readonly disposables: vscode.Disposable[];

	constructor(private readonly service: AgentService, private readonly onThreadChanged: (change: ThreadChange) => void) {
		this.tree = vscode.window.createTreeView('ycode.agents.threads', { treeDataProvider: this });
		this.status.name = 'Agents';
		this.status.command = 'ycode.agents.openManager';
		this.disposables = [
			this.changed, this.tree, this.status,
			service.onDidDisconnect(() => this.render()),
			service.onDidPrepare(() => void this.refresh()),
			vscode.workspace.onDidChangeWorkspaceFolders(() => void this.refresh()),
			vscode.window.onDidChangeWindowState(state => state.focused && void this.refresh()),
		];
		this.render();
	}

	allThreads(folder?: vscode.WorkspaceFolder): Thread[] {
		return sortThreads(folder ? this.threads.get(folder.uri.fsPath) ?? [] : [...this.threads.values()].flat());
	}

	refresh(): Promise<void> {
		return this.refreshing ??= this.load().finally(() => {
			this.refreshing = undefined;
			this.schedule();
		});
	}

	private async load(): Promise<void> {
		// Listing would start the engine. Only opening a view or running a command does that.
		if (this.service.isConnected) {
			const folders = localFolders();
			const lists = await Promise.allSettled(folders.map(folder => this.service.listThreads(folder.uri.fsPath)));
			for (const [index, list] of lists.entries()) {
				if (list.status === 'fulfilled') {
					this.threads.set(folders[index].uri.fsPath, list.value);
				} else {
					this.service.log.warn(`Could not list threads: ${list.reason}`);
				}
			}
			for (const key of this.threads.keys()) {
				if (!folders.some(folder => folder.uri.fsPath === key)) {
					this.threads.delete(key);
				}
			}
			const all = [...this.threads.values()].flat();
			const changes = threadChanges(this.phases, all);
			this.phases = new Map(all.map(thread => [thread.threadId, threadPhase(thread)]));
			changes.forEach(this.onThreadChanged);
		}
		if (!this.disposed) {
			this.render();
		}
	}

	private schedule(): void {
		clearTimeout(this.timer);
		if (this.disposed) {
			return;
		}
		const active = vscode.window.state.focused || [...this.phases.values()].includes('running');
		this.timer = setTimeout(() => void this.refresh(), active ? ACTIVE_POLL_MS : IDLE_POLL_MS);
	}

	private render(): void {
		const count = (phase: ThreadPhase) => this.allThreads().filter(thread => threadPhase(thread) === phase).length;
		const running = this.service.isConnected ? count('running') : 0;
		const attention = this.service.isConnected ? count('attention') : 0;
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
		this.disposed = true;
		clearTimeout(this.timer);
		vscode.Disposable.from(...this.disposables).dispose();
	}
}
