import { execFile } from 'node:child_process';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Checkpoint, FileSummary } from '../engine/wire';
import { Undo } from './undo';

const SCHEME = 'ycode-checkpoint';

interface Source {
	readonly folder: string;
	readonly ref: string;
	readonly file: string;
}

/** The engine saves the files around every run as Git refs, so the IDE's own diff editor can show what an agent did. */
export class CheckpointFiles implements vscode.TextDocumentContentProvider {
	register(): vscode.Disposable {
		return vscode.workspace.registerTextDocumentContentProvider(SCHEME, this);
	}

	async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const { folder, ref, file }: Source = JSON.parse(uri.query);
		const git = await gitPath();
		const show = (path: string) => new Promise<string | undefined>(resolve => {
			execFile(git, ['show', `${ref}:${path}`], { cwd: folder, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? undefined : stdout));
		});
		// Nothing on one side means that the file was added or deleted.
		return await show(`./${file}`) ?? await show(file) ?? '';
	}

	private uri(folder: string, checkpoint: Checkpoint, file: string): vscode.Uri {
		const source: Source = { folder, ref: checkpoint.ref, file };
		return vscode.Uri.file(path.join(folder, file)).with({ scheme: SCHEME, query: JSON.stringify(source) });
	}

	async openFile(folder: string, before: Checkpoint, after: Checkpoint, file: string): Promise<void> {
		await vscode.commands.executeCommand('vscode.diff', this.uri(folder, before, file), this.uri(folder, after, file), `${path.basename(file)} (Agent)`, { preview: true });
	}

	/** Returns whether the changes were taken back. */
	async undo(folder: string, before: Checkpoint, after: Checkpoint, files: readonly FileSummary[]): Promise<boolean> {
		const list = files.slice(0, 10).map(({ path: file }) => file).join('\n') + (files.length > 10 ? `\nand ${files.length - 10} more` : '');
		if (!await vscode.window.showWarningMessage('Undo these changes?', { modal: true, detail: `${list}\n\nOther edits stay as they are, and so does the conversation.` }, 'Undo')) {
			return false;
		}
		const undo = await Undo.create(await gitPath(), folder, before.ref, after.ref);
		if (await undo.reverse()) {
			return true;
		}
		if (!await vscode.window.showWarningMessage('These files were changed again since.', { modal: true, detail: 'Restoring them also loses the later edits.' }, 'Restore Anyway')) {
			return false;
		}
		await undo.restore();
		return true;
	}

	async openAll(folder: string, before: Checkpoint, after: Checkpoint, files: readonly FileSummary[]): Promise<void> {
		await vscode.commands.executeCommand('vscode.changes', 'Agent Changes', files.map(({ path: file }) => [vscode.Uri.file(path.join(folder, file)), this.uri(folder, before, file), this.uri(folder, after, file)]));
	}
}

/** The one that VS Code found, which need not be on the PATH. */
async function gitPath(): Promise<string> {
	try {
		return (await vscode.extensions.getExtension('vscode.git')!.activate()).getAPI(1).git.path;
	} catch {
		return 'git';
	}
}
