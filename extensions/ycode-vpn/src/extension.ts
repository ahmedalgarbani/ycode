import * as path from 'node:path';
import * as vscode from 'vscode';
import { countryName } from './config';
import { VpnView } from './view';
import { Vpn } from './vpn';

const MAX_SIZE = 64 * 1024;

export function activate(context: vscode.ExtensionContext): void {
	const vpn = new Vpn(context);

	const run = async (task: () => unknown) => {
		try {
			await task();
		} catch (error) {
			void vscode.window.showErrorMessage(`VPN: ${error instanceof Error ? error.message : error}`);
		}
	};

	async function add(files: readonly { readonly name: string; readonly text: string }[]): Promise<void> {
		for (const { name, text } of files) {
			try {
				await vpn.add(name, text);
			} catch (error) {
				throw new Error(`${name}: ${error instanceof Error ? error.message : error}`);
			}
		}
		if (files.length) {
			await vscode.commands.executeCommand(`${VpnView.id}.focus`);
		}
	}

	async function importFiles(): Promise<void> {
		const uris = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Add', title: 'WireGuard configuration files', filters: { 'WireGuard configuration': ['conf'], 'All files': ['*'] } });
		const files = await Promise.all((uris ?? []).map(async uri => {
			if ((await vscode.workspace.fs.stat(uri)).size > MAX_SIZE) {
				throw new Error(`${path.basename(uri.path)} is too large to be a VPN configuration.`);
			}
			return { name: path.basename(uri.path), text: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8') };
		}));
		await add(files);
	}

	async function toggle(): Promise<void> {
		if (!vpn.isEnabled && !vpn.servers.length) {
			return importFiles();
		}
		const working: number = await vscode.commands.executeCommand<number>('ycode.agents.runningCount').then(count => count ?? 0, () => 0);
		if (working) {
			const verb = vpn.isEnabled ? 'Turn Off' : 'Turn On';
			const answer = await vscode.window.showWarningMessage(`${verb} the VPN?`, { modal: true, detail: `${working === 1 ? 'An agent that is working' : `${working} agents that are working`} will be interrupted.` }, verb);
			if (!answer) {
				return;
			}
		}
		await vpn.setEnabled(!vpn.isEnabled);
	}

	async function choose(): Promise<void> {
		const { servers, selected } = vpn;
		const items = servers.map(server => ({ label: server.name, description: countryName(server.country), detail: server.file === selected ? 'Selected' : undefined, file: server.file }));
		const more = { label: '$(add) Add configuration file…', file: undefined };
		const pick = await vscode.window.showQuickPick([...items, more], { title: 'VPN server' });
		if (pick) {
			await (pick.file ? vpn.use(pick.file) : importFiles());
		}
	}

	async function remove(file: string): Promise<void> {
		const server = vpn.servers.find(server => server.file === file);
		if (server && await vscode.window.showWarningMessage(`Remove “${server.name}”?`, { modal: true, detail: 'YCode deletes its copy of the configuration.' }, 'Remove')) {
			await vpn.remove(file);
		}
	}

	const item = vscode.window.createStatusBarItem('ycode.vpn.status', vscode.StatusBarAlignment.Right, 200);
	item.name = 'VPN';
	item.command = `${VpnView.id}.focus`;
	const show = () => {
		const { status } = vpn;
		const place = countryName(status.country);
		item.text = { off: '$(shield) VPN off', connecting: `$(${status.error ? 'warning' : 'sync~spin'}) VPN`, connected: `$(shield) ${place ?? 'VPN on'}` }[status.state];
		item.tooltip = { off: 'The VPN is off.', connecting: status.error ?? 'Connecting to the VPN. Nothing gets out until then.', connected: `Connected${status.ip ? ` as ${status.ip}` : ''}.` }[status.state];
		item.backgroundColor = status.error ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
		item[vpn.isEnabled || vpn.servers.length ? 'show' : 'hide']();
	};
	show();

	context.subscriptions.push(
		vpn, item, vpn.onDidChange(show),
		vscode.window.registerWebviewViewProvider(VpnView.id, new VpnView(context.extensionUri, vpn, {
			toggle: () => run(toggle), import: () => run(importFiles), add: files => run(() => add(files)), use: file => run(() => vpn.use(file)), remove: file => run(() => remove(file)),
		})),
		vscode.commands.registerCommand('ycode.vpn.import', () => run(importFiles)),
		vscode.commands.registerCommand('ycode.vpn.toggle', () => run(toggle)),
		vscode.commands.registerCommand('ycode.vpn.choose', () => run(choose)),
		vscode.commands.registerCommand('ycode.vpn.settings', () => vscode.commands.executeCommand('workbench.action.openSettings', 'ycode.vpn')),
	);
}
