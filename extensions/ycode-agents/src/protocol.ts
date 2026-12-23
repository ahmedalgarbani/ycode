/** Shared between the extension (one per window) and the agent host (one per user). No `vscode` import here. */

/** Everything the agent host serves itself lives under this prefix; all other paths go to the engine. */
export const CONTROL_PREFIX = '/__ycode';
export const SECRET_HEADER = 'x-ycode-secret';

/** Written by the host once it accepts connections. Readable by the current user only. */
export interface HostState {
	readonly pid: number;
	readonly proxyPort: number;
	readonly enginePort: number;
	readonly secret: string;
	readonly environmentId: string;
	/** The VPN's proxy that agents use, or empty. */
	readonly vpn: string;
}

export interface HostConfig {
	readonly dataDir: string;
	readonly launcher: string;
	readonly telemetry: boolean;
	/** Command line that opens a file in this IDE. Absent when it cannot be worked out. */
	readonly editorCommand?: { readonly electron: string; readonly cli: string };
}

const OPENABLE_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/** The address in an "open this link" message from the frame; undefined for anything unexpected. */
export function linkToOpen(message: unknown): string | undefined {
	const { type, url } = (message ?? {}) as { type?: unknown; url?: unknown };
	if (type !== 'ycode.open' || typeof url !== 'string' || !URL.canParse(url)) {
		return undefined;
	}
	const parsed = new URL(url);
	return OPENABLE_SCHEMES.has(parsed.protocol) ? parsed.href : undefined;
}

/**
 * IDE shortcuts that keep working while the frame has the keyboard. The list is fixed on purpose:
 * VS Code ignores key events a page makes up, and the frame must not become a way around that.
 * Keys are `[c][s][a]:<KeyboardEvent.code>`: Ctrl or Cmd, Shift, Alt.
 */
export const FRAME_SHORTCUTS: Readonly<Record<string, string>> = {
	'cs:KeyP': 'workbench.action.showCommands',
	':F1': 'workbench.action.showCommands',
	'c:KeyP': 'workbench.action.quickOpen',
	'c:KeyJ': 'workbench.action.togglePanel',
	'c:Backquote': 'workbench.action.terminal.toggleTerminal',
	'c:Digit1': 'workbench.action.focusFirstEditorGroup',
	'cs:KeyE': 'workbench.view.explorer',
	'cs:KeyF': 'workbench.view.search',
	'cs:KeyG': 'ycode.git.openCommit',
	'cs:KeyX': 'workbench.view.extensions',
	'ca:KeyE': 'ycode.agents.toggleManager',
	'ca:KeyL': 'ycode.agents.togglePanel',
	'ca:KeyN': 'ycode.agents.newTask',
};

export function shortcutCommand(message: unknown): string | undefined {
	const { type, shortcut } = (message ?? {}) as { type?: unknown; shortcut?: unknown };
	return type === 'ycode.shortcut' && typeof shortcut === 'string' && Object.hasOwn(FRAME_SHORTCUTS, shortcut) ? FRAME_SHORTCUTS[shortcut] : undefined;
}
