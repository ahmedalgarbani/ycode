import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { linkToOpen, shortcutCommand } from './protocol';
import { AgentService } from './service';

/** One webview showing the engine's interface, or how to get there when it is not running yet. */
class AgentFrame {
	private readonly disposables: vscode.Disposable[] = [];
	/** Incremented on every navigation, so a slow start cannot replace a newer page. */
	private generation = 0;
	private target = '/';

	constructor(private readonly webview: vscode.Webview, private readonly service: AgentService) {
		webview.options = { enableScripts: true, localResourceRoots: [] };
		this.disposables.push(
			webview.onDidReceiveMessage(message => this.onMessage(message)),
			service.onDidDisconnect(() => this.renderStatus('The agent engine stopped.', 'Start again', 'start')),
		);
	}

	async show(target = this.target): Promise<void> {
		this.target = target;
		const generation = ++this.generation;
		if (!this.service.isInstalled) {
			this.renderStatus('YCode runs coding agents through the open-source T3 Code engine (MIT). It is downloaded once from its official GitHub release and takes about 550 MB. You use your own Claude Code, Codex, OpenCode or other agent sign-in.', 'Download engine', 'install');
			return;
		}
		this.renderStatus('Starting agents…');
		try {
			const url = await this.service.openUrl(target);
			if (generation === this.generation) {
				this.renderFrame(url);
			}
		} catch (error) {
			if (generation === this.generation) {
				this.renderStatus(errorMessage(error), 'Try again', 'start');
			}
		}
	}

	private async install(): Promise<void> {
		const generation = ++this.generation;
		this.renderStatus('Downloading the agent engine…');
		try {
			await this.service.install();
		} catch (error) {
			if (generation === this.generation) {
				this.renderStatus(errorMessage(error), 'Try again', 'install');
			}
			return;
		}
		await this.show();
	}

	private onMessage(message: unknown): void {
		const local = message as { type?: string; action?: string } | undefined;
		if (local?.type === 'local') {
			void (local.action === 'install' ? this.install() : this.show());
			return;
		}
		const link = linkToOpen(message);
		if (link) {
			void vscode.env.openExternal(vscode.Uri.parse(link));
		}
		const command = shortcutCommand(message);
		if (command) {
			void vscode.commands.executeCommand(command);
		}
	}

	private renderFrame(url: string): void {
		const origin = new URL(url).origin;
		this.render(`<iframe src="${escapeHtml(url)}" allow="clipboard-read; clipboard-write; microphone; fullscreen"></iframe>`, `
			const frame = document.querySelector('iframe');
			addEventListener('message', event => {
				if (event.source !== frame.contentWindow || event.origin !== ${JSON.stringify(origin)}) { return; }
				if (event.data?.type?.startsWith?.('ycode.')) { vscode.postMessage(event.data); }
			});
			addEventListener('focus', () => frame.focus());
		`, origin);
	}

	private renderStatus(text: string, button?: string, action?: string): void {
		this.render(`<main><p>${escapeHtml(text)}</p>${button ? `<button>${escapeHtml(button)}</button>` : ''}</main>`, `
			document.querySelector('button')?.addEventListener('click', () => vscode.postMessage({ type: 'local', action: ${JSON.stringify(action ?? '')} }));
		`);
	}

	private render(body: string, script: string, frameOrigin?: string): void {
		const nonce = crypto.randomBytes(16).toString('base64');
		const policy = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';${frameOrigin ? ` frame-src ${frameOrigin};` : ''}`;
		this.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta http-equiv="Content-Security-Policy" content="${policy}">
	<style nonce="${nonce}">
		html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; }
		iframe { display: block; width: 100%; height: 100%; border: 0; }
		main { box-sizing: border-box; height: 100%; max-width: 420px; margin: 0 auto; padding: 24px; display: flex; flex-direction: column; justify-content: center; gap: 12px; text-align: center; line-height: 1.5; }
		p { margin: 0; overflow-wrap: anywhere; }
		button { padding: 7px 14px; border: 0; border-radius: 4px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); font: inherit; cursor: pointer; }
		button:hover { background: var(--vscode-button-hoverBackground); }
		button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
	</style>
</head>
<body>${body}<script nonce="${nonce}">const vscode = acquireVsCodeApi();${script}</script></body>
</html>`;
	}

	dispose(): void {
		this.generation++;
		vscode.Disposable.from(...this.disposables).dispose();
	}
}

/** The agent beside the code, in the secondary side bar. */
export class AgentPanel implements vscode.WebviewViewProvider {
	static readonly viewId = 'ycode.agents.panel';
	private view: vscode.WebviewView | undefined;
	private frame: AgentFrame | undefined;
	private pendingTarget: string | undefined;

	constructor(private readonly service: AgentService) { }

	get isVisible(): boolean {
		return this.view?.visible ?? false;
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const frame = this.frame = new AgentFrame(view.webview, this.service);
		view.onDidDispose(() => {
			frame.dispose();
			if (this.view === view) {
				this.view = this.frame = undefined;
			}
		});
		void frame.show(this.pendingTarget);
		this.pendingTarget = undefined;
	}

	async open(target?: string): Promise<void> {
		if (this.frame) {
			if (target) {
				void this.frame.show(target);
			}
		} else {
			this.pendingTarget = target;
		}
		await vscode.commands.executeCommand(`${AgentPanel.viewId}.focus`);
	}

	async reload(): Promise<void> {
		await this.frame?.show();
	}
}

/** The full-size agent manager, as an editor or in a window of its own. */
export class AgentManager implements vscode.WebviewPanelSerializer {
	static readonly viewType = 'ycode.agents.manager';
	private panel: vscode.WebviewPanel | undefined;
	private frame: AgentFrame | undefined;

	constructor(private readonly service: AgentService) { }

	get isActive(): boolean {
		return this.panel?.active ?? false;
	}

	async open(target?: string): Promise<void> {
		if (this.panel) {
			this.panel.reveal();
			if (target) {
				await this.frame?.show(target);
			}
			return;
		}
		this.attach(vscode.window.createWebviewPanel(AgentManager.viewType, 'Agent Manager', vscode.ViewColumn.Active, { retainContextWhenHidden: true }), target);
		if (vscode.workspace.getConfiguration('ycode.agents').get('managerLocation') === 'window') {
			await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
		}
	}

	async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
		this.attach(panel);
	}

	close(): void {
		this.panel?.dispose();
	}

	async reload(): Promise<void> {
		await this.frame?.show();
	}

	private attach(panel: vscode.WebviewPanel, target?: string): void {
		this.panel = panel;
		panel.iconPath = new vscode.ThemeIcon('organization');
		const frame = this.frame = new AgentFrame(panel.webview, this.service);
		panel.onDidDispose(() => {
			frame.dispose();
			if (this.panel === panel) {
				this.panel = this.frame = undefined;
			}
		});
		void frame.show(target);
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}
