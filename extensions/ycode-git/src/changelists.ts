import { Change } from './model';

export const DEFAULT_LIST = 'Changes';

export interface ChangeListData {
	readonly lists: readonly string[];
	readonly active: string;
	readonly files: Readonly<Record<string, string>>;
}

export interface ChangeList {
	readonly name: string;
	readonly active: boolean;
	readonly changes: readonly Change[];
}

/** Named groups of changed files. New changes join the active list. */
export class ChangeLists {
	private lists: string[];
	private active: string;
	private files: Map<string, string>;

	constructor(data?: ChangeListData) {
		this.lists = [...new Set([DEFAULT_LIST, ...data?.lists ?? []])];
		this.active = data && this.lists.includes(data.active) ? data.active : DEFAULT_LIST;
		this.files = new Map(Object.entries(data?.files ?? {}));
	}

	get names(): readonly string[] {
		return this.lists;
	}

	toJSON(): ChangeListData {
		return { lists: this.lists, active: this.active, files: Object.fromEntries(this.files) };
	}

	/** Forgets files that are no longer changed and assigns the ones that are new. */
	group(changes: readonly Change[]): ChangeList[] {
		this.files = new Map(changes.map(({ path }) => [path, this.files.get(path) ?? this.active]));
		return this.lists.map(name => ({ name, active: name === this.active, changes: changes.filter(change => this.files.get(change.path) === name) }));
	}

	create(name: string): void {
		if (!this.lists.includes(name)) {
			this.lists.push(name);
		}
	}

	activate(name: string): void {
		if (this.lists.includes(name)) {
			this.active = name;
		}
	}

	move(paths: readonly string[], name: string): void {
		this.create(name);
		paths.forEach(path => this.files.set(path, name));
	}

	/** Its files go back to the default list, which always exists. */
	remove(name: string): void {
		if (name === DEFAULT_LIST) {
			return;
		}
		this.lists = this.lists.filter(list => list !== name);
		this.files.forEach((list, path) => list === name && this.files.set(path, DEFAULT_LIST));
		if (this.active === name) {
			this.active = DEFAULT_LIST;
		}
	}
}
