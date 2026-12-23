/* A small Markdown renderer. It builds elements and sets text, so nothing an agent writes can become HTML. */

function element(tag, className, ...children) {
	const node = document.createElement(tag);
	if (className) { node.className = className; }
	node.append(...children.filter(child => child !== undefined && child !== null && child !== false));
	return node;
}

const INLINE = /(`+)([\s\S]*?[^`])\1(?!`)|\*\*([\s\S]+?)\*\*|__([^_]+?)__|(?<![\w*])\*([^*\n]+?)\*(?!\w)|(?<!\w)_([^_\n]+?)_(?!\w)|~~([^~]+?)~~|\[([^\]\n]+)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?'"])/g;
/** A path, or a single name with an ending that is unlikely to be code such as `item.cost`. */
const FILE = /^(?=[^:]*[\\/]|[^:]+\.(?:[cm]?[jt]sx?|json|md|txt|css|s[ac]ss|less|html?|vue|svelte|py|ipynb|rb|php|java|kts?|swift|go|rs|c|h|cc|cpp|hpp|cs|dart|sh|ps1|bat|sql|ya?ml|toml|ini|env|xml|gradle|lock|svg|png|csv)(?::|$))(?:\.{0,2}\/)?[\w@.()[\]-]+(?:[\\/][\w@.()[\] -]+)*\.[A-Za-z]\w{0,9}(?::(\d+))?(?:[:-]\d+)?$/;

function fileLink(target, label) {
	const [, line] = FILE.exec(target);
	const link = element('a', 'file-link', ...label);
	link.href = '#';
	link.dataset.path = target.replace(/:\d+(?:[:-]\d+)?$/, '');
	if (line) { link.dataset.line = line; }
	return link;
}

function inline(text) {
	const nodes = [];
	let end = 0;
	for (const match of text.matchAll(INLINE)) {
		nodes.push(text.slice(end, match.index));
		end = match.index + match[0].length;
		const [, , code, strong, strong2, em, em2, del, label, target, url] = match;
		if (code !== undefined) {
			const value = code.replace(/^ (.*) $/, '$1');
			nodes.push(FILE.test(value) ? fileLink(value, [element('code', '', value)]) : element('code', '', value));
		} else if (strong ?? strong2) {
			nodes.push(element('strong', '', ...inline(strong ?? strong2)));
		} else if (em ?? em2) {
			nodes.push(element('em', '', ...inline(em ?? em2)));
		} else if (del) {
			nodes.push(element('del', '', ...inline(del)));
		} else {
			const address = target ?? url;
			if (/^(https?|mailto):/i.test(address)) {
				const link = element('a', '', label ?? address);
				link.href = '#';
				link.dataset.url = address;
				link.title = address;
				nodes.push(link);
			} else {
				nodes.push(FILE.test(address) ? fileLink(address, [label]) : label);
			}
		}
	}
	nodes.push(text.slice(end));
	return nodes.filter(node => node !== '');
}

function codeBlock(text, language) {
	const copy = element('button', 'copy', 'Copy');
	copy.addEventListener('click', () => {
		void navigator.clipboard.writeText(text);
		copy.textContent = 'Copied';
		setTimeout(() => copy.textContent = 'Copy', 1200);
	});
	const pre = element('pre', '', element('code', '', text));
	pre.dir = 'ltr';
	return element('div', 'code', element('div', 'code-head', element('span', '', language || ''), copy), pre);
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const cells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));

function list(lines) {
	const [, indent, marker] = LIST.exec(lines[0]);
	const node = element(/\d/.test(marker) ? 'ol' : 'ul');
	if (/^\d/.test(marker)) { node.start = parseInt(marker, 10); }
	let item;
	const flush = () => {
		if (!item) { return; }
		const [first, ...rest] = item;
		const task = /^\[([ xX])\]\s+(.*)$/.exec(first);
		const entry = element('li', task ? 'task' : '', task && (task[1] === ' ' ? '☐ ' : '☑ '), ...inline(task ? task[2] : first));
		if (rest.some(line => line.trim())) { entry.append(...blocks(rest.map(line => line.replace(/^ {1,4}|^\t/, '')))); }
		node.append(entry);
	};
	for (const line of lines) {
		const match = LIST.exec(line);
		if (match && match[1].length <= indent.length + 1) {
			flush();
			item = [match[3]];
		} else {
			item.push(line.slice(indent.length));
		}
	}
	flush();
	return node;
}

function blocks(lines) {
	const nodes = [];
	let paragraph = [];
	const flush = () => {
		if (paragraph.length) {
			nodes.push(element('p', '', ...paragraph.flatMap((line, index) => [...index ? [/ {2}$/.test(paragraph[index - 1]) ? element('br') : ' '] : [], ...inline(line.trim())])));
			paragraph = [];
		}
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line);
		const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
		if (fence) {
			flush();
			const body = [];
			while (++i < lines.length && !(lines[i].trim().startsWith(fence[1]) && !lines[i].trim().slice(fence[1].length).replaceAll(fence[1][0], ''))) { body.push(lines[i]); }
			nodes.push(codeBlock(body.join('\n'), fence[2]));
		} else if (heading) {
			flush();
			nodes.push(element(`h${heading[1].length}`, '', ...inline(heading[2])));
		} else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			flush();
			nodes.push(element('hr'));
		} else if (/^\s*>/.test(line)) {
			flush();
			const quote = [];
			for (; i < lines.length && /^\s*>/.test(lines[i]); i++) { quote.push(lines[i].replace(/^\s*> ?/, '')); }
			i--;
			nodes.push(element('blockquote', '', ...blocks(quote)));
		} else if (LIST.test(line) && (!paragraph.length || !/^\d/.test(line.trim()))) {
			flush();
			const items = [];
			for (; i < lines.length && (LIST.test(lines[i]) || /^\s+\S/.test(lines[i]) || (!lines[i].trim() && (/^\s+\S/.test(lines[i + 1] ?? '') || LIST.test(lines[i + 1] ?? '')))); i++) { items.push(lines[i]); }
			i--;
			nodes.push(list(items));
		} else if (line.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('-')) {
			flush();
			const row = (source, tag) => element('tr', '', ...cells(source).map(cell => element(tag, '', ...inline(cell))));
			const table = element('table', '', element('thead', '', row(line, 'th')));
			const body = element('tbody');
			for (i += 2; i < lines.length && lines[i].includes('|'); i++) { body.append(row(lines[i], 'td')); }
			i--;
			table.append(body);
			nodes.push(element('div', 'table', table));
		} else if (line.trim()) {
			paragraph.push(line);
		} else {
			flush();
		}
	}
	flush();
	return nodes;
}

function markdown(text) {
	const node = element('div', 'markdown', ...blocks(text.replace(/\r\n?/g, '\n').split('\n')));
	// Arabic and English answers each read in their own direction.
	node.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th').forEach(block => block.dir = 'auto');
	return node;
}
