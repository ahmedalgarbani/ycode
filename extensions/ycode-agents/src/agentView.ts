import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { linkToOpen, shortcutCommand } from './protocol';
import { Chat } from './chat/chat';
import { AgentService } from './service';

export type CreateChat = (webview: vscode.Webview, wide: boolean, onTitle: (title: string | undefined) => void) => Chat;

const SETTINGS = '/settings/providers';

/** One webview showing the engine's own settings page. */
class AgentFrame {
	private readonly disposables: vscode.Disposable[] = [];
	/** Incremented on every navigation, so a slow start cannot replace a newer page. */
	private generation = 0;

	constructor(private readonly webview: vscode.Webview, private readonly service: AgentService) {
		webview.options = { enableScripts: true, localResourceRoots: [] };
		this.disposables.push(
			webview.onDidReceiveMessage(message => this.onMessage(message)),
			service.onDidChange(what => what === 'connection' && !service.engine && this.renderStatus('The agents stopped.', 'Start again')),
		);
	}

	async show(): Promise<void> {
		const generation = ++this.generation;
		this.renderStatus('Starting agents…');
		try {
			await this.service.connect();
			const url = await this.service.openPage(SETTINGS);
			if (generation === this.generation) {
				this.renderFrame(url);
			}
		} catch (error) {
			if (generation === this.generation) {
				this.renderStatus(errorMessage(error), 'Try again');
			}
		}
	}

	private onMessage(message: unknown): void {
		if ((message as { type?: string } | undefined)?.type === 'retry') {
			void this.show();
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

	private renderStatus(text: string, button?: string): void {
		this.render(`<main><p>${escapeHtml(text)}</p>${button ? `<button>${escapeHtml(button)}</button>` : ''}</main>`, `
			document.querySelector('button')?.addEventListener('click', () => vscode.postMessage({ type: 'retry' }));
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
	private chat: Chat | undefined;
	private pending: ((chat: Chat) => void) | undefined;

	constructor(private readonly createChat: CreateChat) { }

	get isVisible(): boolean {
		return this.view?.visible ?? false;
	}

	get currentThread(): string | undefined {
		return this.isVisible ? this.chat?.currentThread : undefined;
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const chat = this.chat = this.createChat(view.webview, false, title => view.description = title);
		view.onDidDispose(() => {
			chat.dispose();
			if (this.view === view) {
				this.view = this.chat = undefined;
			}
		});
		this.pending?.(chat);
		this.pending = undefined;
	}

	/** Shows the panel and does something in it. */
	async show(action?: (chat: Chat) => void): Promise<void> {
		this.pending = action;
		await vscode.commands.executeCommand(`${AgentPanel.viewId}.focus`);
		if (this.chat) {
			this.pending?.(this.chat);
			this.pending = undefined;
		}
	}
}

/** The full-size agent manager, as an editor or in a window of its own. */
export class AgentManager implements vscode.WebviewPanelSerializer {
	static readonly viewType = 'ycode.agents.manager';
	private panel: vscode.WebviewPanel | undefined;
	private chat: Chat | undefined;

	constructor(private readonly createChat: CreateChat) { }

	get isActive(): boolean {
		return this.panel?.active ?? false;
	}

	get currentThread(): string | undefined {
		return this.isActive ? this.chat?.currentThread : undefined;
	}

	async show(action?: (chat: Chat) => void): Promise<void> {
		if (this.panel) {
			this.panel.reveal();
		} else {
			this.attach(vscode.window.createWebviewPanel(AgentManager.viewType, 'Agent Manager', vscode.ViewColumn.Active, { retainContextWhenHidden: true }));
			if (vscode.workspace.getConfiguration('ycode.agents').get('managerLocation') === 'window') {
				await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
			}
		}
		if (this.chat) {
			action?.(this.chat);
		}
	}

	async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
		this.attach(panel);
	}

	close(): void {
		this.panel?.dispose();
	}

	private attach(panel: vscode.WebviewPanel): void {
		this.panel = panel;
		panel.iconPath = new vscode.ThemeIcon('organization');
		const chat = this.chat = this.createChat(panel.webview, true, () => { });
		panel.onDidDispose(() => {
			chat.dispose();
			if (this.panel === panel) {
				this.panel = this.chat = undefined;
			}
		});
	}
}

/** The engine's own settings page, for what has no place in the IDE: MCP servers, schedules, usage and more. */
export class AdvancedSettings {
	private panel: vscode.WebviewPanel | undefined;

	constructor(private readonly service: AgentService) { }

	open(): void {
		if (this.panel) {
			this.panel.reveal();
			return;
		}
		const panel = this.panel = vscode.window.createWebviewPanel('ycode.agents.advanced', 'Advanced Agent Settings', vscode.ViewColumn.Active, { retainContextWhenHidden: true });
		const frame = new AgentFrame(panel.webview, this.service);
		panel.onDidDispose(() => {
			frame.dispose();
			this.panel = undefined;
		});
		void frame.show();
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
}
