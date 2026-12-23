# YCode

[العربية](README.ar.md)

An IDE built from the Visual Studio Code source with coding agents as a first-class part of it: a chat beside your code, and an Agent Manager for running many agents at once. It also has Git the way Android Studio does it, and a VPN of its own. [T3 Code](https://github.com/pingdotgg/t3code) works in the background as the engine that runs the agents.

> YCode is unofficial. It is not affiliated with Microsoft, T3 Tools or Google. See [NOTICE.md](NOTICE.md).

## Download

Get the latest test build for Windows, Linux or macOS (Apple silicon) from [Releases](https://github.com/ahmedalgarbani/ycode/releases). On Windows, download `YCodeSetup-x64.exe`. The files are not signed with a paid certificate, so the system warns you the first time; the release notes explain what to do.

## Features

**Agents**
- **Chat** in the side panel and a full-size **Agent Manager** with the chats of all projects. Both are part of the IDE, with its theme, editor and diffs.
- Your own agents and sign-ins: Claude Code, Codex, Cursor, Antigravity and the others T3 Code supports. **Add or Manage Agents** installs them and signs you in.
- Model, effort, plan mode and access level under the text box; `@` for files, `/` for commands, and pasted images
- Approvals and questions in the chat, diffs in the editor, **Review** of all changes, and **Undo**, which takes back only what the agent changed
- **Separate copy** lets an agent work in its own Git worktree
- **Ask about code**, **Fix with Agent** on any error, and **Review Changes**
- Status bar count and a notification when an agent finishes or needs you
- **Agent rules**: edits the project's `AGENTS.md`

MCP servers, schedules, usage and other rarely used options are still on T3 Code's own page, under **Advanced Agent Settings**.

**Git like in Android Studio**
- **Commit** view: check boxes instead of staging, changelists, amend, commit and push, rollback, stash
- **Git** window: branch tree, commit graph, filters by text, user, date, branch and file, and the changes of each commit
- Right-click a commit to cherry-pick, revert, reset, undo, tag or branch; right-click a branch to check out, merge, rebase, update, rename or delete
- Smart Checkout, conflicts with *Accept Yours* and *Accept Theirs*, and a list of the commits before every push
- Prefer the original? Run **Switch Git Layout**, or set `ycode.git.layout` to `vscode`.

Not included yet: interactive rebase, and committing only some lines of a file.

**VPN**
- Import a WireGuard `.conf` file in the **VPN** view, or drop it there, and turn the VPN on. It needs no administrator rights and no other program.
- The IDE, its extensions, the agents, its terminals and Git over HTTPS then use the VPN. The rest of the computer does not.
- If the tunnel breaks, the IDE goes offline rather than showing your real address.

Everything VS Code does is still there; extensions come from [Open VSX](https://open-vsx.org).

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
| New chat | `Ctrl+Alt+N` | `Cmd+Alt+N` |
| Ask about code | `Ctrl+I` or `Ctrl+Alt+K` | `Cmd+I` or `Cmd+Alt+K` |
| Commit view | `Alt+0` or `Ctrl+Shift+G` | `Ctrl+Alt+0` or `Ctrl+Shift+G` |
| Git window | `Alt+9` | `Ctrl+Alt+9` |

`ycode.git.androidStudioShortcuts` adds Android Studio's own keys, such as `Ctrl+K` to commit, `Ctrl+Shift+K` to push and `Ctrl+T` to update.

## Build

You need Git, Go, the Node version in VS Code's `.nvmrc`, and [VS Code's build tools](https://github.com/microsoft/vscode/wiki/How-to-Contribute#prerequisites).

```bash
node scripts/prepare.mjs   # downloads the VS Code source into ./vscode and applies YCode to it
node scripts/dev.mjs       # compiles and starts it
node scripts/build.mjs     # or: builds the application into ./dist
```

The **Build app** workflow does this on GitHub for all three systems and publishes a release when `version` in `package.json` changes.

On first use, the agent panel offers to download the T3 Code engine (about 550 MB) to `~/.ycode/agents`. Then choose an agent and sign in to it.

## Good to know

- **Agents edit files without asking by default, and ask before most commands.** Change it under the text box.
- The engine's telemetry is off unless you turn on `ycode.agents.engineTelemetry`.
- Agents stop shortly after the last YCode window closes, unless you set `ycode.agents.keepRunning`.
- Agents work in local folders only, not over SSH, WSL or containers. The engine does not support Intel Macs.
- The VPN accepts WireGuard files, not OpenVPN ones. Git over SSH, and extensions that open raw connections of their own, do not go through it. Terminals that were already open must be reopened.
- A VPN file contains a private key. YCode keeps it in its user data folder and does not sync it.
- There is no AI tab completion. It needs a model service of its own; an Open VSX extension can add it.

## How it works

The repository holds only what differs from VS Code: `upstream.json` pins the version, `patches/` and `overlay/` change it, `branding/` has the icons, and `extensions/` has the agents, Git and VPN parts. `native/vpn` is the small Go program that runs the tunnel. One background process per user runs the engine on `127.0.0.1`, behind a proxy that admits only YCode's own windows.

```bash
npm ci
npm run typecheck
npm test
(cd native/vpn && go test ./...)
```

## License

[MIT](LICENSE)
