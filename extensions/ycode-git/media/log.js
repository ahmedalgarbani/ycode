const ROW = 24;
const LANE = 14;
const MAX_LANES = 14;
const COLORS = ['#6a9ff8', '#e5a34a', '#5fbf77', '#c77dff', '#ef6b73', '#4fc3c7', '#d6c04a', '#f08fc0'];

const list = byId('commits');
const space = byId('space');
const branches = byId('branches');
const details = byId('details');

let log = { commits: [], refs: [], filter: {} };
let selected;
let loading = false;
const collapsed = new Set(['Tags']);

// --- Commits: only the visible rows exist, so long histories stay fast.

function render() {
	const { commits, graph } = log;
	space.style.height = `${commits.length * ROW}px`;
	const first = Math.max(Math.floor(list.scrollTop / ROW) - 5, 0);
	const last = Math.min(Math.ceil((list.scrollTop + list.clientHeight) / ROW) + 5, commits.length);
	const visible = graph?.slice(first, last) ?? [];
	const lanes = Math.min(Math.max(1, ...visible.flatMap(row => [row.column + 1, ...row.lines.flatMap(([from, to]) => [from + 1, to + 1])])), MAX_LANES);
	const width = lanes * LANE + 6;
	const nodes = [];
	for (let index = first; index < last; index++) {
		const commit = commits[index];
		const row = element('div', `commit ${commit.hash === selected ? 'selected' : ''} ${commit.parents.length > 1 ? 'merge' : ''}`);
		row.style.top = `${index * ROW}px`;
		row.style.paddingLeft = `${width}px`;
		row.setAttribute('role', 'option');
		row.setAttribute('aria-selected', String(commit.hash === selected));
		row.dataset.hash = commit.hash;
		const subject = element('span', 'subject', commit.subject);
		subject.title = commit.subject;
		const labels = element('span', 'refs');
		if (commit.hash === log.head) { labels.append(element('span', 'ref head', 'HEAD')); }
		labels.append(...commit.refs.filter(ref => ref !== 'HEAD').slice(0, 4).map(ref => refLabel(ref)));
		row.append(subject, labels, element('span', 'author', commit.author), element('span', 'date', formatDate(commit.date)));
		setContext(row, { webviewSection: 'commit', hash: commit.hash, head: commit.hash === log.head });
		nodes.push(row);
	}
	if (last > first) { nodes.unshift(drawGraph(first, last, width)); }
	if (!commits.length) { nodes.push(element('div', 'empty', log.head ? 'No commits match.' : 'No commits yet.')); }
	space.replaceChildren(...nodes);
	if (log.more && !loading && last > commits.length - 50) {
		loading = true;
		vscode.postMessage({ type: 'more' });
	}
}

function refLabel(name) {
	const [, kind, label] = /^refs\/(heads|remotes|tags)\/(.*)$/.exec(name) ?? [, 'other', name];
	return element('span', `ref ${kind}`, label);
}

