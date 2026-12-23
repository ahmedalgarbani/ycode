const byId = id => document.getElementById(id);
const main = byId('main');
const wide = document.body.classList.contains('wide');

let state;
let items = new Map();
/** What is typed but not sent, for each chat. */
const saved = vscode.getState() ?? { drafts: {} };
let contexts = [];
let images = [];
let sending = false;

// --- Icons: drawn here, because a font would have to come from outside this folder.

const ICONS = {
	send: 'M8 13V3M4 7l4-4 4 4', stop: 'M4.5 4.5h7v7h-7z', plus: 'M8 3v10M3 8h10', close: 'M4 4l8 8M12 4l-8 8', down: 'M5 6.5l3 3 3-3', back: 'M10 3L5 8l5 5', image: 'M2.5 3.5h11v9h-11zM3 11l3-3 2.5 2.5L11 8l2.5 2.5',
};
function icon(name) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 16 16');
	const path = document.createElementNS(svg.namespaceURI, 'path');
	path.setAttribute('d', ICONS[name]);
	svg.append(path);
	return svg;
}
function iconButton(name, title, onClick, className = 'icon') {
	const node = button(icon(name), onClick, className);
	node.title = title;
	node.setAttribute('aria-label', title);
	return node;
}

// --- The parts of the page that stay

const title = element('div', 'topbar');
const feed = element('div', 'feed');
feed.setAttribute('role', 'log');
const welcome = element('div', 'welcome');
const scroller = element('div', 'scroller', welcome, feed);
const input = element('textarea');
input.rows = 1;
input.dir = 'auto';
const chips = element('div', 'chips');
const suggestions = element('div', 'suggestions');
suggestions.hidden = true;
const controls = element('div', 'controls');
const composer = element('form', 'composer', suggestions, chips, input, controls);
const chat = element('section', 'chat', title, scroller, composer);
const other = element('section', 'other');
main.append(chat, other);

// --- Screens

function show(screen) {
	chat.hidden = screen !== 'chat';
	other.hidden = screen === 'chat';
}

function renderSetup({ phase, text }) {
	state = undefined;
	byId('threads').hidden = true;
	show('other');
	const message = {
		install: ['Set up agents', 'AI agents that write code, run commands and fix problems for you. This downloads what they need, once (about 550 MB).', 'Set Up', 'install'],
		failed: ['Agents are not running', text, 'Start Again', 'connect'],
		working: [text ?? 'One moment…'],
	}[phase];
	const [heading, detail, action, type] = message;
	other.replaceChildren(element('div', 'center',
		phase === 'working' && element('div', 'spinner'),
		element('h2', '', heading), detail && element('p', 'dim', detail), phase === 'install' && text && element('p', 'bad', text),
		action && button(action, () => send({ type }))));
}

const AGENT_STATES = { ready: 'Ready', checking: 'Checking…', signIn: 'Not signed in', install: 'Not installed', problem: 'Not available' };

function renderAgents() {
	const ready = state.agents.some(agent => agent.state === 'ready');
	const card = agent => element('div', `agent ${agent.state}`,
		element('div', 'grow', element('div', 'title', agent.name), element('div', 'dim', agent.progress ?? [AGENT_STATES[agent.state], agent.detail].filter(Boolean).join(' · '))),
		agent.progress ? element('div', 'spinner small')
			: agent.state === 'install' ? button('Install', () => send({ type: 'agent', id: agent.id, action: 'install' }))
				: agent.state === 'signIn' ? button('Sign In', () => send({ type: 'agent', id: agent.id, action: 'signIn' }))
					: agent.canSignOut ? button('Sign Out', () => send({ type: 'agent', id: agent.id, action: 'signOut' }), 'link')
						: agent.state === 'problem' && agent.url ? button('Help', () => send({ type: 'openLink', url: agent.url }), 'link') : undefined);
	const [usable, rest] = [state.agents.filter(agent => agent.state !== 'problem'), state.agents.filter(agent => agent.state === 'problem')];
	const more = element('details', 'more', element('summary', '', `${rest.length} more`), ...rest.map(card));
	more.open = other.querySelector('.more')?.open ?? false;
	const scroll = other.scrollTop;
	other.replaceChildren(element('div', 'agents',
		element('div', 'head', ready && iconButton('back', 'Back to chat', () => send({ type: 'back' })), element('h2', '', ready ? 'Agents' : 'Choose an agent')),
		element('p', 'dim', 'Agents use your own account with their maker. One is enough to start.'),
		...usable.map(card), rest.length ? more : undefined,
		element('div', 'buttons', button('Check Again', () => send({ type: 'refreshAgents' }), 'link'))));
	other.scrollTop = scroll;
}

