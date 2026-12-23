import * as path from 'node:path';
import * as vscode from 'vscode';
import { ChangeList, ChangeListData, ChangeLists } from './changelists';
import { Git } from './git';
import { GitApi, RemoteRepository } from './gitApi';
import { Change, Stash, Status } from './model';
import { LocalRepository, Operation } from './repository';

export interface Snapshot {
	readonly status: Status;
	readonly operation: Operation | undefined;
	readonly lists: readonly ChangeList[];
	readonly stashes: readonly Stash[];
}

/** One open repository: what it looks like now, and the user's changelists for it. */
export interface Session {
	readonly remote: RemoteRepository;
	readonly local: LocalRepository;
	readonly lists: ChangeLists;
	readonly name: string;
	snapshot?: Snapshot;
}

/** The repositories of this window and the one the views show. */
export class Sessions implements vscode.Disposable {
	private readonly sessions = new Map<string, Session>();
	private readonly disposables: vscode.Disposable[] = [];
	private readonly changed = new vscode.EventEmitter<void>();
	private current: Session | undefined;
	private timer: NodeJS.Timeout | undefined;
	private running: Promise<void> | undefined;
	private again = false;

	/** The current repository, or what is known about it, changed. */
	readonly onDidChange = this.changed.event;

	constructor(readonly api: GitApi, private readonly state: vscode.Memento, private readonly log: vscode.LogOutputChannel) {
		this.disposables.push(
			this.changed,
			api.onDidOpenRepository(repository => this.open(repository)),
			api.onDidCloseRepository(repository => this.close(repository)),
			vscode.window.onDidChangeActiveTextEditor(editor => this.follow(editor)),
		);
		api.repositories.forEach(repository => this.open(repository));
		this.follow(vscode.window.activeTextEditor);
	}

	get active(): Session | undefined {
		return this.current;
	}

	get all(): Session[] {
		return [...this.sessions.values()];
	}

	select(session: Session): void {
		if (this.current !== session) {
			this.current = session;
			this.changed.fire();
			void this.refresh();
		}
	}

	uri(session: Session, file: string): vscode.Uri {
		return vscode.Uri.joinPath(session.remote.rootUri, file);
	}

	/** Path inside the repository, or undefined when the file belongs to another one. */
	pathOf(session: Session, uri: vscode.Uri): string | undefined {
		if (this.api.getRepository(uri)?.rootUri.toString() !== session.remote.rootUri.toString()) {
			return undefined;
		}
		return path.relative(session.remote.rootUri.fsPath, uri.fsPath).replaceAll(path.sep, '/');
	}

	findChanges(session: Session, paths: readonly string[]): Change[] {
		const wanted = new Set(paths);
		return session.snapshot?.status.changes.filter(change => wanted.has(change.path)) ?? [];
	}

	async updateLists(session: Session, update: (lists: ChangeLists) => void): Promise<void> {
		update(session.lists);
		await this.refresh();
	}

	/** Reads the current repository again. Calls during a refresh cause exactly one more. */
	refresh(): Promise<void> {
		if (this.running) {
			this.again = true;
			return this.running;
		}
		return this.running = (async () => {
			do {
				this.again = false;
				await this.read();
			} while (this.again);
		})().finally(() => this.running = undefined);
	}

	private async read(): Promise<void> {
		const session = this.current;
		if (!session) {
			return;
		}
		try {
			const [status, operation, stashes] = await Promise.all([session.local.status(), session.local.operation(), session.local.stashes()]);
			session.snapshot = { status, operation, stashes, lists: session.lists.group(status.changes) };
			await this.state.update(this.key(session.remote), session.lists.toJSON());
			this.changed.fire();
		} catch (error) {
			this.log.warn(`Could not read ${session.name}: ${error instanceof Error ? error.message : error}`);
		}
	}

	private key(repository: RemoteRepository): string {
		return `changelists:${repository.rootUri.toString()}`;
	}

	private open(repository: RemoteRepository): void {
		const key = repository.rootUri.toString();
		if (this.sessions.has(key)) {
			return;
		}
		const root = repository.rootUri.fsPath;
		const session: Session = {
			remote: repository,
			local: new LocalRepository(new Git(this.api.git.path, root, line => this.log.debug(line))),
			lists: new ChangeLists(this.state.get<ChangeListData>(this.key(repository))),
			name: path.basename(root),
		};
		this.sessions.set(key, session);
		this.disposables.push(repository.state.onDidChange(() => {
			if (session === this.current) {
				clearTimeout(this.timer);
				this.timer = setTimeout(() => void this.refresh(), 200);
			}
		}));
		if (!this.current) {
			this.select(session);
		} else {
			this.changed.fire();
		}
	}

	private close(repository: RemoteRepository): void {
		const key = repository.rootUri.toString();
		const session = this.sessions.get(key);
		this.sessions.delete(key);
		if (session === this.current) {
			this.current = this.all[0];
			this.changed.fire();
			void this.refresh();
		}
	}

	private follow(editor: vscode.TextEditor | undefined): void {
		const repository = editor?.document.uri.scheme === 'file' ? this.api.getRepository(editor.document.uri) : undefined;
		const session = repository && this.sessions.get(repository.rootUri.toString());
		if (session) {
			this.select(session);
		}
	}

	dispose(): void {
		clearTimeout(this.timer);
		vscode.Disposable.from(...this.disposables).dispose();
	}
}