function drawGraph(first, last, width) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('width', width);
	svg.setAttribute('height', (last - first) * ROW);
	svg.style.top = `${first * ROW}px`;
	const add = (tag, attributes) => {
		const node = document.createElementNS(svg.namespaceURI, tag);
		Object.entries(attributes).forEach(([name, value]) => node.setAttribute(name, value));
		svg.append(node);
	};
	const x = column => Math.min(column, MAX_LANES - 1) * LANE + 9;
	const y = index => (index - first) * ROW + ROW / 2;
	const color = index => COLORS[index % COLORS.length];
	for (let index = Math.max(first - 1, 0); log.graph && index < last; index++) {
		for (const [from, to, line] of log.graph[index].lines) {
			const [x1, x2, y1, y2] = [x(from), x(to), y(index), y(index + 1)];
			add('path', { d: from === to ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${y1 + ROW * 0.6} ${x2} ${y2 - ROW * 0.6} ${x2} ${y2}`, stroke: color(line), fill: 'none', 'stroke-width': 1.6 });
		}
	}
	for (let index = first; index < last; index++) {
		const row = log.graph?.[index];
		add('circle', { cx: x(row?.column ?? 0), cy: y(index), r: 4, fill: color(row?.color ?? 0) });
	}
	return svg;
}

function formatDate(seconds) {
	const date = new Date(seconds * 1000);
	const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
	return days === 0 ? `Today ${time}` : days === 1 ? `Yesterday ${time}` : `${date.toLocaleDateString()} ${time}`;
}

function select(hash) {
	selected = hash;
	render();
	vscode.postMessage({ type: 'select', hash });
}

list.addEventListener('scroll', () => requestAnimationFrame(render));
new ResizeObserver(render).observe(list);
for (const type of ['click', 'contextmenu']) {
	list.addEventListener(type, event => {
		const hash = event.target.closest('.commit')?.dataset.hash;
		if (hash && hash !== selected) { select(hash); }
	});
}
list.addEventListener('keydown', event => {
	const move = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[event.key];
	if (!move || !log.commits.length) { return; }
	event.preventDefault();
	const index = Math.min(Math.max(log.commits.findIndex(commit => commit.hash === selected) + move, 0), log.commits.length - 1);
	if (index * ROW < list.scrollTop) { list.scrollTop = index * ROW; }
	if ((index + 1) * ROW > list.scrollTop + list.clientHeight) { list.scrollTop = (index + 1) * ROW - list.clientHeight; }
	select(log.commits[index].hash);
});

// --- Branches

function renderBranches() {
	const scroll = branches.scrollTop;
	const { refs, filter } = log;
	const current = refs.find(ref => ref.current);
	const nodes = [branchRow({ name: '', label: 'All branches' }, !filter.ref)];
	if (log.head) { nodes.push(branchRow({ name: 'HEAD', label: current ? `HEAD (${current.label})` : 'HEAD (detached)' }, filter.ref === 'HEAD')); }
	for (const [title, kind] of [['Local', 'local'], ['Remote', 'remote'], ['Tags', 'tag']]) {
		const members = refs.filter(ref => ref.kind === kind);
		if (!members.length) { continue; }
		const open = !collapsed.has(title);
		const header = element('div', 'row group');
		header.append(element('span', `twistie ${open ? 'open' : ''}`), element('span', 'name', title), element('span', 'dim', String(members.length)));
		header.addEventListener('click', () => { collapsed[open ? 'add' : 'delete'](title); renderBranches(); });
		nodes.push(header);
		if (open) { nodes.push(...members.sort((a, b) => Number(b.current) - Number(a.current) || a.label.localeCompare(b.label)).map(ref => branchRow(ref, filter.ref === ref.name))); }
	}
	branches.replaceChildren(...nodes);
	branches.scrollTop = scroll;
}

function branchRow(ref, active) {
	const row = element('div', `row branch ${ref.kind ? 'nested' : ''} ${ref.current ? 'current' : ''} ${active ? 'selected' : ''}`);
	row.append(element('span', 'name', ref.label));
	if (ref.track) { row.append(element('span', 'dim', ref.track.replace(/ahead (\d+)/, '↑$1').replace(/behind (\d+)/, '↓$1').replace(', ', ' '))); }
	row.title = ref.label;
	row.addEventListener('click', () => { if (!active) { setFilter({ ref: ref.name || undefined }); } });
	if (ref.kind) {
		row.addEventListener('dblclick', () => vscode.postMessage({ type: 'checkout', ref: ref.name }));
		setContext(row, { webviewSection: 'branch', ref: ref.name, kind: ref.kind, current: ref.current, upstream: !!ref.upstream });
	}
	return row;
}

// --- Filters

function setFilter(change) {
	log.filter = { ...log.filter, ...change };
	list.scrollTop = 0;
	loading = true;
	vscode.postMessage({ type: 'filter', filter: log.filter });
}

let typing;
for (const id of ['text', 'author']) {
	byId(id).addEventListener('input', () => {
		clearTimeout(typing);
		typing = setTimeout(() => setFilter({ text: byId('text').value || undefined, author: byId('author').value || undefined }), 300);
	});
}
byId('since').addEventListener('change', event => setFilter({ since: event.target.value || undefined }));
for (const id of ['ref', 'path']) {
	byId(id).addEventListener('click', () => setFilter({ [id]: undefined }));
}

function renderFilters() {
	const { filter, refs } = log;
	for (const id of ['text', 'author', 'since']) {
		if (document.activeElement !== byId(id)) { byId(id).value = filter[id] ?? ''; }
	}
	const show = (id, label) => {
		byId(id).hidden = !label;
		byId(id).textContent = `${label} ✕`;
		byId(id).title = 'Remove this filter';
	};
	show('ref', filter.ref && (refs.find(ref => ref.name === filter.ref)?.label ?? filter.ref));
	show('path', filter.path);
}

// --- Details

function renderDetails(data) {
	if (!data) {
		details.replaceChildren(element('div', 'empty', 'Select a commit to see its changes.'));
		return;
	}
	const commit = log.commits.find(({ hash }) => hash === data.hash);
	const files = element('div', 'files');
	for (const change of data.changes) {
		const row = element('div', 'row change');
		row.append(fileLabel(change));
		row.addEventListener('click', () => {
			files.querySelector('.selected')?.classList.remove('selected');
			row.classList.add('selected');
			vscode.postMessage({ type: 'open', hash: data.hash, path: change.path, pin: false });
		});
		row.addEventListener('dblclick', () => vscode.postMessage({ type: 'open', hash: data.hash, path: change.path, pin: true }));
		files.append(row);
	}
	const [subject, ...body] = data.message.split('\n');
	const info = element('div', 'info');
	info.append(element('div', 'title', subject));
	if (body.join('').trim()) { info.append(element('pre', '', body.join('\n').trim())); }
	info.append(element('div', 'dim', `${data.hash.slice(0, 10)}  ${commit.author} <${commit.email}>`), element('div', 'dim', new Date(commit.date * 1000).toLocaleString()));
	const refs = element('div', 'refs');
	refs.append(...commit.refs.filter(ref => ref !== 'HEAD').map(refLabel));
	info.append(refs);
	details.replaceChildren(element('div', 'heading', `${data.changes.length} file${data.changes.length === 1 ? '' : 's'}`), files, info);
}

// --- Layout

const sizes = { branches: 170, details: 260, ...vscode.getState()?.sizes };
const applySizes = () => ['branches', 'details'].forEach(id => byId(id).style.width = `${sizes[id]}px`);
applySizes();
for (const splitter of document.querySelectorAll('.splitter')) {
	const id = splitter.dataset.for;
	splitter.addEventListener('pointerdown', event => {
		splitter.setPointerCapture(event.pointerId);
		const start = sizes[id];
		const move = next => {
			sizes[id] = Math.min(Math.max(start + (next.clientX - event.clientX) * (id === 'branches' ? 1 : -1), 100), innerWidth * 0.6);
			applySizes();
		};
		splitter.addEventListener('pointermove', move);
		splitter.addEventListener('lostpointercapture', () => {
			splitter.removeEventListener('pointermove', move);
			vscode.setState({ sizes });
		}, { once: true });
	});
}

addEventListener('message', ({ data }) => {
	if (data.type === 'log') {
		log = data;
		loading = false;
		if (!log.commits.some(commit => commit.hash === selected)) {
			selected = undefined;
			renderDetails();
		}
		renderFilters();
		renderBranches();
		render();
	} else if (data.type === 'details' && data.hash === selected) {
		renderDetails(data);
	}
});
renderDetails();
vscode.postMessage({ type: 'ready' });