// --- Chats

const PHASES = { attention: 'needs you', running: 'working', failed: 'failed' };

function ago(time) {
	const minutes = Math.round((Date.now() - new Date(time)) / 60_000);
	return minutes < 1 ? 'now' : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
}

function threadRow(thread) {
	const node = button('', () => send({ type: 'select', threadId: thread.id }), `thread ${thread.id === state.thread?.id ? 'selected' : ''}`);
	const name = element('span', 'name', thread.title);
	name.dir = 'auto';
	node.append(element('span', `dot ${{ attention: 'ask', running: 'busy', failed: 'bad' }[thread.phase] ?? ''}`), name, element('span', 'dim', PHASES[thread.phase] ?? ago(thread.updatedAt)));
	node.dataset.vscodeContext = JSON.stringify({ webviewSection: 'thread', threadId: thread.id, preventDefaultContextMenuItems: true });
	return node;
}

function renderThreads() {
	const nav = byId('threads');
	nav.hidden = !wide;
	if (!wide) { return; }
	const scroll = nav.scrollTop;
	nav.replaceChildren(button('New Chat', () => send({ type: 'new' }), 'new'),
		...state.groups.flatMap(group => [element('div', 'group', group.name), ...group.threads.map(threadRow)]));
	nav.scrollTop = scroll;
}

function renderWelcome() {
	const recent = wide ? [] : state.groups.flatMap(group => group.threads).slice(0, 6);
	welcome.hidden = !!state.thread;
	welcome.replaceChildren(...state.folder ? [
		element('h2', '', 'What should we build?'),
		element('p', 'dim', `in ${state.folder}`),
		...recent.length ? [element('div', 'group', 'Recent'), ...recent.map(threadRow)] : [],
	] : [
		element('h2', '', 'Open a folder to start'),
		element('p', 'dim', 'Agents read and change the files in it.'),
		button('Open Folder', () => send({ type: 'openFolder' })),
	]);
}

function renderTitle() {
	const { thread } = state;
	title.hidden = !thread;
	if (!thread) { return; }
	const name = element('span', 'name', thread.title);
	name.dir = 'auto';
	title.replaceChildren(...[
		thread.parent ? iconButton('back', 'Back', () => send({ type: 'select', threadId: thread.parent })) : !wide && iconButton('back', 'All chats', () => send({ type: 'new' })),
		name, thread.place && element('span', 'place', thread.place),
	].filter(Boolean));
}

// --- Conversation

const nodes = new Map();

/** Steps between two messages fold into one line once the agent has moved on. */
function renderFeed(changed) {
	const follow = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
	const list = [...items.values()].sort((a, b) => a.order - b.order);
	// A plan can be carried out once the agent is done with it and nothing else was asked since.
	const plan = state?.thread?.running ? undefined : list.findLast(item => item.type === 'proposed_plan' || item.type === 'user_message');
	for (const item of list) {
		// An answer being typed must survive changes elsewhere.
		if (!changed || changed.has(item.id) || item.type === 'proposed_plan') { nodes.set(item.id, drawItem(item, item === plan)); }
	}
	const parts = [];
	let steps = [];
	const flush = open => {
		if (steps.length < 3 || open) {
			parts.push(...steps.map(({ id }) => nodes.get(id)));
		} else if (steps.length) {
			const key = `steps:${steps[0].id}`;
			const failed = steps.some(item => item.status === 'failed');
			const group = element('details', 'step group', element('summary', '', element('span', `dot ${failed ? 'bad' : ''}`), `${steps.length} steps`), ...steps.map(({ id }) => nodes.get(id)));
			group.open = opened.has(key);
			group.addEventListener('toggle', event => { if (event.target === group) { opened[group.open ? 'add' : 'delete'](key); } });
			parts.push(group);
		}
		steps = [];
	};
	for (const item of list) {
		const node = nodes.get(item.id);
		if (!node) { continue; }
		if (isStep(item)) {
			steps.push(item);
		} else {
			flush(false);
			parts.push(node);
		}
	}
	flush(state?.thread?.running);
	const waiting = list.some(item => item.pending);
	if (state?.thread?.running && !waiting) { parts.push(element('div', 'working', element('div', 'spinner small'), 'Working…')); }
	place(parts);
	if (follow) { scroller.scrollTop = scroller.scrollHeight; }
}

/** Moves only what is not in its place already, which keeps focus and selection. */
function place(parts) {
	const keep = new Set(parts);
	[...feed.children].forEach(child => { if (!keep.has(child)) { child.remove(); } });
	parts.forEach((part, index) => { if (feed.children[index] !== part) { feed.insertBefore(part, feed.children[index] ?? null); } });
}

