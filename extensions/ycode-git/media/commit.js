const tree = byId('tree');
const message = byId('message');
const amend = byId('amend');

const UNVERSIONED = 'Unversioned Files';
const CONFLICTS = 'Merge Conflicts';

let state = { lists: [] };
/** Only what the user changed; anything else is checked if it is versioned and in the active list. */
let checks = new Map();
const collapsed = new Set([UNVERSIONED]);
let selected = new Set();
let anchor;
let rows = [];
let draft = vscode.getState()?.message ?? '';
let busy = false;
message.value = draft;

function groups() {
	const all = (state.lists ?? []).flatMap(list => list.changes);
	return [
		{ name: CONFLICTS, changes: all.filter(change => change.kind === 'conflict') },
		...(state.lists ?? []).map(list => ({ name: list.name, list: true, active: list.active, changes: list.changes.filter(change => change.kind !== 'conflict' && change.kind !== 'untracked') })),
		{ name: UNVERSIONED, changes: all.filter(change => change.kind === 'untracked') },
	].filter(group => group.changes.length || (group.list && (group.active || state.lists.length > 1)));
}

const isChecked = (group, change) => change.kind !== 'conflict' && (checks.get(change.path) ?? !!group.active);
const checkedPaths = () => groups().flatMap(group => group.changes.filter(change => isChecked(group, change)).map(change => change.path));

function checkbox(checked, some, label, onChange) {
	const box = element('input');
	box.type = 'checkbox';
	box.checked = checked;
	box.indeterminate = some && !checked;
	box.tabIndex = -1;
	box.setAttribute('aria-label', label);
	box.addEventListener('click', event => event.stopPropagation());
	box.addEventListener('change', () => { onChange(box.checked); render(); });
	return box;
}

function render() {
	const scroll = tree.scrollTop;
	rows = [];
	tree.replaceChildren();
	for (const group of groups()) {
		const header = element('div', 'row group');
		const open = !collapsed.has(group.name);
		header.append(element('span', `twistie ${open ? 'open' : ''}`));
		const checked = group.changes.filter(change => isChecked(group, change)).length;
		if (group.name !== CONFLICTS) {
			header.append(checkbox(checked > 0 && checked === group.changes.length, checked > 0, group.name, value => group.changes.forEach(change => checks.set(change.path, value))));
		}
		header.append(element('span', group.active ? 'name active' : 'name', group.name), element('span', 'dim', `${group.changes.length} file${group.changes.length === 1 ? '' : 's'}`));
		header.addEventListener('click', () => { collapsed[open ? 'add' : 'delete'](group.name); render(); });
		if (group.list) { setContext(header, { webviewSection: 'list', list: group.name }); }
		tree.append(header);
		if (!open) { continue; }
		for (const change of group.changes) {
			const row = element('div', `row change ${selected.has(change.path) ? 'selected' : ''}`);
			row.setAttribute('role', 'treeitem');
			row.setAttribute('aria-selected', String(selected.has(change.path)));
			if (change.kind !== 'conflict') {
				row.append(checkbox(isChecked(group, change), false, change.path, value => (selected.has(change.path) ? [...selected] : [change.path]).forEach(path => checks.set(path, value))));
			}
			row.append(fileLabel(change));
			setContext(row, { webviewSection: 'file', kind: change.kind, paths: [change.path] });
			row.addEventListener('click', event => select(change.path, event));
			row.addEventListener('contextmenu', () => { if (!selected.has(change.path)) { select(change.path, {}, false); } });
			row.addEventListener('dblclick', () => vscode.postMessage({ type: 'open', path: change.path, pin: true }));
			rows.push(change.path);
			tree.append(row);
		}
	}
	if (!tree.childElementCount || !(state.lists ?? []).some(list => list.changes.length)) {
		tree.append(element('div', 'empty', state.repository ? 'No local changes.' : 'Open a folder with a Git repository.'));
	}
	tree.scrollTop = scroll;
	byId('banner').hidden = !state.operation;
	byId('banner').firstElementChild.textContent = state.operation ? `A ${state.operation} is in progress.` : '';
	amend.disabled = !state.hasHead || !!state.operation;
	updateButtons();
}

