import * as vscode from 'vscode';

/** The part of VS Code's Git extension that is used here. See extensions/git/src/api/git.d.ts. */
export interface RemoteRepository {
	readonly rootUri: vscode.Uri;
	readonly state: {
		readonly remotes: readonly { readonly name: string; readonly pushUrl?: string }[];
		readonly onDidChange: vscode.Event<void>;
	};
	status(): Promise<void>;
	fetch(options?: { readonly remote?: string; readonly prune?: boolean; readonly all?: boolean }): Promise<void>;
	push(remote?: string, branch?: string, setUpstream?: boolean, force?: number): Promise<void>;
}

export const FORCE_WITH_LEASE = 1;

export interface GitApi {
	readonly git: { readonly path: string };
	readonly repositories: readonly RemoteRepository[];
	readonly onDidOpenRepository: vscode.Event<RemoteRepository>;
	readonly onDidCloseRepository: vscode.Event<RemoteRepository>;
	getRepository(uri: vscode.Uri): RemoteRepository | null;
	toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
}

interface GitExtension {
	readonly enabled: boolean;
	readonly onDidChangeEnablement: vscode.Event<boolean>;
	getAPI(version: 1): GitApi;
}

/** Resolves once the Git extension is enabled and has found Git, which may be much later or never. */
export async function gitApi(): Promise<GitApi> {
	const extension = await vscode.extensions.getExtension<GitExtension>('vscode.git')!.activate();
	if (!extension.enabled) {
		await new Promise<void>(resolve => {
			const listener = extension.onDidChangeEnablement(enabled => {
				if (enabled) {
					listener.dispose();
					resolve();
				}
			});
		});
	}
	return extension.getAPI(1);
}