// --- Composer

const draftKey = () => state?.thread?.id ?? 'new';

function saveDraft() {
	if (input.value) { saved.drafts[draftKey()] = input.value; } else { delete saved.drafts[draftKey()]; }
	vscode.setState(saved);
}

function setText(text) {
	input.value = text;
	saveDraft();
	resize();
}

function resize() {
	input.style.height = 'auto';
	input.style.height = `${Math.min(input.scrollHeight, innerHeight * 0.4)}px`;
	const action = controls.querySelector('.go');
	if (action) { action.replaceWith(goButton()); }
}

function goButton() {
	const empty = !input.value.trim() && !images.length;
	if (state.thread?.running && empty) { return iconButton('stop', 'Stop', () => send({ type: 'stop' }), 'go'); }
	const node = iconButton('send', state.thread?.running ? 'Send while the agent works' : 'Send', submit, 'go');
	node.disabled = empty || sending || !state.folder;
	return node;
}

function renderComposer() {
	const { composer: options, thread } = state;
	const choice = (label, tip, onClick) => {
		const node = button(label, onClick, 'choice');
		node.append(icon('down'));
		node.title = tip;
		return node;
	};
	const fresh = !thread && state.isRepository;
	controls.replaceChildren(...[
		choice(options.model ?? 'Choose a model', 'Model', () => send({ type: 'pickModel' })),
		...options.choices.map(({ id, label }) => choice(label, 'How the model works', () => send({ type: 'pickChoice', id }))),
		options.canPlan && toggle('Plan', 'Plan first, then build', options.mode === 'plan', on => send({ type: 'mode', mode: on ? 'plan' : 'default' })),
		choice(options.access, 'What the agent may do without asking', () => send({ type: 'pickAccess' })),
		fresh && toggle('Separate copy', 'Work on a new branch in a separate copy (Git worktree), so your files stay as they are', !!saved.worktree, on => { saved.worktree = on; vscode.setState(saved); renderComposer(); }),
		element('span', 'grow'),
		goButton(),
	].filter(Boolean));
	input.placeholder = thread ? 'Reply…  @ for files' : 'Describe a task…  @ for files, / for commands';
	composer.hidden = !state.folder;
}

function toggle(label, tip, on, onChange) {
	const node = button(label, () => onChange(!on), `choice toggle ${on ? 'on' : ''}`);
	node.title = tip;
	node.setAttribute('aria-pressed', String(on));
	return node;
}

function renderChips() {
	const chip = (label, remove, preview) => element('span', 'chip', preview, element('span', 'name', label), iconButton('close', `Remove ${label}`, () => { remove(); renderChips(); resize(); }));
	chips.replaceChildren(
		...contexts.map(label => chip(label, () => contexts = contexts.filter(other => other !== label))),
		...images.map(image => {
			const preview = element('img');
			preview.src = image.dataUrl;
			return chip(image.name, () => images = images.filter(other => other !== image), preview);
		}));
	chips.hidden = !chips.childElementCount;
}

function submit() {
	if (sending || !state?.folder || (!input.value.trim() && !images.length)) { return; }
	sending = true;
	send({ type: 'send', text: input.value, images, contexts, worktree: !state.thread && state.isRepository && !!saved.worktree });
	renderComposer();
}

function addImages(files) {
	for (const file of files) {
		if (!file.type.startsWith('image/')) { continue; }
		const reader = new FileReader();
		reader.addEventListener('load', () => {
			images.push({ name: file.name || 'image.png', mimeType: file.type, sizeBytes: file.size, dataUrl: reader.result });
			renderChips();
			resize();
		});
		reader.readAsDataURL(file);
	}
}

// --- @files and /commands

let suggestion = { seq: 0, entries: [], index: 0 };

function word() {
	const before = input.value.slice(0, input.selectionStart);
	return /(?:^|\s)@([^\s@]*)$/.exec(before) ?? /^\/([\w:-]*)$/.exec(before);
}

function suggest() {
	const match = word();
	const seq = ++suggestion.seq;
	if (!match) { return showSuggestions([]); }
	if (match[0].trimStart()[0] === '/') {
		showSuggestions(state.composer.commands.filter(({ name }) => name.toLowerCase().includes(match[1].toLowerCase())).slice(0, 12).map(({ name, description }) => ({ text: `/${name}`, detail: description })));
	} else {
		send({ type: 'mention', query: match[1], seq });
	}
}

