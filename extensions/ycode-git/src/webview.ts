import * as crypto from 'node:crypto';
import * as vscode from 'vscode';

/** Loads media/<name>.js into a view. All data goes there as messages and is only ever shown as text. */
export function renderWebview(webview: vscode.Webview, extensionUri: vscode.Uri, name: string, body: string): void {
	const media = vscode.Uri.joinPath(extensionUri, 'media');
	const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
	const nonce = crypto.randomBytes(16).toString('base64');
	webview.options = { enableScripts: true, localResourceRoots: [media] };
	webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="utf-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<link rel="stylesheet" href="${uri('git.css')}">
</head>
<body data-vscode-context='{"preventDefaultContextMenuItems":true}'>${body}<script nonce="${nonce}" src="${uri('common.js')}"></script><script nonce="${nonce}" src="${uri(`${name}.js`)}"></script></body>
</html>`;
}
