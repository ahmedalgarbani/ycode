import * as crypto from 'node:crypto';
import * as vscode from 'vscode';

/** The page's scripts build everything else; what agents write only ever reaches it as text. */
export function renderChatPage(webview: vscode.Webview, extensionUri: vscode.Uri, wide: boolean): void {
	const media = vscode.Uri.joinPath(extensionUri, 'media');
	const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
	const nonce = crypto.randomBytes(16).toString('base64');
	webview.options = { enableScripts: true, localResourceRoots: [media] };
	webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<link rel="stylesheet" href="${uri('chat.css')}">
</head>
<body class="${wide ? 'wide' : ''}">
	<nav id="threads" hidden></nav>
	<main id="main"></main>
	<script nonce="${nonce}" src="${uri('markdown.js')}"></script>
	<script nonce="${nonce}" src="${uri('items.js')}"></script>
	<script nonce="${nonce}" src="${uri('chat.js')}"></script>
</body>
</html>`;
}
