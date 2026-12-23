import * as vscode from 'vscode';
import { Engine } from '../engine/engine';
import { Subscription } from '../engine/rpc';
import { AuthInteraction, AuthState, InstallState } from '../engine/wire';

const ENDED = new Set(['succeeded', 'failed', 'cancelled']);

/** Installs agents and signs in to them with the IDE's own prompts. */
export class AgentSetup {
	/** What is going on right now, by agent. */
	readonly progress = new Map<string, string>();

	constructor(private readonly onChange: () => void) { }

	private report(instanceId: string, text?: string): void {
		if (text) {
			this.progress.set(instanceId, text);
		} else {
			this.progress.delete(instanceId);
		}
		this.onChange();
	}

	async install(engine: Engine, instanceId: string): Promise<void> {
		await this.follow<InstallState>(instanceId, 'Installing…', onState => engine.watchInstall(instanceId, onState), () => engine.install(instanceId), state => {
			const percent = state.totalBytes ? ` ${Math.round(100 * state.downloadedBytes / state.totalBytes)}%` : '';
			this.report(instanceId, { downloading: `Downloading…${percent}`, extracting: 'Unpacking…', verifying: 'Checking…' }[state.phase as string] ?? 'Installing…');
		});
		await engine.refreshProviders();
	}

	async signIn(engine: Engine, instanceId: string, name: string): Promise<void> {
		const interactions = new SignInPrompts(engine, instanceId, name);
		try {
			await this.follow<AuthState>(instanceId, 'Signing in…', onState => engine.watchSignIn(instanceId, onState), async () => {
				const methods = await signInMethods(engine, instanceId);
				const method = methods.length > 1 ? await vscode.window.showQuickPick(methods.map(({ id, name: label, description }) => ({ label, detail: description ?? undefined, id })), { title: `Sign in to ${name}` }) : methods[0];
				if (methods.length > 1 && !method) {
					throw new vscode.CancellationError();
				}
				await engine.startSignIn(instanceId, method?.id);
			}, state => {
				this.report(instanceId, state.phase === 'verifying' ? 'Checking…' : 'Waiting for you to sign in…');
				interactions.show(state);
			});
		} finally {
			interactions.dispose();
		}
		await engine.refreshProviders();
	}

	/** Starts something and waits for it to end. States from before the start belong to an earlier attempt. */
	private async follow<T extends { readonly phase: string; readonly message: string | null }>(instanceId: string, first: string, watch: (onState: (state: T) => void) => Subscription, start: () => Promise<void>, onState: (state: T) => void): Promise<void> {
		if (this.progress.has(instanceId)) {
			return;
		}
		this.report(instanceId, first);
		let subscription: Subscription | undefined;
		try {
			await start();
			await new Promise<void>((resolve, reject) => {
				subscription = watch(state => {
					if (state.phase === 'failed') {
						reject(new Error(state.message ?? 'It did not work.'));
					} else if (ENDED.has(state.phase)) {
						resolve();
					} else {
						onState(state);
					}
				});
				subscription.done.then(resolve, reject);
			});
		} catch (error) {
			if (!(error instanceof vscode.CancellationError)) {
				throw error;
			}
		} finally {
			subscription?.cancel();
			this.report(instanceId);
		}
	}
}

function signInMethods(engine: Engine, instanceId: string): Promise<NonNullable<AuthState['methods']>> {
	return new Promise((resolve, reject) => {
		const subscription = engine.watchSignIn(instanceId, state => {
			resolve(state.methods ?? []);
			setTimeout(() => subscription.cancel());
		});
		subscription.done.then(() => resolve([]), reject);
	});
}

/** Shows each step of a sign-in once. */
class SignInPrompts implements vscode.Disposable {
	private readonly shown = new Set<string>();
	private readonly input = new vscode.CancellationTokenSource();
	private terminal: { readonly terminal: vscode.Terminal; write(output: string, offset: number): void } | undefined;

	constructor(private readonly engine: Engine, private readonly instanceId: string, private readonly name: string) { }

