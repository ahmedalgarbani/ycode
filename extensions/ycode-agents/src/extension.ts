import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AgentManager, AgentPanel, errorMessage } from './agentView';
import { ConversationLibrary } from './conversationCommands';
import { localFolders, relativeTo } from './folders';
import { CodeContext, codePrompt, fixPrompt, Problem, REVIEW_PROMPT } from './prompts';
import { AgentService } from './service';
import { Thread, ThreadChange, threadPhase } from './threads';
import { Node, ThreadsView } from './threadsView';

const SEVERITY = ['error', 'warning', 'info', 'hint'];

export function activate(context: vscode.ExtensionContext): void {
	const log = vscode.window.createOutputChannel('YCode Agents', { log: true });
	const service = new AgentService(context, log);
	const panel = new AgentPanel(service);
	const manager = new AgentManager(service);
	const conversations = new ConversationLibrary(service.dataDir);
	let panelWasVisible = false;
	const threads = new ThreadsView(service, change => void notify(change));

	async function openThread(threadId: string, place: AgentPanel | AgentManager = panel): Promise<void> {
		await place.open(await service.threadUrl(threadId));
	}

	async function notify({ thread, phase }: ThreadChange): Promise<void> {
		if (!vscode.workspace.getConfiguration('ycode.agents').get('notifications', true)) {
			return;
		}
		const message = { attention: 'is waiting for your answer', failed: 'failed', done: 'finished' }[phase];
		const show = phase === 'done' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage;
		if (await show(`Agent “${thread.title}” ${message}.`, 'Open')) {
			await openThread(thread.threadId);
		}
	}

	/** Returns false when the engine still has to be downloaded; the panel then explains and offers it. */
	async function ready(): Promise<boolean> {
		if (service.isInstalled) {
			return true;
		}
		await panel.open();
		return false;
	}

	/** Starts a thread and shows it. The user has already seen and confirmed the prompt or picked the action. */
	async function start(folder: vscode.WorkspaceFolder, prompt: string, options?: { title?: string; worktreeBase?: string }): Promise<void> {
		const result = await vscode.window.withProgress({ location: { viewId: AgentPanel.viewId } }, () => service.startThread(folder.uri.fsPath, prompt, options));
		if (result.kind === 'started') {
			await openThread(result.threadId);
			void threads.refresh();
			return;
		}
		// The page has the model picker; carry the text over as a draft.
		await panel.open(`/new?prompt=${encodeURIComponent(prompt.slice(0, 8_000))}`);
		void vscode.window.showInformationMessage(`No model has been used yet. Choose “${folder.name}”${options?.worktreeBase ? ', a new worktree' : ''} and a model in the agent panel, then send. Later tasks reuse that model.`);
	}

	/** A running thread gets the prompt as a follow-up; otherwise the user chooses. */
	async function sendOrStart(folder: vscode.WorkspaceFolder, prompt: string, title?: string): Promise<void> {
		await threads.refresh();
		const existing = threads.allThreads(folder).slice(0, 20);
		if (existing.length === 0) {
			return start(folder, prompt, { title });
		}
		const items: (vscode.QuickPickItem & { thread?: Thread })[] = [
			{ label: '$(add) New thread', detail: folder.name },
			{ label: 'Continue a thread', kind: vscode.QuickPickItemKind.Separator },
			...existing.map(thread => ({ label: thread.title, description: threadPhase(thread) === 'running' ? 'running' : thread.model, thread })),
		];
		const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Where should this go?' });
		if (!pick) {
			return;
		}
		if (!pick.thread) {
			return start(folder, prompt, { title });
		}
		await service.sendToThread(pick.thread.threadId, prompt);
		await openThread(pick.thread.threadId);
	}

	async function newTask(): Promise<void> {
		const folder = await pickFolder();
		if (!folder || !await ready()) {
			return;
		}
		const prompt = await vscode.window.showInputBox({ title: `New agent task in ${folder.name}`, prompt: 'Describe the outcome you want', ignoreFocusOut: true });
		if (!prompt?.trim()) {
			return;
		}
		const isRepository = fs.existsSync(path.join(folder.uri.fsPath, '.git'));
		const place = isRepository ? await vscode.window.showQuickPick([
			{ label: '$(folder) This folder', detail: 'The agent edits the files you have open.', worktreeBase: undefined },
			{ label: '$(git-branch) New worktree', detail: 'The agent works on its own branch in a separate copy, so several tasks can run at once.', worktreeBase: 'HEAD' },
		], { placeHolder: 'Where should the agent work?', ignoreFocusOut: true }) : { worktreeBase: undefined };
		if (place) {
			await start(folder, prompt, { worktreeBase: place.worktreeBase });
		}
	}

	async function askSelection(): Promise<void> {
		const editor = vscode.window.activeTextEditor;
		const folder = editor && localFolder(editor.document.uri);
		if (!editor || !folder) {
			void vscode.window.showInformationMessage('Open a file from this workspace first.');
			return;
		}
		if (!await ready()) {
			return;
		}
		const code = codeContext(folder, editor.document, editor.selection);
		const instruction = await vscode.window.showInputBox({ title: `Ask agent about ${code.file}`, prompt: 'What should the agent do with this code?', ignoreFocusOut: true });
		if (instruction?.trim()) {
			await sendOrStart(folder, codePrompt(instruction, code), instruction.trim().slice(0, 80));
		}
	}

	async function fixProblems(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[]): Promise<void> {
		const folder = localFolder(uri);
		if (!folder || !await ready()) {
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
		await sendOrStart(folder, fixPrompt(codeContext(folder, document, range), problems), `Fix: ${diagnostics[0].message}`.slice(0, 80));
	}

	async function reviewChanges(): Promise<void> {
		const folder = await pickFolder();
		if (folder && await ready()) {
			await start(folder, REVIEW_PROMPT, { title: 'Review uncommitted changes' });
		}
	}

	async function continueConversation(): Promise<void> {
		const folder = await pickFolder();
		if (!folder || !await ready()) {
			return;
		}
		const picked = await conversations.pickToContinue();
		if (picked) {
			await start(folder, picked.prompt, { title: picked.title });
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
	async function openManager(target?: string): Promise<void> {
		panelWasVisible = panel.isVisible;
		await manager.open(target);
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
			await panel.open();
		}
	}

	const command = (id: string, run: (...args: any[]) => unknown) => vscode.commands.registerCommand(id, async (...args) => {
		try {
			await run(...args);
		} catch (error) {
			log.error(errorMessage(error));
			if (await vscode.window.showErrorMessage(errorMessage(error), 'Show Log')) {
				log.show();
			}
		}
	});

	context.subscriptions.push(
		log, service, threads,
		vscode.window.registerWebviewViewProvider(AgentPanel.viewId, panel, { webviewOptions: { retainContextWhenHidden: true } }),
		vscode.window.registerWebviewPanelSerializer(AgentManager.viewType, manager),
		vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, new FixProvider(), { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
		command('ycode.agents.openManager', () => openManager()),
		command('ycode.agents.toggleManager', toggleManager),
		command('ycode.agents.togglePanel', () => panel.isVisible ? vscode.commands.executeCommand('workbench.action.toggleAuxiliaryBar') : panel.open()),
		command('ycode.agents.newTask', newTask),
		command('ycode.agents.askSelection', askSelection),
		command('ycode.agents.fixProblems', fixProblems),
		command('ycode.agents.reviewChanges', reviewChanges),
		command('ycode.agents.exportConversations', () => conversations.export()),
		command('ycode.agents.continueConversation', continueConversation),
		command('ycode.agents.editRules', editRules),
		command('ycode.agents.openThread', (node: Node) => node.kind === 'thread' ? openThread(node.thread.threadId) : undefined),
		command('ycode.agents.openThreadInManager', (node: Node) => node.kind === 'thread' ? openThread(node.thread.threadId, manager) : undefined),
		command('ycode.agents.refreshThreads', () => threads.refresh()),
		command('ycode.agents.openSettings', () => openManager('/settings/providers')),
		command('ycode.agents.stopEngine', async () => {
			const answer = await vscode.window.showWarningMessage('Stop the agent engine?', { modal: true, detail: 'Agents running in every YCode window will be interrupted.' }, 'Stop');
			if (answer) {
				await service.stop();
			}
		}),
		command('ycode.agents.restartEngine', async () => {
			const answer = await vscode.window.showWarningMessage('Restart the agent engine?', { modal: true, detail: 'Agents running in every YCode window will be interrupted.' }, 'Restart');
			if (answer) {
				await service.stop();
				await Promise.all([panel.reload(), manager.reload()]);
			}
		}),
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
