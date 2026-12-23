/** What Git reports, parsed. No I/O here. */

export type ChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'conflict' | 'untracked';

export interface Change {
	readonly path: string;
	readonly kind: ChangeKind;
	/** Where a renamed file was. */
	readonly from?: string;
	/** Git has to be told about the file before it can be committed. */
	readonly needsAdd?: boolean;
}

export interface Status {
	/** Undefined on a detached HEAD. */
	readonly branch?: string;
	/** Undefined before the first commit. */
	readonly head?: string;
	readonly upstream?: string;
	readonly ahead: number;
	readonly behind: number;
	readonly changes: readonly Change[];
}

/** Parses `git status --porcelain=v2 --branch -z`. */
export function parseStatus(output: string): Status {
	const headers = new Map<string, string>();
	const changes = new Map<string, Change>();
	const records = output.split('\0');
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		const field = (count: number) => record.split(' ').slice(count).join(' ');
		switch (record[0]) {
			case '#': {
				const [, name, ...value] = record.split(' ');
				headers.set(name, value.join(' '));
				break;
			}
			case '1':
				changes.set(field(8), { path: field(8), kind: kindOf(record.slice(2, 4)) });
				break;
			case '2':
				changes.set(field(9), { path: field(9), kind: 'renamed', from: records[++i] });
				break;
			case 'u':
				changes.set(field(10), { path: field(10), kind: 'conflict' });
				break;
			case '?': {
				const path = record.slice(2);
				// Removed from the index but still on disk: one change to the user.
				changes.set(path, changes.has(path) ? { path, kind: 'modified', needsAdd: true } : { path, kind: 'untracked', needsAdd: true });
				break;
			}
		}
	}
	const [ahead, behind] = (headers.get('branch.ab') ?? '+0 -0').split(' ').map(value => Math.abs(Number(value)));
	const branch = headers.get('branch.head');
	const head = headers.get('branch.oid');
	return {
		branch: branch === '(detached)' ? undefined : branch,
		head: head === '(initial)' ? undefined : head,
		upstream: headers.get('branch.upstream'),
		ahead, behind,
		changes: [...changes.values()].sort((a, b) => a.path.localeCompare(b.path)),
	};
}

function kindOf([index, worktree]: string): ChangeKind {
	return worktree === 'D' || (index === 'D' && worktree === '.') ? 'deleted' : index === 'A' ? 'added' : 'modified';
}

export interface Commit {
	readonly hash: string;
	readonly parents: readonly string[];
	readonly author: string;
	readonly email: string;
	/** Seconds since 1970. */
	readonly date: number;
	/** Full names, such as refs/heads/main. */
	readonly refs: readonly string[];
	readonly subject: string;
}

export const LOG_FORMAT = '%H%x1f%P%x1f%an%x1f%ae%x1f%ct%x1f%D%x1f%s';

/** Parses `git log -z --decorate=full` with LOG_FORMAT. */
export function parseLog(output: string): Commit[] {
	return output.split('\0').filter(Boolean).map(record => {
		const [hash, parents, author, email, date, refs, ...subject] = record.split('\x1f');
		return {
			hash, author, email, date: Number(date),
			parents: parents ? parents.split(' ') : [],
			refs: refs ? refs.split(', ').map(ref => ref.replace(/^tag: /, '').replace(/^HEAD -> /, '')).filter(ref => !ref.endsWith('/HEAD')) : [],
			subject: subject.join('\x1f'),
		};
	});
}

export interface Ref {
	readonly name: string;
	readonly kind: 'local' | 'remote' | 'tag';
	/** The name people use: main, origin/main, v1.0. */
	readonly label: string;
	readonly commit: string;
	readonly current: boolean;
	readonly upstream?: string;
	/** Such as "ahead 1, behind 2", or "gone". */
	readonly track?: string;
}

export const REF_FORMAT = '%(refname)%1f%(objectname)%1f%(*objectname)%1f%(HEAD)%1f%(upstream)%1f%(upstream:track,nobracket)';

const KINDS = [['refs/heads/', 'local'], ['refs/remotes/', 'remote'], ['refs/tags/', 'tag']] as const;

export function parseRefs(output: string): Ref[] {
	return output.split('\n').filter(Boolean).flatMap(line => {
		const [name, object, peeled, head, upstream, track] = line.split('\x1f');
		const [prefix, kind] = KINDS.find(([start]) => name.startsWith(start)) ?? [];
		if (!prefix || !kind || (kind === 'remote' && name.endsWith('/HEAD'))) {
			return [];
		}
		return [{ name, kind, label: name.slice(prefix.length), commit: peeled || object, current: head === '*', upstream: upstream || undefined, track: track || undefined }];
	});
}

/** Parses `--name-status -z`. */
export function parseNameStatus(output: string): Change[] {
	const fields = output.split('\0');
	const changes: Change[] = [];
	for (let i = 0; i + 1 < fields.length;) {
		const status = fields[i++];
		if (status[0] === 'R' || status[0] === 'C') {
			const from = fields[i++];
			changes.push({ path: fields[i++], from, kind: status[0] === 'R' ? 'renamed' : 'added' });
		} else {
			changes.push({ path: fields[i++], kind: status[0] === 'A' ? 'added' : status[0] === 'D' ? 'deleted' : 'modified' });
		}
	}
	return changes;
}

export interface Stash {
	readonly ref: string;
	readonly hash: string;
	readonly date: number;
	readonly message: string;
}

export const STASH_FORMAT = '%gd%x1f%H%x1f%ct%x1f%gs';

export function parseStashes(output: string): Stash[] {
	return output.split('\0').filter(Boolean).map(record => {
		const [ref, hash, date, message] = record.split('\x1f');
		return { ref, hash, date: Number(date), message };
	});
}
