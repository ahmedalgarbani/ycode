import * as vscode from 'vscode';
import { Actions } from './actions';
import { openLocalChange } from './diff';
import { Sessions } from './session';
import { renderWebview } from './webview';

type Message =
	| { type: 'ready' }
	| { type: 'selection'; paths: string[] }
	| { type: 'open'; path: string; pin: boolean }
	| { type: 'amend' }
	| { type: 'commit'; paths: string[]; message: string; amend: boolean; push: boolean }
	| { type: 'finish'; how: 'continue' | 'abort' };

const BODY = `
	<div id="banner" hidden><span></span><button class="link" data-how="continue">Continue</button><button class="link" data-how="abort">Abort</button></div>
	<div id="tree" role="tree" tabindex="0" aria-label="Changes"></div>
	<form id="form">
		<label><input type="checkbox" id="amend"> Amend</label>
		<textarea id="message" placeholder="Commit Message" aria-label="Commit message" rows="5"></textarea>
		<div class="buttons"><button id="commit" type="submit">Commit</button><button id="push" type="button" class="secondary">Commit and Push…</button></div>
	</form>`;

/** Changelists with check boxes, a message and a button: what is checked is what is committed. */
export class CommitView implements vscode.WebviewViewProvider {
	static readonly viewId = 'ycode.git.commit';
	private view: vscode.WebviewView | undefined;
	private pendingMessage: string | undefined;
	/** The rows selected in the view, for commands in its title bar. */
	selection: string[] = [];

	constructor(private readonly extensionUri: vscode.Uri, private readonly sessions: Sessions, private readonly actions: () => Actions, private readonly run: (task: () => unknown) => Promise<void>) {
		sessions.onDidChange(() => this.update());
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		view.onDidDispose(() => this.view = undefined);
		view.webview.onDidReceiveMessage((message: Message) => this.run(() => this.onMessage(message)));
		renderWebview(view.webview, this.extensionUri, 'commit', BODY);
	}

	/** Puts a message into the box, for example that of a commit that was undone. */
	setMessage(message: string): void {
		this.pendingMessage = message;
		this.flushMessage();
	}

	private flushMessage(): void {
		if (this.view && this.pendingMessage !== undefined) {
			void this.view.webview.postMessage({ type: 'message', message: this.pendingMessage });
			this.pendingMessage = undefined;
		}
	}

	private update(): void {
		const session = this.sessions.active;
		if (!this.view || (session && !session.snapshot)) {
			return;
		}
		this.view.description = this.sessions.all.length > 1 ? session?.name : undefined;
		const { status, operation, lists } = session?.snapshot ?? {};
		this.view.badge = status?.changes.length ? { value: status.changes.length, tooltip: `${status.changes.length} changed files` } : undefined;
		void this.view.webview.postMessage({ type: 'state', repository: session?.remote.rootUri.toString(), operation, lists, hasHead: !!status?.head });
	}

	private async onMessage(message: Message): Promise<void> {
		if (message.type === 'ready') {
			this.update();
			this.flushMessage();
			return;
		}
		const session = this.sessions.active;
		if (!session) {
			return;
		}
		switch (message.type) {
			case 'selection':
				this.selection = message.paths;
				return;
			case 'open': {
				const [change] = this.sessions.findChanges(session, [message.path]);
				return change && openLocalChange(this.sessions, session, change, { preview: !message.pin, preserveFocus: !message.pin });
			}
			case 'amend':
				return void this.view?.webview.postMessage({ type: 'headMessage', message: await session.local.headMessage() });
			case 'finish':
				return this.actions().finishOperation(session, message.how);
			case 'commit': {
				let committed = false;
				try {
					committed = await this.actions().commit(session, message.paths, message.message, message.amend);
				} finally {
					void this.view?.webview.postMessage({ type: 'committed', committed });
				}
				if (committed && message.push) {
					await this.actions().push(session);
				}
			}
		}
	}
}
