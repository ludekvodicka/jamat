<p align="center">
  <img src="docs/images/logo/jamat-banner.png" alt="Jamat - Just Another Multi-Agent Terminal" width="440">
</p>

<p align="center"><b>One desktop for all your coding agents.</b></p>

<p align="center">
  Run many Claude Code, Codex and Antigravity sessions side by side, on this computer and on the others you own.<br>
  Close the window, restart it, or let it crash: every agent keeps working.
</p>

<p align="center">
  <a href="https://github.com/ludekvodicka/jamat/releases/latest"><img src="https://img.shields.io/github/v/release/ludekvodicka/jamat?label=download&color=success&sort=semver" alt="Download"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
  <a href="https://github.com/ludekvodicka/jamat/actions"><img src="https://github.com/ludekvodicka/jamat/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="#download"><img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20(beta)%20%7C%20Linux%20(beta)-0078D6.svg" alt="Platform"></a>
</p>

<p align="center">
  <a href="#download"><b>Download</b></a> ·
  <a href="#tour"><b>Tour</b></a> ·
  <a href="#remote-computers"><b>Remote</b></a> ·
  <a href="#more-features"><b>Features</b></a> ·
  <a href="#faq"><b>FAQ</b></a> ·
  <a href="#build-from-source"><b>Build</b></a>
</p>

<p align="center">
  <img src="docs/images/01-workspace.png" alt="The Jamat workspace: sessions in their groups and a live agent session" width="900">
</p>

## Why Jamat

<table>
  <tr>
    <td width="33%" valign="top">
      <p><b>Sessions outlive the window</b></p>
      A separate host process owns every terminal. Restart the client, or let it crash, and the agents carry on. Only an explicit stop ends a session.
    </td>
    <td width="33%" valign="top">
      <p><b>You see who needs you</b></p>
      Each session shows whether it is working, waiting for you, or done, read live from the agent. Auto-switch brings the waiting ones forward in turn.
    </td>
    <td width="33%" valign="top">
      <p><b>All your computers in one tree</b></p>
      Pair two machines and their sessions appear in each other's tree. Start, watch and type into a session on the computer that has the right code.
    </td>
  </tr>
</table>

Jamat runs each agent CLI as a local subprocess under your own account, on your own keys. Nothing is proxied. A project is just a folder, code or not.

## Get started

