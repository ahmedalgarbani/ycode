const vscode = acquireVsCodeApi();
const send = message => vscode.postMessage(message);

function element(tag, className, ...children) {
	const node = document.createElement(tag);
	if (className) { node.className = className; }
	node.append(...children.filter(child => child));
	return node;
}
function button(label, className, onClick, title) {
	const node = element('button', className, label);
	node.addEventListener('click', event => { event.stopPropagation(); onClick(); });
	if (title) { node.title = title; node.setAttribute('aria-label', title); }
	return node;
}

function size(bytes = 0) {
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let unit = 0;
	for (; bytes >= 1000 && unit < units.length - 1; unit++) { bytes /= 1000; }
	return `${bytes.toFixed(unit && bytes < 100 ? 1 : 0)} ${units[unit]}`;
}
function since(time) {
	const seconds = Math.max(0, Math.round((Date.now() - new Date(time)) / 1000));
	const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
	return h ? `${h} h ${m} min` : m ? `${m} min ${s} s` : `${s} s`;
}

const TITLES = { off: 'Off', connecting: 'Connecting…', connected: 'Connected' };

function draw({ enabled, selected, servers, status }) {
	const focused = document.activeElement?.dataset?.key;
	const known = servers.find(({ file }) => file === selected);
	if (!servers.length) {
		document.body.replaceChildren(element('div', 'empty',
			element('p', '', 'Add a WireGuard configuration file (.conf) from your VPN service, and everything YCode does goes through that VPN.'),
			element('p', 'dim', 'No installation and no administrator rights are needed.'),
			button('Add Configuration File', 'wide', () => send({ type: 'import' })),
			element('p', 'dim', 'You can also drop the file here.')));
		return;
	}
	const toggle = button('', `switch ${enabled ? 'on' : ''}`, () => send({ type: 'toggle' }), enabled ? 'Turn the VPN off' : 'Turn the VPN on');
	toggle.setAttribute('role', 'switch');
	toggle.setAttribute('aria-checked', String(enabled));
	toggle.dataset.key = 'switch';
	toggle.append(element('span', 'knob'));
	const fact = (name, value) => value && element('div', 'fact', element('span', 'dim', name), element('span', '', value));
	const connected = status.state === 'connected';
	const card = element('div', `card ${status.error ? 'problem' : status.state}`,
		element('div', 'head', element('div', 'grow', element('div', 'state', status.error && !connected ? 'Not connected' : TITLES[status.state]), element('div', 'dim', known?.name)), toggle),
		status.error && !connected && element('p', '', status.error),
		enabled && !connected && element('p', 'dim', 'YCode is offline until the VPN connects, so your real address is not shown.'),
		connected && fact('Location', status.country), connected && fact('Your address', status.ip ?? 'Looking…'),
		connected && fact('Server', status.endpoint), connected && fact('Connected for', since(status.connectedAt)),
		connected && fact('Received', size(status.rxBytes)), connected && fact('Sent', size(status.txBytes)));
	const rows = servers.map(server => {
		const row = element('div', `server ${server.file === selected ? 'selected' : ''}`,
			element('span', 'mark', server.file === selected ? '●' : '○'),
			element('div', 'grow', element('div', '', server.name), element('div', 'dim', server.country ?? server.endpoint), server.only && element('div', 'warn', `Only reaches ${server.only}`)),
			button('✕', 'remove', () => send({ type: 'remove', file: server.file }), `Remove ${server.name}`));
		row.tabIndex = 0;
		row.dataset.key = server.file;
		row.setAttribute('role', 'button');
		row.addEventListener('click', () => send({ type: 'use', file: server.file }));
		row.addEventListener('keydown', event => { if (event.target === row && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); send({ type: 'use', file: server.file }); } });
		return row;
	});
	document.body.replaceChildren(card, element('div', 'group dim', 'Servers'), ...rows, button('Add Configuration File', 'wide secondary', () => send({ type: 'import' })),
		element('p', 'dim', 'Covers the editor, extensions, terminals and agents in YCode. Other programs on this computer, and Git over SSH, do not use it.'));
	[...document.querySelectorAll('[data-key]')].find(node => node.dataset.key === focused)?.focus();
}

addEventListener('message', ({ data }) => draw(data));
addEventListener('dragover', event => event.preventDefault());
addEventListener('drop', async event => {
	event.preventDefault();
	const files = await Promise.all([...event.dataTransfer.files].filter(file => file.size < 65536).map(async file => ({ name: file.name, text: await file.text() })));
	if (files.length) { send({ type: 'dropped', files }); }
});
send({ type: 'ready' });
