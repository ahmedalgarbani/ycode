/* Shared by the Commit and Git views. */
const vscode = acquireVsCodeApi();
const byId = id => document.getElementById(id);

/** Creates an element. Text is always set as text, never as HTML: names and messages come from repositories. */
function element(tag, className, text) {
	const node = document.createElement(tag);
	if (className) { node.className = className; }
	if (text !== undefined) { node.textContent = text; }
	return node;
}

function setContext(node, context) {
	node.dataset.vscodeContext = JSON.stringify({ ...context, preventDefaultContextMenuItems: true });
}

/** A file name in the colour of its change, followed by its folder. */
function fileLabel(change) {
	const label = element('span', `file ${change.kind}`);
	const slash = change.path.lastIndexOf('/');
	label.append(element('span', 'name', change.path.slice(slash + 1)), element('span', 'dim', change.path.slice(0, Math.max(slash, 0))));
	label.title = `${change.from ? `${change.from} → ` : ''}${change.path} (${change.kind})`;
	return label;
}
