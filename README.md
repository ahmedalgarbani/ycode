# YCode

[العربية](README.ar.md)

An IDE built from the Visual Studio Code source with coding agents as a first-class part of it: an agent panel beside your code, and an Agent Manager for running many agents at once. The agents run on [T3 Code](https://github.com/pingdotgg/t3code), so YCode has its providers and features.

> YCode is unofficial. It is not affiliated with Microsoft, T3 Tools or Google. See [NOTICE.md](NOTICE.md).

## Download

Get the latest test build for Windows, Linux or macOS (Apple silicon) from [Releases](https://github.com/ahmedalgarbani/ycode/releases). On Windows, download `YCodeSetup-x64.exe`. The files are not signed with a paid certificate, so the system warns you the first time; the release notes explain what to do.

## Features

**From T3 Code** (its interface, inside the IDE)
- The agents T3 Code supports, such as Claude Code, Codex, Cursor and Antigravity, using your own sign-ins
- Parallel threads, worktrees, plan mode, approvals, diffs, checkpoints, a terminal, a browser, skills and MCP

**In the IDE, in the style of Antigravity**
- **Agent panel** next to the editor, and a full-size **Agent Manager** as a tab or in its own window
- **Threads** view with status, a count in the status bar, and a notification when an agent finishes or needs you
- **New Task** in the open folder or in its own Git worktree
- **Ask about code** from the editor, **Fix with Agent** on any error, and **Review Changes** in source control
- **Agent rules**: edits the project's `AGENTS.md`
- Everything VS Code does; extensions come from [Open VSX](https://open-vsx.org)

**Conversations from other tools**
- **Export Conversations** writes Markdown or JSON
- **Continue a Conversation from Another Tool** hands the transcript to an agent in YCode

| Source | What is read |
| --- | --- |
| Antigravity | The readable log and the documents under `~/.gemini/antigravity*/brain` |
| VS Code, Insiders, VSCodium | Built-in chat history |
| Cursor | Conversations in its global storage |
| YCode, T3 Code | Threads (current storage format, not T3 Code's old one) |
| Claude Code, Codex, Gemini CLI | Session files |

Sources are only read, never changed. Tool results and private reasoning are left out. Antigravity conversations that exist only in its encrypted or binary files cannot be exported; YCode tells you how many there are. These formats are undocumented and can change with an update of the tool. Exports can contain secrets, so check them before sharing.

## Shortcuts

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Agent Manager | `Ctrl+Alt+E` | `Cmd+Alt+E` |
| Agent panel | `Ctrl+Alt+L` | `Cmd+Alt+L` |
| New task | `Ctrl+Alt+N` | `Cmd+Alt+N` |
| Ask about code | `Ctrl+I` or `Ctrl+Alt+K` | `Cmd+I` or `Cmd+Alt+K` |

## Build

You need Git, the Node version in VS Code's `.nvmrc`, and [VS Code's build tools](https://github.com/microsoft/vscode/wiki/How-to-Contribute#prerequisites).

```bash
node scripts/prepare.mjs   # downloads the VS Code source into ./vscode and applies YCode to it
node scripts/dev.mjs       # compiles and starts it
node scripts/build.mjs     # or: builds the application into ./dist
```

The **Build app** workflow does this on GitHub for all three systems and publishes a release when `version` in `package.json` changes.

On first use, the agent panel offers to download the T3 Code engine (about 550 MB) to `~/.ycode/agents`. Then sign in to a provider in the agent settings.

## Good to know

- **Agents have full access by default.** That is T3 Code's default: they run commands and edit files without asking. Change it under the text box in the agent panel.
- The engine's telemetry is off unless you turn on `ycode.agents.engineTelemetry`.
- Agents stop shortly after the last YCode window closes, unless you set `ycode.agents.keepRunning`.
- Agents work in local folders only, not over SSH, WSL or containers. The engine does not support Intel Macs.
- The agent panel opens the latest thread of your folder. In a folder without threads it can start on the project you used last, so check the project name above the text box.
- There is no AI tab completion. It needs a model service of its own; an Open VSX extension can add it.

## How it works

The repository holds only what differs from VS Code: `upstream.json` pins the version, `patches/` and `overlay/` change it, `branding/` has the icons, and `extensions/ycode-agents` is the agent integration. One background process per user runs the engine on `127.0.0.1`, behind a proxy that admits only YCode's own windows.

```bash
npm ci
npm run typecheck
npm test
```

## License

[MIT](LICENSE)
