/* Draws one entry of a conversation. */

const vscode = acquireVsCodeApi();
const send = message => vscode.postMessage(message);
/** Rows the user opened stay open while they change. */
const opened = new Set();
/** Long outputs arrive only when asked for. */
const outputs = new Map();

function button(label, onClick, className = '') {
	const node = element('button', className, label);
	node.type = 'button';
	node.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); onClick(node); });
	return node;
}

const baseName = path => path.split(/[\\/]/).at(-1);
const counts = ({ additions, deletions }) => [...additions ? [element('span', 'plus', `+${additions}`)] : [], ...deletions ? [element('span', 'minus', `−${deletions}`)] : []];
const RUNNING = new Set(['pending', 'running', 'waiting']);

function statusDot(item) {
	return element('span', `dot ${RUNNING.has(item.status) ? 'busy' : item.status === 'failed' || item.exitCode ? 'bad' : ''}`);
}

/** A line that opens to show more. */
function row(item, summary, body, onOpen) {
	const node = element('details', 'step', element('summary', '', statusDot(item), ...summary));
	const fill = () => { if (node.childElementCount === 1) { node.append(...[body()].flat().filter(Boolean)); } onOpen?.(); };
	if (opened.has(item.id)) { node.open = true; fill(); }
	node.addEventListener('toggle', () => {
		opened[node.open ? 'add' : 'delete'](item.id);
		if (node.open) { fill(); }
	});
	return node;
}

function pre(text) {
	const node = element('pre', 'output', text);
	node.dir = 'ltr';
	return node;
}

function diff(text) {
	const node = element('pre', 'output diff');
	node.dir = 'ltr';
	node.append(...text.split('\n').filter(line => !/^(diff |index |--- |\+\+\+ )/.test(line)).map(line => element('span', line[0] === '+' ? 'plus' : line[0] === '-' ? 'minus' : line.startsWith('@@') ? 'dim' : '', `${line}\n`)));
	return node;
}

/** The input at once, the output when it has been fetched. */
function withOutput(item, input) {
	const output = outputs.get(item.id);
	return [input && pre(input), output === undefined ? undefined : output ? pre(output) : element('div', 'dim', RUNNING.has(item.status) ? 'No output yet.' : 'No output.')];
}
const fetchOutput = item => () => {
	if (outputs.get(item.id) === undefined || RUNNING.has(item.status)) { send({ type: 'output', itemId: item.id }); }
};

const STEPS = {
	reasoning: item => row(item, [item.streaming ? 'Thinking…' : 'Thought'], () => markdown(item.text ?? '')),
	command_execution: item => row(item, [element('span', '', item.title ?? item.description ?? 'Command'), element('code', 'dim', (item.input ?? '').split('\n')[0])], () => withOutput(item, item.input && `$ ${item.input}`), fetchOutput(item)),
	file_change: item => row(item, [element('span', '', item.status === 'completed' ? 'Edited' : 'Editing'), element('code', '', baseName(item.fileName)), ...counts(item)], () => item.diffStr ? diff(item.diffStr) : pre(item.fileName)),
	file_search: item => row(item, [element('span', '', 'Searched files'), element('code', 'dim', item.pattern ?? '')], () => withOutput(item, item.pattern), fetchOutput(item)),
	web_search: item => row(item, [element('span', '', 'Searched the web'), element('span', 'dim', (item.patterns ?? []).join(', '))], () => withOutput(item, (item.patterns ?? []).join('\n')), fetchOutput(item)),
	dynamic_tool: item => row(item, [element('span', '', item.title ?? item.toolName ?? 'Tool')], () => withOutput(item, item.input), fetchOutput(item)),
	compaction: item => row(item, ['Shortened the conversation to make room'], () => markdown(item.summary ?? '')),
};
const isStep = item => Object.hasOwn(STEPS, item.type);

const APPROVALS = [{ decision: 'accept', label: 'Allow' }, { decision: 'acceptForSession', label: 'Allow for this chat' }, { decision: 'decline', label: 'Deny' }];
const ASKS = { command: 'Run this command?', 'file-change': 'Change these files?', 'file-read': 'Read this file?', permission: 'Allow this?', 'mcp-elicitation': 'Allow this?' };

function approval(item) {
	if (!item.pending) { return undefined; }
	const answer = decision => () => { card.querySelectorAll('button').forEach(node => node.disabled = true); send({ type: 'answer', requestId: item.requestId, decision }); };
	const card = element('div', 'card ask',
		element('div', 'title', item.title ?? ASKS[item.requestKind] ?? 'Allow this?'),
		item.prompt && pre(item.prompt), item.reason && element('p', 'dim', item.reason),
		element('div', 'buttons', ...(item.options?.length ? item.options : APPROVALS).map(({ decision, label, warning }, index) => {
			const node = button(label, answer(decision), index === 0 ? '' : 'secondary');
			if (warning) { node.title = warning; }
			return node;
		})));
	return card;
}

