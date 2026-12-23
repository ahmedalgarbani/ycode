import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { AdvancedSettings, AgentManager, AgentPanel, CreateChat, errorMessage } from './agentView';
import { Chat } from './chat/chat';
import { CheckpointFiles } from './chat/checkpoints';
import { ConversationLibrary } from './conversationCommands';
import { RpcError } from './engine/rpc';
import { localFolders, relativeTo } from './folders';
import { CodeContext, fixPrompt, Problem, REVIEW_PROMPT } from './prompts';
import { AgentService } from './service';
import { ThreadChange, threadPhase } from './threads';
import { Node, ThreadsView } from './threadsView';

const SEVERITY = ['error', 'warning', 'info', 'hint'];

export function activate(context: vscode.ExtensionContext): void {
	const log = vscode.window.createOutputChannel('YCode Agents', { log: true });
	const service = new AgentService(context, log);
	const checkpoints = new CheckpointFiles();

	const run = async (task: () => unknown) => {
		try {
			await task();
		} catch (error) {
			log.error(errorMessage(error), error instanceof RpcError ? JSON.stringify(error.cause) : '');
			if (await vscode.window.showErrorMessage(errorMessage(error), 'Show Log')) {
				log.show();
			}
		}
	};
	const createChat: CreateChat = (webview, wide, onTitle) => new Chat(webview, context.extensionUri, service, checkpoints, wide, run, onTitle);
	const panel = new AgentPanel(createChat);
	const manager = new AgentManager(createChat);
	const advanced = new AdvancedSettings(service);
	const conversations = new ConversationLibrary(service.dataDir);
	let panelWasVisible = false;
	const threads = new ThreadsView(service, change => void notify(change));

	const openThread = (threadId: string, place: AgentPanel | AgentManager = panel) => place.show(chat => chat.open(threadId));

	async function notify({ thread, phase }: ThreadChange): Promise<void> {
		const inView = vscode.window.state.focused && [panel.currentThread, manager.currentThread].includes(thread.threadId);
		if (inView || !vscode.workspace.getConfiguration('ycode.agents').get('notifications', true)) {
			return;
		}
		const message = { attention: 'is waiting for your answer', failed: 'failed', done: 'finished' }[phase];
		const show = phase === 'done' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
		if (await show(`Agent “${thread.title}” ${message}.`, 'Open')) {
			await openThread(thread.threadId);
		}
	}

	/** Starts a chat and shows it. While no agent is ready, the panel helps to get one and keeps the text. */
	async function start(folder: vscode.WorkspaceFolder, text: string, title: string): Promise<void> {
		const threadId = service.isInstalled ? await vscode.window.withProgress({ location: { viewId: AgentPanel.viewId } }, () => service.startThread(folder.uri.fsPath, { text, title })) : undefined;
		await panel.show(chat => {
			chat.open(threadId);
			if (!threadId) {
				chat.draft(text);
			}
		});
	}

	async function askSelection(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		const folder = editor && localFolder(editor.document.uri);
		if (!editor || !folder) {
			void vscode.window.showInformationMessage('Open a file from this workspace first.');
			return;
		}
		const code = codeContext(folder, editor.document, editor.selection);
		await panel.show(chat => chat.addContext(code));
	}

	async function fixProblems(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[]): Promise<void> {
		const folder = localFolder(uri);
		if (!folder) {
			return;
		}
		const document = await vscode.workspace.openTextDocument(uri);
		const range = diagnostics.map(diagnostic => diagnostic.range).reduce((all, next) => all.union(next));
		const problems = diagnostics.map((diagnostic): Problem => ({
			line: diagnostic.range.start.line + 1,
			message: diagnostic.message,
			severity: SEVERITY[diagnostic.severity],
			source: diagnostic.source,
		}));
		await start(folder, fixPrompt(codeContext(folder, document, range), problems), `Fix: ${diagnostics[0].message}`.slice(0, 80));
	}

	async function reviewChanges(): Promise<void> {
		const folder = await pickFolder();
		if (folder) {
			await start(folder, REVIEW_PROMPT, 'Review uncommitted changes');
		}
	}

	async function continueConversation(): Promise<void> {
		const folder = await pickFolder();
		const picked = folder && await conversations.pickToContinue();
		if (folder && picked) {
			await start(folder, picked.prompt, picked.title);
		}
	}

	async function showHistory(): Promise<void> {
		await service.connect();
		const items = threads.allThreads().map(thread => ({ label: thread.title, description: threadPhase(thread) === 'done' ? undefined : threadPhase(thread), detail: new Date(thread.updatedAt).toLocaleString(), thread }));
		const pick = await vscode.window.showQuickPick(items, { title: 'Chats', placeHolder: items.length ? 'Search chats' : 'No chats yet' });
		if (pick) {
			await openThread(pick.thread.threadId);
		}
	}

	/** Rows of the tree and of the manager's list name their thread differently. */
	const threadOf = (row: Node | { threadId: string }) => {
		const id = 'threadId' in row ? row.threadId : row.kind === 'thread' ? row.thread.threadId : undefined;
		return id === undefined ? undefined : service.engine?.threads.get(id);
	};

	async function renameThread(row: Node | { threadId: string }): Promise<void> {
		const thread = threadOf(row);
		const title = thread && await vscode.window.showInputBox({ title: 'Rename chat', value: thread.title });
		if (thread && title?.trim()) {
			await service.engine?.rename(thread.id, title.trim());
		}
	}

	async function deleteThread(row: Node | { threadId: string }): Promise<void> {
		const thread = threadOf(row);
		const answer = thread && await vscode.window.showWarningMessage(`Delete “${thread.title}”?`, { modal: true, detail: 'The conversation is deleted. Files stay as they are.' }, 'Delete');
		if (thread && answer) {
			await service.engine?.delete(thread.id);
		}
	}

	/** AGENTS.md is the file most agents read their standing instructions from. */
	async function editRules(): Promise<void> {
		const folder = await pickFolder();
		if (!folder) {
			return;
		}
		const file = vscode.Uri.joinPath(folder.uri, 'AGENTS.md');
		const exists = fs.existsSync(file.fsPath);
		const document = await vscode.workspace.openTextDocument(exists ? file : file.with({ scheme: 'untitled' }));
		const editor = await vscode.window.showTextDocument(document);
		if (!exists && document.getText() === '') {
			await editor.insertSnippet(new vscode.SnippetString('# Rules for agents\n\n- ${1:How to build and test this project}\n- ${2:Conventions to follow}\n- ${3:Things never to do}\n'));
		}
	}

	/** The manager has the whole window to itself, like a second mode; the panel comes back with the code. */
	async function openManager(): Promise<void> {
		panelWasVisible = panel.isVisible;
		const { currentThread } = panel;
		await manager.show(chat => currentThread && chat.open(currentThread));
		if (panelWasVisible) {
			await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
		}
	}

	async function toggleManager(): Promise<void> {
		if (!manager.isActive) {
			return openManager();
		}
		manager.close();
		if (panelWasVisible) {
			await panel.show();
		}
	}

	async function stop(verb: 'Stop' | 'Restart'): Promise<boolean> {
		const answer = await vscode.window.showWarningMessage(`${verb} agents?`, { modal: true, detail: 'Agents working in every YCode window will be interrupted.' }, verb);
		if (answer) {
			await service.stop();
		}
		return !!answer;
	}

	const command = (id: string, task: (...args: any[]) => unknown) => vscode.commands.registerCommand(id, (...args) => run(() => task(...args)));

	context.subscriptions.push(
		log, service, threads, checkpoints.register(),
		vscode.window.registerWebviewViewProvider(AgentPanel.viewId, panel, { webviewOptions: { retainContextWhenHidden: true } }),
		vscode.window.registerWebviewPanelSerializer(AgentManager.viewType, manager),
		vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, new FixProvider(), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
		command('ycode.agents.openManager', openManager),
		command('ycode.agents.toggleManager', toggleManager),
		command('ycode.agents.togglePanel', () => panel.isVisible ? vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar') : panel.show()),
		command('ycode.agents.newTask', () => (manager.isActive ? manager : panel).show(chat => chat.open(undefined))),
		command('ycode.agents.showHistory', showHistory),
		command('ycode.agents.manageAgents', () => panel.show(chat => chat.showAgents())),
		command('ycode.agents.askSelection', askSelection),
		command('ycode.agents.fixProblems', fixProblems),
		command('ycode.agents.reviewChanges', reviewChanges),
		command('ycode.agents.exportConversations', () => conversations.export()),
		command('ycode.agents.continueConversation', continueConversation),
		command('ycode.agents.editRules', editRules),
		command('ycode.agents.openThread', (node: Node) => node.kind === 'thread' ? openThread(node.thread.threadId) : undefined),
		command('ycode.agents.openThreadInManager', (node: Node) => node.kind === 'thread' ? openThread(node.thread.threadId, manager) : undefined),
		command('ycode.agents.renameThread', renameThread),
		command('ycode.agents.archiveThread', (row: Node | { threadId: string }) => threadOf(row) && service.engine?.archive(threadOf(row)!.id)),
		command('ycode.agents.deleteThread', deleteThread),
		command('ycode.agents.openSettings', () => advanced.open()),
		command('ycode.agents.stopEngine', () => stop('Stop')),
		command('ycode.agents.restartEngine', async () => await stop('Restart') && service.connect()),
		vscode.commands.registerCommand('ycode.agents.runningCount', () => service.runningCount),
		command('ycode.agents.showLog', () => log.show()),
	);
}

class FixProvider implements vscode.CodeActionProvider {
	provideCodeActions(document: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
		if (context.diagnostics.length === 0 || !localFolder(document.uri)) {
			return [];
		}
		const action = new vscode.CodeAction('Fix with Agent', vscode.CodeActionKind.QuickFix);
		action.diagnostics = [...context.diagnostics];
		action.command = { command: 'ycode.agents.fixProblems', title: action.title, arguments: [document.uri, context.diagnostics] };
		return [action];
	}
}

function localFolder(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
	return uri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
}

function codeContext(folder: vscode.WorkspaceFolder, document: vscode.TextDocument, range: vscode.Range): CodeContext {
	// An empty selection means the line under the cursor; whole lines keep the indentation.
	const start = range.start.line;
	const end = range.end.character === 0 && range.end.line > start ? range.end.line - 1 : range.end.line;
	return {
		file: relativeTo(folder, document.uri),
		startLine: start + 1,
		endLine: end + 1,
		languageId: document.languageId,
		text: document.getText(new vscode.Range(start, 0, end, document.lineAt(end).text.length)),
		unsaved: document.isDirty,
	};
}

async function pickFolder(): Promise<vscode.WorkspaceFolder | undefined> {
	const folders = localFolders();
	if (folders.length === 0) {
		if (await vscode.window.showInformationMessage('Agents work in a folder. Open one first.', 'Open Folder')) {
			await vscode.commands.executeCommand('workbench.action.files.openFolder');
		}
		return undefined;
	}
	if (folders.length === 1) {
		return folders[0];
	}
	const active = vscode.window.activeTextEditor && localFolder(vscode.window.activeTextEditor.document.uri);
	const items = folders.map(folder => ({ label: folder.name, description: folder.uri.fsPath, folder }));
	items.sort((a, b) => Number(b.folder === active) - Number(a.folder === active));
	return (await vscode.window.showQuickPick(items, { placeHolder: 'Which folder?' }))?.folder;
}

export function deactivate(): void { /* everything is in context.subscriptions */ }
