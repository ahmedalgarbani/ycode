import * as vscode from 'vscode';
import { openCommitChange } from './diff';
import { layoutGraph } from './graph';
import { Commit, Ref } from './model';
import { LogFilter } from './repository';
import { Session, Sessions } from './session';
import { renderWebview } from './webview';

type Message =
	| { type: 'ready' }
	| { type: 'filter'; filter: LogFilter }
	| { type: 'more' }
	| { type: 'select'; hash: string }
	| { type: 'open'; hash: string; path: string; pin: boolean }
	| { type: 'checkout'; ref: string };

const PAGE = 500;

const BODY = `
	<div id="log">
		<nav id="branches" tabindex="0" aria-label="Branches"></nav>
		<div class="splitter" data-for="branches"></div>
		<main>
			<div id="filters">
				<input id="text" type="search" placeholder="Text or hash" aria-label="Text or hash">
				<input id="author" type="search" placeholder="User" aria-label="User">
				<select id="since" aria-label="Date"><option value="">Date: all</option><option value="1 day ago">Last 24 hours</option><option value="1 week ago">Last 7 days</option><option value="1 month ago">Last 30 days</option><option value="1 year ago">Last year</option></select>
				<button class="chip" id="ref" hidden></button><button class="chip" id="path" hidden></button>
			</div>
			<div id="commits" tabindex="0" role="listbox" aria-label="Commits"><div id="space"></div></div>
		</main>
		<div class="splitter" data-for="details"></div>
		<aside id="details" aria-label="Commit details"></aside>
	</div>`;

/** The Git window: branches on the left, history with its graph in the middle, the selected commit on the right. */
export class LogView implements vscode.WebviewViewProvider {
	static readonly viewId = 'ycode.git.log';
	private view: vscode.WebviewView | undefined;
	private filter: LogFilter = {};
	private limit = PAGE;
	private commits: readonly Commit[] = [];
	private refs: readonly Ref[] = [];
	private shown: Session | undefined;
	/** Results of an older request must not replace those of a newer one. */
	private generation = 0;
	/** What the shown log was made from; unchanged means there is nothing to load. */
	private loaded = '';

	constructor(private readonly extensionUri: vscode.Uri, private readonly sessions: Sessions, private readonly checkout: (ref: Ref) => Promise<void>, private readonly run: (task: () => unknown) => Promise<void>) {
		sessions.onDidChange(() => void this.run(() => this.load()));
	}

	resolveWebviewView(view: vscode.WebviewView): void {
		this.view = view;
		this.loaded = '';
		view.onDidDispose(() => this.view = undefined);
		view.onDidChangeVisibility(() => void this.run(() => this.load()));
		view.webview.onDidReceiveMessage((message: Message) => this.run(() => this.onMessage(message)));
		renderWebview(view.webview, this.extensionUri, 'log', BODY);
	}

	findCommit(hash: string): Commit | undefined {
		return this.commits.find(commit => commit.hash === hash);
	}

	findRef(name: string): Ref | undefined {
		return this.refs.find(ref => ref.name === name);
	}

	async showHistory(path: string): Promise<void> {
		this.setFilter({ path });
		await vscode.commands.executeCommand(`${LogView.viewId}.focus`);
		await this.load(true);
	}

	private setFilter(filter: LogFilter): void {
		this.filter = filter;
		this.limit = PAGE;
	}

	async load(force = false): Promise<void> {
		const session = this.sessions.active;
		if (!this.view?.visible) {
			return;
		}
		if (session !== this.shown) {
			this.shown = session;
			this.setFilter({});
			force = true;
		}
		const generation = ++this.generation;
		const refs = session ? await session.local.refs() : [];
		const head = session ? (await session.local.status()).head : undefined;
		const key = JSON.stringify([head, refs]);
		if (generation !== this.generation || (!force && key === this.loaded)) {
			return;
		}
		if (this.filter.ref && this.filter.ref !== 'HEAD' && !refs.some(ref => ref.name === this.filter.ref)) {
			this.setFilter({ ...this.filter, ref: undefined });
		}
		const { filter, limit } = this;
		const commits = session ? await session.local.log(filter, limit) : [];
		if (generation !== this.generation) {
			return;
		}
		this.loaded = key;
		this.commits = commits;
		this.refs = refs;
		this.view.description = this.sessions.all.length > 1 ? session?.name : undefined;
		// With gaps between the commits, lines would connect the wrong ones.
		const complete = !filter.text && !filter.author && !filter.since && !filter.path;
		void this.view.webview.postMessage({ type: 'log', commits, refs, head, filter, graph: complete ? layoutGraph(commits) : undefined, more: commits.length >= limit });
	}

	private async onMessage(message: Message): Promise<void> {
		const session = this.sessions.active;
		switch (message.type) {
			case 'ready':
				return this.load(true);
			case 'filter':
				this.setFilter(message.filter);
				return this.load(true);
			case 'more':
				this.limit += PAGE;
				return this.load(true);
			case 'select':
				if (session && this.findCommit(message.hash)) {
					void this.view?.webview.postMessage({ type: 'details', hash: message.hash, ...await session.local.details(message.hash) });
				}
				return;
			case 'open': {
				const change = session && this.findCommit(message.hash) && (await session.local.details(message.hash)).changes.find(({ path }) => path === message.path);
				return change && openCommitChange(this.sessions, session, message.hash, change, { preview: !message.pin, preserveFocus: !message.pin });
			}
			case 'checkout': {
				const ref = this.findRef(message.ref);
				return ref && !ref.current ? this.checkout(ref) : undefined;
			}
		}
	}
}