function questions(item) {
	if (!item.pending) { return undefined; }
	const form = element('form', 'card ask');
	const read = item.questions.map((question, index) => {
		const field = element('fieldset', '', element('legend', '', question.question));
		field.dir = 'auto';
		const kind = question.multiSelect ? 'checkbox' : 'radio';
		const boxes = question.options.map(option => {
			const box = element('input');
			box.type = kind;
			box.name = `question-${index}`;
			field.append(element('label', 'option', box, element('span', '', element('strong', '', option.label), option.description && option.description !== option.label ? element('span', 'dim', option.description) : undefined)));
			return [box, option.value ?? option.label];
		});
		let custom;
		if (question.allowCustomAnswer !== false) {
			custom = element('input', 'custom');
			custom.placeholder = boxes.length ? 'Another answer…' : 'Your answer…';
			custom.dir = 'auto';
			custom.addEventListener('input', () => { if (custom.value && !question.multiSelect) { boxes.forEach(([box]) => box.checked = false); } });
			field.append(custom);
		}
		form.append(field);
		return () => {
			const chosen = [...boxes.filter(([box]) => box.checked).map(([, value]) => value), ...custom?.value.trim() ? [custom.value.trim()] : []];
			return [question.id, question.multiSelect ? chosen : chosen.at(-1) ?? ''];
		};
	});
	const submit = element('button', '', 'Answer');
	form.append(element('div', 'buttons', submit));
	form.addEventListener('submit', event => {
		event.preventDefault();
		const answers = read.map(get => get());
		if (answers.some(([, value]) => value.length === 0)) { return; }
		submit.disabled = true;
		send({ type: 'answer', requestId: item.requestId, answers: Object.fromEntries(answers) });
	});
	return form;
}

function changes(item) {
	if (!item.files?.length) { return undefined; }
	const files = item.files.map(file => {
		const node = button('', () => send({ type: 'diff', itemId: item.id, path: file.path }), 'file');
		node.append(element('span', 'name', baseName(file.path)), element('span', 'dim path', file.path.slice(0, -baseName(file.path).length)), ...counts(file));
		node.title = file.path;
		node.disabled = !item.restorable;
		return node;
	});
	return element('div', 'card changes',
		element('div', 'head', element('span', 'title', `${files.length} file${files.length === 1 ? '' : 's'} changed`),
			item.restorable && button('Review', () => send({ type: 'diffAll', itemId: item.id }), 'link'),
			item.restorable && button('Undo', () => send({ type: 'undo', itemId: item.id }), 'link')),
		...files);
}

const ITEMS = {
	user_message: item => {
		const text = element('div', 'text', item.text);
		text.dir = 'auto';
		return element('div', 'user', item.attachments?.length ? element('div', 'dim', item.attachments.map(({ name }) => `🖼 ${name}`).join('  ')) : undefined, text);
	},
	assistant_message: item => item.text ? markdown(item.text) : undefined,
	proposed_plan: (item, ready) => element('div', 'card', element('div', 'title', 'Plan'), markdown(item.markdown ?? ''),
		ready && element('div', 'buttons', button('Start building', node => { node.disabled = true; send({ type: 'implement', itemId: item.id }); }))),
	todo_list: item => element('div', 'card todo', ...item.steps.map(step => {
		const node = element('div', step.status, element('span', 'mark', { completed: '✓', running: '●' }[step.status] ?? '○'), element('span', '', step.text));
		node.dir = 'auto';
		return node;
	})),
	approval_request: approval,
	user_input_request: questions,
	checkpoint: changes,
	error: item => element('div', 'card error', item.failure?.message ?? 'Something went wrong.'),
	system_notice: item => element('div', 'notice', item.message),
	run_interrupt_result: () => element('div', 'notice', 'Stopped'),
	subagent: item => element('div', 'card', element('div', 'head', statusDot(item), element('span', 'title', item.title ?? 'Helper agent'), item.childThreadId && button('Open', () => send({ type: 'select', threadId: item.childThreadId }), 'link')),
		element('div', 'dim clamp', item.result ?? item.progress ?? item.prompt)),
	fork: () => element('div', 'notice', 'Continued from another chat'),
	handoff: () => element('div', 'notice', 'Another agent took over'),
};

/** Undefined for entries with nothing to show. `ready` means that a plan can be carried out now. */
function drawItem(item, ready) {
	// The engine reports this for every message; it only matters when it fails.
	if (item.input === 'Preparing workspace' && item.status === 'completed') { return undefined; }
	const node = isStep(item) ? STEPS[item.type](item) : ITEMS[item.type]?.(item, ready);
	if (node) { node.dataset.id = item.id; }
	return node;
}
