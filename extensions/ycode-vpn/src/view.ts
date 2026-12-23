import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { countryName } from './config';
import { Vpn } from './vpn';

type Message =
	| { type: 'ready' | 'toggle' | 'import' }
	| { type: 'use' | 'remove'; file: string }
	| { type: 'dropped'; files: { name: string; text: string }[] };

export class VpnView implements vscode.WebviewViewProvider {
	static readonly id = 'ycode.vpn.view';
	private view: vscode.WebviewView | undefined;

	constructor(private readonly extensionUri: vscode.Uri, private readonly vpn: Vpn, private readonly actions: { toggle(): Promise<void>; import(): Promise<void>; add(files: readonly { name: string; text: string }[]): Promise<void>; use(file: string): Promise<void>; remove(file: string): Promise<void> }) {
		vpn.onDidChange(() => this.post());
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		const media = vscode.Uri.joinPath(this.extensionUri, 'media');
		const uri = (file: string) => view.webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
		const nonce = crypto.randomBytes(16).toString('base64');
		view.webview.options = { enableScripts: true, localResourceRoots: [media] };
		view.webview.onDidReceiveMessage((message: Message) => this.onMessage(message));
		view.onDidDispose(() => this.view = undefined);
		view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
	<link rel="stylesheet" href="${uri('vpn.css')}">
</head>
<body><script nonce="${nonce}" src="${uri('vpn.js')}"></script></body>
</html>`;
	}

	private onMessage(message: Message): void {
		switch (message.type) {
			case 'ready': return this.post();
			case 'toggle': return void this.actions.toggle();
			case 'import': return void this.actions.import();
			case 'use': return void this.actions.use(message.file);
			case 'remove': return void this.actions.remove(message.file);
			case 'dropped': return void this.actions.add(message.files);
		}
	}

	private post(): void {
		const { servers, selected, status, isEnabled } = this.vpn;
		void this.view?.webview.postMessage({
			enabled: isEnabled, selected, status: { ...status, country: countryName(status.country) },
			servers: servers.map(server => ({ ...server, country: countryName(server.country) })),
		});
	}
}
