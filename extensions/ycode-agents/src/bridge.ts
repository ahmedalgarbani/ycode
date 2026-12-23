import { FRAME_SHORTCUTS } from './protocol';

/**
 * Runs inside the engine's page. A webview cannot open pop-ups and VS Code never sees keys pressed
 * in the nested frame, so links and shortcuts are handed to the page around it instead.
 * Kept as a string because it is served by the agent host, not bundled for the browser.
 */
export const BRIDGE_SCRIPT = `(() => {
	if (window.parent === window) { return; }
	const send = message => window.parent.postMessage(message, '*');
	const open = url => {
		try { send({ type: 'ycode.open', url: new URL(String(url), location.href).href }); } catch { /* not a URL */ }
	};
	// Some callers open a blank window first and navigate it later.
	const pendingWindow = () => {
		const doc = document.implementation.createHTMLDocument('');
		doc.addEventListener('click', event => {
			const link = event.target.closest && event.target.closest('a[href]');
			if (link) { event.preventDefault(); open(link.href); }
		});
		const target = { assign: open, replace: open };
		Object.defineProperty(target, 'href', { get: () => 'about:blank', set: open });
		return {
			closed: false, opener: null, document: doc, focus() { }, blur() { }, close() { this.closed = true; },
			get location() { return target; }, set location(url) { open(url); },
		};
	};
	window.open = (url, name) => {
		if (typeof name === 'string' && name.startsWith('t3-thread-popout')) { return null; }
		if (!url || url === 'about:blank') { return pendingWindow(); }
		open(url);
		return null;
	};
	document.addEventListener('click', event => {
		if (event.defaultPrevented || !(event.target instanceof Element)) { return; }
		const link = event.target.closest('a[href]');
		if (!link || link.hasAttribute('download') || !/^(https?|mailto):$/.test(link.protocol)) { return; }
		if (link.target === '_blank' || link.origin !== location.origin) {
			event.preventDefault();
			open(link.href);
		}
	});
	// The page focuses its text box when it loads or changes thread. From an unfocused frame that would
	// take the keyboard away from the editor mid-word, so it waits until the user comes to the frame.
	const focus = HTMLElement.prototype.focus;
	let wanted;
	HTMLElement.prototype.focus = function (options) {
		if (document.hasFocus()) { focus.call(this, options); } else { wanted = this; }
	};
	addEventListener('focus', event => {
		if (event.target !== window || !wanted) { return; }
		const element = wanted;
		wanted = undefined;
		// A click decides for itself where the focus goes.
		setTimeout(() => { if (document.activeElement === document.body) { focus.call(element); } });
	});
	const shortcuts = new Set(${JSON.stringify(Object.keys(FRAME_SHORTCUTS))});
	addEventListener('keydown', event => {
		// AltGr types characters and reports itself as Ctrl+Alt.
		if (event.isComposing || event.getModifierState('AltGraph')) { return; }
		const shortcut = (event.ctrlKey || event.metaKey ? 'c' : '') + (event.shiftKey ? 's' : '') + (event.altKey ? 'a' : '') + ':' + event.code;
		if (shortcuts.has(shortcut)) {
			event.preventDefault();
			event.stopImmediatePropagation();
			send({ type: 'ycode.shortcut', shortcut });
		}
	}, true);
})();`;