	show(state: AuthState): void {
		const { interaction, flowId, authorizationUrl } = state;
		if (!flowId) {
			return;
		}
		if (interaction?.type === 'terminal') {
			this.showTerminal(flowId, interaction);
			return;
		}
		const key = interaction?.id ?? authorizationUrl;
		if (!key || this.shown.has(key)) {
			return;
		}
		this.shown.add(key);
		const task = interaction ? this.ask(flowId, interaction) : this.open(authorizationUrl!);
		task.catch(error => vscode.window.showErrorMessage(`${this.name}: ${error instanceof Error ? error.message : error}`));
	}

	private async open(url: string): Promise<void> {
		await vscode.env.openExternal(vscode.Uri.parse(url, true));
	}

	private async ask(flowId: string, interaction: AuthInteraction): Promise<void> {
		const respond = (response: object) => this.engine.respondToSignIn(this.instanceId, flowId, interaction, response);
		if (interaction.type === 'credentials') {
			const values: Record<string, string> = {};
			for (const field of interaction.fields ?? []) {
				const value = await vscode.window.showInputBox({ title: `Sign in to ${this.name}`, prompt: field.label, password: field.secret, ignoreFocusOut: true }, this.input.token);
				if (value === undefined) {
					await this.engine.cancelSignIn(this.instanceId, flowId);
					return;
				}
				values[field.name] = value;
			}
			await respond({ values });
			return;
		}
		if (interaction.type === 'deviceCode') {
			await vscode.env.clipboard.writeText(interaction.userCode ?? '');
			const open = await vscode.window.showInformationMessage(`Your code for ${this.name} is ${interaction.userCode}. It has been copied; enter it on the page that opens.`, { modal: true }, 'Open Page');
			await (open ? this.open(interaction.url!) : this.engine.cancelSignIn(this.instanceId, flowId));
			return;
		}
		await this.open(interaction.url!);
		if (interaction.requiresConsent) {
			await respond({ action: 'accept' });
		}
		if (interaction.acceptsCallback) {
			const wanted = interaction.callbackKind === 'code' ? 'the code shown there' : 'the address of the page you end up on';
			const callback = await vscode.window.showInputBox({ title: `Sign in to ${this.name}`, prompt: `Finish in your browser. If nothing happens here afterwards, paste ${wanted}.`, ignoreFocusOut: true }, this.input.token);
			if (callback?.trim()) {
				await this.engine.completeSignIn(this.instanceId, flowId, callback.trim());
			}
		}
	}

	private showTerminal(flowId: string, interaction: AuthInteraction): void {
		if (!this.terminal) {
			const output = new vscode.EventEmitter<string>();
			const respond = (response: object) => void this.engine.respondToSignIn(this.instanceId, flowId, interaction, response).catch(() => undefined);
			let written = 0;
			let ready = false;
			let latest: [string, number] = ['', 0];
			// The engine sends the end of the output and where that begins.
			const write = (text: string, offset: number) => {
				latest = [text, offset];
				if (ready && offset + text.length > written) {
					output.fire(text.slice(Math.max(written - offset, 0)));
					written = offset + text.length;
				}
			};
			const pty: vscode.Pseudoterminal = {
				onDidWrite: output.event,
				open: size => {
					ready = true;
					write(...latest);
					this.resize(respond, size);
				},
				close: () => void this.engine.cancelSignIn(this.instanceId, flowId).catch(() => undefined),
				handleInput: data => respond({ data }),
				setDimensions: size => this.resize(respond, size),
			};
			const terminal = vscode.window.createTerminal({ name: `Sign in: ${this.name}`, pty });
			this.terminal = { terminal, write };
			terminal.show();
		}
		this.terminal.write(interaction.output ?? '', interaction.outputOffset ?? 0);
	}

	private resize(respond: (response: object) => void, size: vscode.TerminalDimensions | undefined): void {
		if (size) {
			respond({ data: '', size: { cols: size.columns, rows: size.rows } });
		}
	}

	dispose(): void {
		this.input.cancel();
		this.input.dispose();
		this.terminal?.terminal.dispose();
	}
}