function showSuggestions(entries) {
	suggestion = { ...suggestion, entries, index: 0 };
	suggestions.hidden = !entries.length;
	suggestions.replaceChildren(...entries.map((entry, index) => {
		const node = button(entry.text, () => accept(index), index === 0 ? 'selected' : '');
		if (entry.detail) { node.append(element('span', 'dim', entry.detail)); }
		node.addEventListener('mousedown', event => event.preventDefault());
		return node;
	}));
}

function accept(index) {
	const match = word();
	const entry = suggestion.entries[index];
	if (match && entry) {
		const end = input.selectionStart;
		const start = end - match[0].trimStart().length;
		input.setRangeText(`${entry.text} `, start, end, 'end');
	}
	showSuggestions([]);
	saveDraft();
	resize();
	input.focus();
}

input.addEventListener('keydown', event => {
	if (event.isComposing) { return; }
	const { entries, index } = suggestion;
	if (entries.length) {
		const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
		if (move) {
			suggestion.index = (index + move + entries.length) % entries.length;
			[...suggestions.children].forEach((node, position) => node.classList.toggle('selected', position === suggestion.index));
			suggestions.children[suggestion.index].scrollIntoView({ block: 'nearest' });
			event.preventDefault();
			return;
		}
		if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); accept(index); return; }
		if (event.key === 'Escape') { event.preventDefault(); showSuggestions([]); return; }
	}
	if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); submit(); }
});
input.addEventListener('input', () => { saveDraft(); resize(); suggest(); });
input.addEventListener('blur', () => showSuggestions([]));
input.addEventListener('paste', event => {
	const files = [...event.clipboardData.files];
	if (files.length) { event.preventDefault(); addImages(files); }
});
composer.addEventListener('dragover', event => event.preventDefault());
composer.addEventListener('drop', event => { event.preventDefault(); addImages(event.dataTransfer.files); });
composer.addEventListener('submit', event => { event.preventDefault(); submit(); });
composer.addEventListener('click', event => { if (event.target === composer || event.target === controls) { input.focus(); } });

document.addEventListener('click', event => {
	const link = event.target.closest?.('a[data-url], a[data-path]');
	if (link) {
		event.preventDefault();
		send(link.dataset.url ? { type: 'openLink', url: link.dataset.url } : { type: 'openFile', path: link.dataset.path, line: link.dataset.line && Number(link.dataset.line) });
	}
});

// --- Messages

let shown;
let last = {};

/** Draws a part again only if what it shows changed. */
function update(key, value, draw) {
	const text = String(JSON.stringify(value));
	if (last[key] !== text) {
		last[key] = text;
		draw();
	}
}

addEventListener('message', ({ data }) => {
	switch (data.type) {
		case 'setup':
			last = {};
			return renderSetup(data);
		case 'state': {
			const running = state?.thread?.running;
			state = data.state;
			show(state.screen);
			const { agents, groups, thread, folder } = state;
			if (state.screen === 'agents') { update('agents', agents, renderAgents); }
			update('threads', [groups, thread?.id], renderThreads);
			update('title', thread, renderTitle);
			update('welcome', [groups, folder, !!thread], renderWelcome);
			update('composer', [state.composer, folder, thread?.id, thread?.running, sending, state.isRepository], renderComposer);
			if (shown !== draftKey()) {
				shown = draftKey();
				setText(saved.drafts[shown] ?? '');
			}
			if (running !== thread?.running) { renderFeed(new Set()); }
			return;
		}
		case 'items':
			if (data.all) {
				items = new Map();
				nodes.clear();
			}
			data.items.forEach(item => items.set(item.id, item));
			return renderFeed(data.all ? undefined : new Set(data.items.map(({ id }) => id)));
		case 'output':
			outputs.set(data.itemId, data.text);
			return renderFeed(new Set([data.itemId]));
		case 'sent':
			sending = false;
			if (data.sent) {
				contexts = [];
				images = [];
				delete saved.drafts.new;
				renderChips();
				setText('');
				scroller.scrollTop = scroller.scrollHeight;
			}
			if (state) { renderComposer(); }
			return;
		case 'draft':
			saved.drafts.new = data.text;
			vscode.setState(saved);
			if (state && !state.thread) { setText(data.text); }
			return;
		case 'context':
			if (!contexts.includes(data.label)) { contexts.push(data.label); }
			renderChips();
			return input.focus();
		case 'mentions':
			if (data.seq === suggestion.seq) { showSuggestions(data.entries.map(path => ({ text: `@${path}` }))); }
			return;
		case 'focus':
			return input.focus();
	}
});
renderChips();
renderSetup({ phase: 'working' });
send({ type: 'ready' });