1. **[Download the installer](https://github.com/ludekvodicka/jamat/releases/latest)** for Windows, macOS (Apple Silicon) or Linux ([platform notes](#download)).
2. Install at least one agent CLI on your `PATH`: [Claude Code](https://www.anthropic.com/claude-code), Codex or Antigravity (`agy`).
3. Start Jamat, press **New session**, pick a folder, then choose the agent, the model, and whether the session gets its own worktree.

## Tour

### Groups and live status

Every session sits in a group, a section of the tree: Tickets & Plans, Scheduled sessions, Pinned, Priority, Sessions, or one you add. A row shows whether its agent works or waits. A worker that runs on its own (a ticket, plan or scheduled session) reports its state as a chip on its row: `auto`, `wait`, `block` or `done`.

<p align="center"><img src="docs/images/07-groups.png" alt="The sessions tree in its groups, with the Groups menu open on a session row" width="660"></p>

The status bar shows the active session's model, reasoning effort and context used, and your rate limits:

<p align="center"><img src="docs/images/06-status-bar.png" alt="The status bar: model, effort, context and the rate meter" width="428"></p>

### Diffs against the baseline you choose

Diff the working tree against Git `HEAD`, the SVN base, or the commit a worktree started from. You can also diff a Git commit, an SVN revision, or the state after one message of a Claude or Codex conversation.

<p align="center"><img src="docs/images/03-file-changes.png" alt="The File Changes view with a diff open" width="900"></p>

### Documents that render, and that you can edit

The file viewer draws Markdown with tables, highlighted code, callouts, and Mermaid, Graphviz and Vega-Lite diagrams. A shipped skill teaches the agent to write in it. **Edit** turns a text file into an editor with `Ctrl+S`, including on a paired computer, and warns you when the file changed on disk.

<p align="center"><img src="docs/images/04-mdext.png" alt="A rendered document with a diagram, a table and code" width="900"></p>

<details>
<summary><b>See Edit mode</b></summary>
<p align="center"><img src="docs/images/12-file-edit.png" alt="A Markdown file in Edit mode with unsaved changes" width="900"></p>
</details>

### Plans and tickets, each in its own session

Open a plan or task file, and Jamat starts a worker session for it. The toolbar shows the plan and the items the agent reported as done. One click opens the plan beside the agent. Tickets work the same way through a tracker adapter, and Jamat closes them after the commit with a comment that names the revision. The only adapter today is for SvnTea, a self-hosted forge that is not public yet.

<p align="center"><img src="docs/images/10-tickets-plans.png" alt="A plan session with its plan open beside the agent" width="900"></p>

### Scheduled sessions

Start an agent session daily, weekly, monthly, at an interval, once, or on a cron expression. Each schedule shows its next runs and its run history. The `timed-sessions` commands of the CLI do the same from a script.

<p align="center"><img src="docs/images/08-timed-sessions.png" alt="The Timed sessions tab with five schedules" width="900"></p>

### A toolbar on every session

The plan, the ticket, the worktree state, Session actions and Finish sit above the terminal. **Documents** lists the plans and notes the session wrote or read. Mark a session as a favorite and find it again with `Ctrl+Shift+H`, even after it ended.

<p align="center"><img src="docs/images/11-documents.png" alt="The Documents menu of a session, with its plan and the documents it wrote" width="662"></p>

## Remote computers

Computers connect directly over your LAN or VPN: no cloud, no account, no third-party relay.

- **Pairing is explicit and mutual.** Each side imports the other's public key, and each side decides separately whether it may dial out and whether it accepts calls. Widening a peer's access asks you to confirm its name and key fingerprint; revoking it drops live connections at once.
- **A remote session works like a local one.** Its terminal, files, changes and commit review stay on the source computer.
- **Pull files from a remote session.** `jamat-v3 files pull` copies files, checks each one by SHA-256, and never overwrites a file unless you pass `--overwrite`.
- **Off until you turn it on.** Read [SECURITY.md](SECURITY.md) first.

<p align="center"><img src="docs/images/05-remote.png" alt="A paired computer's sessions in the sessions tree" width="900"></p>

## More features

- **A worktree per session.** Turn on isolation in the launcher, and the session gets its own Git or SVN worktree, with the project's setup run first. The main copy stays clean. Finish merges a Git worktree back. An SVN Finish commits, keeps the worktree, or continues the same conversation in the main copy.
- **Agents settle conflicts.** Jamat saves both sides first, and you review the result before anything is committed.
- **Background agent tasks.** Merges, conflict resolution and ticket triage run as headless tasks on Claude, Codex or Antigravity. A task can ask you a question, and opens in a terminal when you want to take over.
- **As many windows as you want.** Splits, named and colored windows, and a layout that comes back as you left it.
- **Jump out of the output.** Right-click a path an agent printed to open it in a tab, in VS Code, or in its folder.
- **An agent can drive Jamat.** Shipped skills for Claude, Codex and Antigravity let an agent list, start, schedule and type into sessions through a JSON CLI, here or on a paired computer.
- **Agent language.** One setting makes agents write to you in your language. Code, commits and documents keep the project's language.
- **reMarkable pages (Windows).** Take the page on the tablet and drop its path into the terminal that asked for it.

## Download

**[Download the latest release](https://github.com/ludekvodicka/jamat/releases/latest)**

| Platform | File | First start |
| --- | --- | --- |
| **Windows** | `Jamat-Setup-<version>.exe` | SmartScreen warns once: **More info**, then **Run anyway**. |
| **Linux** *(beta)* | `Jamat-<version>.AppImage` | `chmod +x` and run. Some distributions need `libfuse2`. |
| **macOS** *(beta, Apple Silicon)* | `Jamat-<version>-arm64.dmg` | Open it once, then **System Settings > Privacy & Security > Open Anyway**. If macOS says the app is damaged, run `xattr -cr /Applications/Jamat.app`. |

Windows is used every day; the Linux and macOS builds come from CI and are not yet tested on real hardware.

Windows and Linux copies update themselves from GitHub Releases: the update downloads in the background and installs when you restart or quit. macOS updates by hand until the app is signed; the status bar links to the release page.

> [!WARNING]
> The builds are unsigned. Every release ships `SHA256SUMS.txt`: check your file with `sha256sum -c --ignore-missing SHA256SUMS.txt` on Linux, `shasum -a 256 <file>` on macOS, or `Get-FileHash <file> -Algorithm SHA256` in PowerShell, and compare the hash with its line in the file.

## Security

Jamat starts processes, types into terminals and can be reached from another machine, so treat it as a tool with real reach.

- **Loopback only** for the host and the control endpoint, behind a token only your account can read.
- **The peer listener is off by default** and advertises `127.0.0.1` until you give it a real address. You add its inbound firewall rule yourself; enable it only on a LAN or VPN you trust.
- **Pairing pins the other machine's key.** The connection is signed and encrypted, a peer may ask only for a closed allowlist of operations, and every accepted one is audited.
- **A reply from a paired computer is untrusted input**, and the application marks it as such.
- **The optional Windows Autolauncher**, which starts Jamat on a PC on request through a relay that you host, is off by default and needs administrator approval to install.

Found a vulnerability? Report it privately, see [SECURITY.md](SECURITY.md).

## FAQ

**Does my code go anywhere?** No. Jamat runs the agent CLI as a subprocess on your machine under your account. Your code and prompts go only where that CLI sends them. Jamat itself connects to GitHub Releases for its own updates, to your provider's usage endpoint for the rate meters, and to the agent CLIs' release feeds to show CLI updates. It connects to a ticket tracker or to your other computers only if you set them up.

**Subscription or API key?** For your sessions, either: each agent uses the credentials its own CLI is configured with. Jamat uses the stored login only to read your rate limits from the provider, and never writes it. Background agent tasks run on a subscription login only.

**What can I run in a session?** Claude Code, Codex, Antigravity, and a plain shell.

**Does Jamat change my agent setup?** When it starts, it links three skills into the skills folders of Claude Code, Codex and Antigravity. It never replaces a folder that you made. Set `JAMAT_V3_SKIP_SKILL_LINKS=1` to stop it.

**Do I need Node.js?** Not for the application, which carries its own runtime. You need it if your agent CLI comes from npm, and for the shipped skills that let an agent drive Jamat, because they are Node scripts.

**How heavy is it?** An Electron client, plus one small terminal process per running session in the host. Five sessions in Jamat cost about what five sessions in five terminals cost.

**Why does the version jump from 0.2.6 to 3.0.0?** The number tracks the generation of the codebase, and this is the third. An installed 0.2.x copy updates in place and starts with fresh state; nothing is converted or deleted.

## Build from source

Requires Node.js 22.19 or newer and [pnpm](https://pnpm.io) (`corepack enable`; on Node.js 25 or later, run `npm install -g corepack` first).

```bash
git clone https://github.com/ludekvodicka/jamat && cd jamat
pnpm install
pnpm -C app-host install
pnpm -C lib-orchestrator install
pnpm -C app-client-ui install
pnpm -C app-orchestrator install
pnpm -C app-client-cli install

pnpm run ui                      # the client
pnpm run jamat-v3 -- status      # the CLI against a running client
pnpm typecheck                   # every TypeScript program
pnpm test                        # the test suites
```

Configuration lives in `~/.jamat-v3`, or `--config-dir` / `JAMAT_V3_CONFIG_DIR`. Jamat's own environment variables all start with `JAMAT_V3_`.

<a name="architecture"></a>
<details>
<summary><b>Architecture</b></summary>

A TypeScript monorepo split by process, not by layer: a package exists because it owns state that outlives its caller.

| Package | What it is |
| --- | --- |
| `app-host` | Owns the terminals; the reason a session survives the client. Agent-agnostic. |
| `app-client-ui` | The Electron client: windows, tree, tabs, terminals, settings. |
| `app-gateway` | Utility process: Host connection, terminal attachments, LAN listener, paired computers. |
| `app-orchestrator` | Utility process for the domain: control, pairing, versioning, snap-ins, schedules, agent tasks. |
| `lib-orchestrator` | The shared library of every package except the host: where the meaning of a session lives. |
| `app-client-cli` | Short-lived JSON client for the control endpoint. |
| `app-mcp` | `jamat-mcp`, the MCP server that gives a background task its Jamat tools. |
| `app-codex` | The bridge between the Codex TUI and its app-server. |
| `app-launcher`, `MiniWolService` | Optional remote startup on Windows: the launcher, and a Wake-on-LAN service. |
| `app-relay` | Optional self-hosted mobile relay. |
| `mdext-renderer` | The renderer for the enriched Markdown of the file viewer. |

[CONTRIBUTING.md](CONTRIBUTING.md) has the conventions and the checks.
</details>

## Roadmap

- Code signing on Windows and macOS.
- macOS and Linux builds proven on real hardware.
- More agent CLIs.

## Contributing

Issues and pull requests are welcome: [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Bugs go to [Issues](https://github.com/ludekvodicka/jamat/issues), ideas and questions to [Discussions](https://github.com/ludekvodicka/jamat/discussions). If Jamat is useful to you, a star helps other people find it.

## License

[MIT](LICENSE). Components Jamat builds on: [THIRD-PARTY.md](THIRD-PARTY.md).

---

<sub>Not affiliated with Anthropic, OpenAI or Google. Claude and Claude Code are products of Anthropic; Codex is a product of OpenAI; Antigravity is a product of Google. Jamat runs them as your own local subprocesses, on your own keys.</sub>