function updateButtons() {
	const ready = !busy && !!state.repository && !!message.value.trim() && (checkedPaths().length > 0 || amend.checked);
	byId('commit').disabled = byId('push').disabled = !ready;
	byId('commit').textContent = amend.checked ? 'Amend Commit' : 'Commit';
	byId('push').textContent = amend.checked ? 'Amend and Push…' : 'Commit and Push…';
}

function select(path, { ctrlKey, metaKey, shiftKey }, open = true) {
	if (shiftKey && rows.includes(anchor)) {
		const [from, to] = [rows.indexOf(anchor), rows.indexOf(path)].sort((a, b) => a - b);
		selected = new Set(rows.slice(from, to + 1));
	} else if (ctrlKey || metaKey) {
		selected.has(path) ? selected.delete(path) : selected.add(path);
		anchor = path;
	} else {
		selected = new Set([path]);
		anchor = path;
		if (open) { vscode.postMessage({ type: 'open', path, pin: false }); }
	}
	vscode.postMessage({ type: 'selection', paths: [...selected] });
	render();
}

tree.addEventListener('keydown', event => {
	const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
	if (move && rows.length) {
		const index = Math.min(Math.max(rows.indexOf(anchor) + move, 0), rows.length - 1);
		select(rows[index], {});
		tree.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
	} else if (event.key === ' ' && selected.size) {
		const on = !checkedPaths().includes(anchor);
		selected.forEach(path => checks.set(path, on));
		render();
	} else if (event.key === 'Enter' && anchor) {
		vscode.postMessage({ type: 'open', path: anchor, pin: true });
	} else {
		return;
	}
	event.preventDefault();
});

message.addEventListener('input', () => {
	if (!amend.checked) {
		draft = message.value;
		vscode.setState({ message: draft });
	}
	updateButtons();
});

amend.addEventListener('change', () => {
	if (amend.checked && !message.value.trim()) {
		vscode.postMessage({ type: 'amend' });
	} else if (!amend.checked) {
		message.value = draft;
	}
	updateButtons();
});

function commit(push) {
	if (byId('commit').disabled) { return; }
	busy = true;
	updateButtons();
	vscode.postMessage({ type: 'commit', paths: checkedPaths(), message: message.value, amend: amend.checked, push });
}
byId('form').addEventListener('submit', event => { event.preventDefault(); commit(false); });
byId('push').addEventListener('click', () => commit(true));
message.addEventListener('keydown', event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { commit(false); } });
byId('banner').addEventListener('click', event => { if (event.target.dataset.how) { vscode.postMessage({ type: 'finish', how: event.target.dataset.how }); } });

function setMessage(text) {
	message.value = draft = text;
	vscode.setState({ message: text });
	updateButtons();
}

addEventListener('message', ({ data }) => {
	switch (data.type) {
		case 'state': {
			if (data.repository !== state.repository) {
				checks = new Map();
				amend.checked = false;
			}
			state = data;
			const paths = new Set((state.lists ?? []).flatMap(list => list.changes.map(change => change.path)));
			checks = new Map([...checks].filter(([path]) => paths.has(path)));
			const kept = new Set([...selected].filter(path => paths.has(path)));
			if (kept.size !== selected.size) {
				selected = kept;
				vscode.postMessage({ type: 'selection', paths: [...selected] });
			}
			render();
			break;
		}
		case 'message':
			setMessage(data.message);
			break;
		case 'headMessage':
			if (amend.checked && !message.value.trim()) { message.value = data.message; }
			updateButtons();
			break;
		case 'committed':
			busy = false;
			if (data.committed) {
				checks = new Map();
				amend.checked = false;
				setMessage('');
				render();
			}
			updateButtons();
			break;
	}
});
render();
vscode.postMessage({ type: 'ready' });
