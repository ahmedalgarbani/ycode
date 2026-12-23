import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { continuationPrompt, fileName, toJson, toMarkdown } from './conversations/render';
import { Conversation, ListResult, Roots, Summary } from './conversations/types';
import type { WorkerRequest } from './conversations/worker';

type Item = vscode.QuickPickItem & { readonly summary: Summary };
type Request<T extends WorkerRequest = WorkerRequest> = T extends WorkerRequest ? Omit<T, 'roots'> : never;

/** Export conversations from the AI tools on this machine, or carry one on with an agent here. */
export class ConversationLibrary {
	private readonly roots: Roots;

	constructor(private readonly dataDir: string) {
		const home = os.homedir();
		const appData = process.platform === 'win32' ? process.env['APPDATA'] ?? path.join(home, 'AppData', 'Roaming')
			: process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
				: process.env['XDG_CONFIG_HOME'] ?? path.join(home, '.config');
		this.roots = { home, appData, ycodeData: dataDir };
	}

	async export(): Promise<void> {
		const found = await this.list();
		if (!found) {
			return;
		}
		const sources = [...new Set(found.map(summary => summary.source))];
		let chosen = found;
		if (sources.length > 1) {
			const all = { label: 'All tools', description: `${found.length}`, source: undefined as string | undefined };
			const pick = await vscode.window.showQuickPick([all, ...sources.map(source => ({ label: source, description: `${found.filter(summary => summary.source === source).length}`, source }))], { title: 'Export conversations', placeHolder: 'From which tool?' });
			if (!pick) {
				return;
			}
			chosen = pick.source ? found.filter(summary => summary.source === pick.source) : found;
		}
		const items = await vscode.window.showQuickPick(toItems(chosen), { title: 'Export conversations', placeHolder: 'Select the conversations to export (the box at the top selects all)', canPickMany: true, matchOnDescription: true, matchOnDetail: true });
		if (!items?.length) {
			return;
		}
		const format = await vscode.window.showQuickPick([
			{ label: 'Markdown', detail: 'To read, share, or give to another agent.', write: toMarkdown, extension: 'md' },
			{ label: 'JSON', detail: 'To process with other programs.', write: toJson, extension: 'json' },
		], { title: 'Export conversations', placeHolder: 'Format' });
		const folder = format && (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: 'Export Here', title: 'Conversations can contain secrets. Choose where to save them.' }))?.[0];
		if (!folder) {
			return;
		}
		const failed: string[] = [];
		const written: vscode.Uri[] = [];
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Exporting conversations', cancellable: true }, async (progress, token) => {
			for (const { summary } of items) {
				if (token.isCancellationRequested) {
					break;
				}
				progress.report({ message: summary.title, increment: 100 / items.length });
				try {
					const conversation = await this.read(summary);
					const target = vscode.Uri.joinPath(folder, fileName(conversation, format.extension));
					await vscode.workspace.fs.writeFile(target, Buffer.from(format.write(conversation)));
					written.push(target);
				} catch (error) {
					failed.push(`${summary.title}: ${error instanceof Error ? error.message : error}`);
				}
			}
		});
		if (failed.length) {
			void vscode.window.showWarningMessage(`${failed.length} conversation(s) could not be exported.`, { modal: true, detail: failed.slice(0, 10).join('\n') });
		}
		if (written.length && await vscode.window.showInformationMessage(`Exported ${written.length} conversation(s) to ${folder.fsPath}.`, written.length === 1 ? 'Open' : 'Show Folder')) {
			await (written.length === 1 ? vscode.window.showTextDocument(written[0]) : vscode.commands.executeCommand('revealFileInOS', written[0]));
		}
	}

	/** Lets the user pick a conversation and returns what to tell a new agent about it. */
	async pickToContinue(): Promise<{ readonly prompt: string; readonly title: string } | undefined> {
		const found = await this.list();
		const pick = found && await vscode.window.showQuickPick(toItems(found), { title: 'Continue a conversation here', placeHolder: 'Its text is sent to the agent and model you use in YCode', matchOnDescription: true, matchOnDetail: true });
		if (!pick) {
			return undefined;
		}
		const conversation = await this.read(pick.summary);
		const file = path.join(this.dataDir, 'imports', fileName(conversation, 'md'));
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, toMarkdown(conversation), { mode: 0o600 });
		return { prompt: continuationPrompt(conversation, file), title: conversation.title };
	}

	private async list(): Promise<Summary[] | undefined> {
		const { conversations, notes } = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Looking for conversations' }, () => this.run<ListResult>({ action: 'list' }));
		if (notes.length) {
			void vscode.window.showInformationMessage(notes.join(' '));
		}
		if (conversations.length === 0) {
			void vscode.window.showInformationMessage('No readable conversations were found on this computer.');
			return undefined;
		}
		return conversations;
	}

	private read(summary: Summary): Promise<Conversation> {
		return this.run<Conversation>({ action: 'read', summary });
	}

	private run<T>(request: Request): Promise<T> {
		return new Promise((resolve, reject) => {
			const child = spawn(process.execPath, [path.join(__dirname, 'conversations', 'worker.js')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true });
			const output: Buffer[] = [];
			let errors = '';
			child.stdout.on('data', chunk => output.push(chunk));
			child.stderr.on('data', chunk => errors += chunk);
			child.once('error', reject);
			child.once('close', code => code === 0
				? resolve(JSON.parse(Buffer.concat(output).toString('utf8')))
				: reject(new Error(errors.trim().split('\n').at(-1) || `Reading conversations failed (${code}).`)));
			child.stdin.on('error', () => { /* reported by close */ });
			child.stdin.end(JSON.stringify({ roots: this.roots, ...request }));
		});
	}
}

function toItems(summaries: readonly Summary[]): Item[] {
	return summaries.map(summary => ({
		label: summary.title,
		description: summary.source,
		detail: [new Date(summary.updatedAt).toLocaleString(), summary.workspace].filter(Boolean).join(' · '),
		summary,
	}));
}
