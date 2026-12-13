<p align="center">
  <img src="docs/images/logo/jamat-banner.png" alt="Jamat - Just Another Multi-Agent Terminal" width="620">
</p>

# Jamat

**Just Another Multi-Agent Terminal.** An open-source desktop control center for running many
[Claude Code](https://www.anthropic.com/claude-code), Codex and Antigravity sessions at once, on
this computer and on the other computers you own.

The sessions do not live in the window. They run in a separate host process, so closing the client,
restarting it, or crashing it leaves every agent exactly where it was.

[![Download](https://img.shields.io/github/v/release/ludekvodicka/jamat?label=download&color=success&sort=semver)](https://github.com/ludekvodicka/jamat/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/ludekvodicka/jamat/actions/workflows/ci.yml/badge.svg)](https://github.com/ludekvodicka/jamat/actions)
[![Platform: Windows | macOS | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux%20%28beta%29-0078D6.svg)](#download)
[![Node (from source)](https://img.shields.io/badge/node%20(source)-%E2%89%A522.19-339933.svg?logo=node.js&logoColor=white)](#build-from-source)

![The Jamat workspace: the sessions tree, dockview tabs, and a live agent session](docs/images/01-workspace.png)

---

## Download

### **[Download the latest release](https://github.com/ludekvodicka/jamat/releases/latest)**

A ready-to-run installer, no clone and no build step. Or [build it from source](#build-from-source).

| Platform | File | Notes |
| --- | --- | --- |
| **Windows** | `Jamat-Setup-<version>.exe` | The platform this is developed and used on every day. Unsigned, so SmartScreen warns once: **More info, then Run anyway**. |
| **Linux** *(beta)* | `Jamat-<version>.AppImage` | `chmod +x` and run. Some distributions need `libfuse2`. |
| **macOS** *(beta, Apple Silicon)* | `Jamat-<version>-arm64.dmg` | Gatekeeper: right-click and **Open** the first time, or `xattr -cr /Applications/Jamat.app`. |

**You need at least one agent CLI** on your `PATH`: [Claude Code](https://www.anthropic.com/claude-code),
Codex or Antigravity (`agy`). The application carries its own runtime, so there is no separate
Node.js install to do. (You only need [Node](https://nodejs.org) if the agent CLI itself is
installed through npm.)

Installed Windows and Linux copies update themselves from GitHub Releases: a new version downloads
in the background, the status bar says when it is ready, and it installs when you click "Restart and
install" or the next time you quit. Nothing restarts on its own. macOS updates by hand until the
application is signed; the status bar links to the release page.

**Verify what you downloaded.** Every release ships a `SHA256SUMS.txt` next to the installers.
The builds are unsigned, so check yours: `sha256sum -c SHA256SUMS.txt`, or in PowerShell
`Get-FileHash <file> -Algorithm SHA256`.

**Coming from 0.2.x?** The public version jumps from `0.2.6` to `3.0.0` because the number now
tracks the generation of the codebase, and this is the third one. There is no public 1.x or 2.x and
there never will be. An installed 0.2.x copy updates in place and **starts with fresh state**:
nothing is converted, and nothing of the old installation is deleted either. The release notes say
exactly which directories stay behind.

---

## What it does

You have five agents working and two more on the computer in the next room. Jamat puts every one of
them in one workspace, tells you which is working and which is waiting on you, and lets you reach
the ones that are not on this machine. It runs the agent CLI as a local subprocess under your own
account, on your own keys. Nothing is proxied.

The thing that shapes everything else: **a session is not owned by the window it is drawn in.** A
separate host process owns the terminals. Close the client and the agents keep working; open it
again and they are still there, output intact. That is also what makes the rest possible, because
the client is then just one of several ways to reach a session.

Every project is a folder, which is worth saying out loud: nothing requires the folder to hold code.
A directory per subject, each with its own sessions and its own history, works just as well for the
things in your life that are not software.

## Highlights

- **Sessions that outlive the window.** The host process owns every terminal. Restart the client,
  or let it crash, and the agents carry on. Only an explicit stop ends a runtime.

- **One workspace, as many windows as you want.** A sessions tree on the left, dockview tabs in the
  middle, splits, extra named and colored windows, and a layout that comes back the way you left it.

- **Working, waiting, or done, per session.** Each session's state is read live from what the agent
  is actually doing, so the tree tells you where you are needed without opening anything. Turn on
  auto-switch and Jamat brings each waiting session forward in turn, then returns you to where you
  were after the last one.

- **A toolbar on every session.** Above the terminal: the plan the session works on with its
  progress, its ticket, a **Documents** menu with the plans and documents the session wrote or read,
  the worktree state, Session actions and Finish. Mark a session as a favorite and find it again in
  **Favorites** (`Ctrl+Shift+H`), also after it has ended.

  ![The Favorites list over a session, with the session toolbar above the terminal](docs/images/09-favorites.png)

- **Sections you file work into.** Every session sits in one: Pinned, Priority, the ordinary
  Sessions list, or a section you add. Choose it per session, or per project so new ones land there
  by themselves. A fork takes its parent's section. An agent starting work on your behalf marks the
  row with a bot state chip (`auto`, `wait`, `block`, `done`) instead, so machine-started sessions
  stay in their project and you see at a glance which ones need you.

  ![The sessions tree in its sections, with the Groups menu open](docs/images/07-groups.png)

- **Diffs against the baseline that makes sense.** The working tree against a checkpoint, an SVN
  base, or the commit a worktree was cut from. Or history: a git commit, an SVN revision, or the
  state after one specific message in the conversation.

  ![The File Changes view with a diff open](docs/images/03-file-changes.png)

- **A worktree per session, if you want one.** Turn on isolation in the launcher and the session
  gets its own git worktree and branch, with the project's own setup commands run in it first, and
  a merge back when you finish. The main copy stays clean. An SVN Finish can remove the worktree,
  keep it for more work, or **continue in the main copy**: the same agent conversation goes on in
  the project folder after the publish. Conflicts are settled by an agent, and you review the result
  before anything is committed.

- **See what a worktree Finish is doing.** While a Finish, a Discard or an update runs, the session
  shows the step it is on as a row under it: the svn command, the live last line of a running
  `svn update`, and a counted removal with a bar and the seconds it has taken.

- **Reach your other computers.** Pair two machines and their sessions appear in each other's tree:
  list them, start one, watch it live, type into it. Off until you turn it on, and explicit in both
  directions. [More below](#remote-computers).

- **Tickets and plans, each in its own session.** Tools > Tickets lists the open tickets of each
  project from a connected tracker (SvnTea is the first adapter). Pick tickets and Jamat starts one
  worker session for them; a plan or task file opens in its own session the same way. They gather in
  the **Tickets & Plans** section, and after the commit Jamat closes the tickets with a comment that
  names the revision.

  ![A plan session in the Tickets & Plans section, with its plan open beside the agent working on it](docs/images/10-tickets-plans.png)

- **Scheduled sessions.** Start an agent session daily, weekly, monthly, at an interval, once, or on
  a cron expression, with a prompt and a title template. The Timed sessions tab shows a preview of
  the next runs and the run history; the `timed` command of the CLI does the same from a script.

  ![The Timed sessions tab: schedules, the next runs and the run history](docs/images/08-timed-sessions.png)

- **Background agent tasks.** Merges, conflict resolution and ticket triage run as headless tasks on
  Claude, Codex or Antigravity, on your subscription login. A task shows as a row under its session,
  can ask you a question while it runs, and opens in a terminal when you want to take over.

- **Documents that render, and that you can edit.** The file viewer draws an enriched Markdown with
  tables, highlighted code, callouts, and inline Mermaid, Graphviz and Vega-Lite diagrams. A shipped
  skill teaches the agent to write in it, so a plan or a report comes back as a document instead of a
  wall of text. **Edit** turns a text file into an editor with syntax highlighting and `Ctrl+S`,
  also on a paired computer, and warns you when the file changed on disk.

  ![A Markdown file in the file viewer's Edit mode, with unsaved changes](docs/images/12-file-edit.png)

  ![A document rendered in the file viewer, with a diagram and highlighted code](docs/images/04-mdext.png)

- **Where you stand, on the status bar.** The model the front session runs on, its reasoning effort,
  context used against the window, and your rate limits for the current session and the week. The
  model and context are read from the agent's own transcript; the limits come from the provider.

  ![The status bar: host, model and context, and the rate meters](docs/images/06-status-bar.png)

- **Jump out of the output.** Right-click a file path an agent printed to open it in a tab or in VS
  Code, or open the directory around it.

- **An agent can drive Jamat.** The repository ships a Claude, a Codex and an Antigravity skill over
  a small JSON command line client, so an agent can list sessions, start one, schedule one, look at
  a terminal and type into it, on this machine or on a computer you have paired. Handing work to the machine that has the
  right code on it is a thing an agent can do by itself.

- **Read a page off a reMarkable.** Take the page currently on the tablet, or one page of the open
  document, and drop its path straight into the terminal that asked for it.

## Screenshots

|  |  |
| --- | --- |
| <img src="docs/images/01-workspace.png" alt="The workspace"><br>**The workspace** - sessions tree, tabs, and a live agent session in a terminal panel. | <img src="docs/images/02-launcher.png" alt="The launcher"><br>**The launcher** - pick a project, then the agent, the model, and whether the session gets its own worktree. |
| <img src="docs/images/03-file-changes.png" alt="File changes"><br>**File changes** - what this session touched, diffed against the baseline you choose. | <img src="docs/images/04-mdext.png" alt="A rendered document"><br>**Rendered documents** - diagrams, tables and highlighted code in the file viewer. |
| <img src="docs/images/05-remote.png" alt="A remote computer's sessions"><br>**Another computer's sessions** - a paired machine's sessions in your own tree. | <img src="docs/images/06-status-bar.png" alt="The status bar"><br>**The status bar** - model, effort, context used, and the rate meters. |
| <img src="docs/images/07-groups.png" alt="Session groups"><br>**Session groups** - Pinned, Priority and the sections you add: which section a session sits in is yours to choose. | <img src="docs/images/08-timed-sessions.png" alt="Timed sessions"><br>**Timed sessions** - schedules that start agent sessions, with the next runs and the run history. |
| <img src="docs/images/09-favorites.png" alt="Favorites"><br>**Favorites** - the sessions you marked, running or ended, one key away. | <img src="docs/images/10-tickets-plans.png" alt="Tickets and plans"><br>**Tickets & Plans** - a plan session with its plan open beside the agent that works on it. |
| <img src="docs/images/11-documents.png" alt="The Documents menu"><br>**Documents** - the plan and the documents a session wrote, from its toolbar. | <img src="docs/images/12-file-edit.png" alt="Edit mode"><br>**Edit mode** - edit a text file in the file viewer, here or on a paired computer. |

## Remote computers

Two running copies of Jamat can talk to each other directly. There is no relay, no cloud, no account:
one machine dials the other over your LAN or VPN.

**Pairing is explicit and mutual.** Each machine has one long-term key. You export a pairing bundle,
which carries a public key and an address and nothing else, and import it on the other side. Being
allowed to dial out and being willing to be dialed are separate rights, granted separately. Giving
another computer more access asks you to confirm its name and key fingerprint first; taking access
away asks nothing and drops live connections immediately.

**A selected remote session uses the source computer's workspace.** Its terminal, files and rich
previews, changes, tasks, Session actions and shared commit review stay tied to that source.
A person can review and finish SVN or Git work from either computer; the source records the result
and preserves unfinished work. While a session stays selected, a lost connection is redialled every
5 to 10 seconds until the source answers again. Machine settings, native
editor windows and pairing administration stay on their owning computer. To copy files from a
remote session's folder to this computer, `jamat-v3 files pull` reads them over the same
connection, checks each one by its SHA-256 and never overwrites a file unless you ask. See the
[workspace contract](docs/architecture/remote-session-workspace.md) for capabilities and recovery limits.

**It is off until you enable it.** The listener is disabled by default, and even switched on it
advertises `127.0.0.1` until you give it a real address. The peer listener's inbound firewall rule
is yours to add. Read [SECURITY.md](SECURITY.md) before opening it up.

**Remote startup on Windows:** Settings > Autolauncher installs a bundled independent launcher for
the current profile with a selectable executable, development checkout, packaged source build or
custom command. Settings shows the recorded target and checks its files before installation.
Sign in to the Jamat relay, choose **Nastavit spouštění Jamatu** for that PC, paste its invitation
into Settings, and approve Windows UAC.
Setup installs a logon task and a firewall rule restricted to the configured gateway. You must remain
signed in to Windows. The launcher keeps working after Jamat closes; its API only starts that one
profile. MiniWolService 2.0.0 is an API behind the relay, which owns the wake/start/setup UI.
The invitation is redeemed directly from that PC over trusted-LAN HTTP.

![A paired computer's sessions in the sessions tree](docs/images/05-remote.png)

## Architecture

A TypeScript monorepo with independent packages, each with its own lockfile and its own `node_modules`. The
split is by process rather than by layer: something gets its own package because it owns state that
outlives whoever called it.

| Package | What it is |
| --- | --- |
| `app-host` | The process that owns the terminals, and the reason a session survives the client. Create, inspect, attach, input, resize, stop and remove, over a token-guarded loopback HTTP and WebSocket API. It is agent-agnostic: it spawns exactly the command, environment and terminal size it is handed, and knows nothing about Claude or Codex. No import of its own leaves the package. |
| `lib-orchestrator` | The library both clients link, and the entire seam between a client and the host. Projects and their catalog, provider session history, durable session records, launching and reconciliation, work state, file changes and diffs, file viewing, the rate, model and transcript readers, git worktrees and merges, project setup, host control, and the transport-independent remote-control contract. It owns no process, and it is where the meaning of a session lives. |
| `app-client-ui` | The Electron client. Workspace windows, native menu, status bar, sessions tree, launcher, settings, dockview tabs, live terminal panels, Debug and Usage tabs, and native capabilities. It starts the gateway and the orchestrator as Electron utility processes and reaches the Host through them. |
| `app-gateway` | An Electron utility process that holds the Host connection, the terminal attachments, the authenticated LAN listener and the connections to paired computers. |
| `app-orchestrator` | An Electron utility process for the domain: authenticated loopback control, pairing, audit, remote source views, versioning, snap-ins (tickets, plans, review todos), scheduled sessions, agent tasks, tab requests, reMarkable and file access. |
| `app-mcp` | `jamat-mcp`, the stdio MCP server that gives a background agent task its Jamat tools (ask the person, decide a conflict, submit the result), bound to that one task by a token. |
| `app-codex` | A small process inside a Codex terminal that connects the native Codex TUI to its app-server and confirms the session's identity. |
| `app-launcher` | The optional Windows launcher that starts one configured Jamat profile on request from the LAN, independently of the desktop. |
| `app-relay` | An optional, separately deployed mobile web relay with its own login, for reaching paired computers from a phone. |
| `app-client-cli` | A short-lived JSON client for that control endpoint, and through it for paired computers. It owns no durable state, and no peer credential ever passes through it. |
| `mdext-renderer` | The renderer for the enriched Markdown the file viewer draws. Sources only; the client compiles it. |

Inside `lib-orchestrator` a directory is a subsystem, never a tier: `sessionManager/`,
`fileChangesManager/`, `fileViewer/`, `rateMonitor/`, `remoteControl/`, `git/`, and their neighbours,
each with its public surface at its root and its internals below it. The renderer imports the wire
types of those subsystems and almost never their code, which is what keeps Node out of the browser
half of the client.

[CONTRIBUTING.md](CONTRIBUTING.md) carries the rest: the conventions, how to run each surface, and
what has to be green before a change lands.

## Build from source

**Most people should just [download an installer](#download).** Build from source to work on Jamat,
or to run the command line client.

**Prerequisites:** Node.js 22.19 or newer, [pnpm](https://pnpm.io) (`corepack enable` picks up the
pinned version), and Claude Code, Codex or Antigravity on your `PATH`.

```bash
git clone https://github.com/ludekvodicka/jamat && cd jamat

# Install each required package: typecheck compiles every package, and the smokes spawn a real host.
pnpm install
pnpm -C app-host install
pnpm -C lib-orchestrator install
pnpm -C app-client-ui install
pnpm -C app-orchestrator install
pnpm -C app-client-cli install

pnpm run ui                                                 # the client
pnpm run host -- --config-dir <dir> --channel development   # a host on its own, if you want one
pnpm run jamat-v3 -- status                                 # the CLI against a running client

pnpm typecheck                                              # every TypeScript program
pnpm test                                                   # the unit suites
```

Configuration and state live in one directory, `~/.jamat-v3` by default, overridden with
`--config-dir` or `JAMAT_V3_CONFIG_DIR`. Every environment variable Jamat reads is named
`JAMAT_V3_*`.

## Security

Jamat starts processes, types into terminals and can be reached from another machine, so treat it
as a tool with real reach:

- **The host and the client's control endpoint listen on loopback only**, behind a token only your
  account can read.
- **The peer listener is off by default** and advertises `127.0.0.1` until you deliberately give it
  a LAN or VPN address. Its firewall rule is configured manually.
- **Autolauncher is enabled separately in Settings**. Its Windows setup requires administrator
  approval and manages its own gateway-restricted firewall rule. MiniWolService uses a signed
  fixed-profile startup API. Relay login protects its UI; a server-side bearer key protects MiniWol
  actions. Fixed-key HTTP replay is an accepted risk; invitation enrollment uses unencrypted LAN HTTP.
- **Pairing is explicit and pins the other machine's key**; the connection is signed and encrypted;
  what a peer may ask for is a closed allowlist; every accepted operation is audited.
- **A reply from a paired computer is untrusted input**, and the application marks it as such.
- Only enable the peer listener on a network you trust.

Found a vulnerability? Please report it privately, see [SECURITY.md](SECURITY.md).

## Roadmap

Honest "soon", no dates:

- Code signing on Windows and macOS.
- Proving the macOS and Linux builds on real hardware. They are built by CI on every release and
  they are not daily-driven by anyone yet.
- More agent CLIs beside Claude Code, Codex and Antigravity.

## FAQ

**Does my code go anywhere?** No. Jamat runs the agent CLI as a subprocess on your machine under
your account. The only traffic is the agent's own calls to its provider, plus the connection between
your own computers if you switch that on.

**Subscription or API key?** For your sessions, either. Jamat drives Claude Code, Codex and
Antigravity directly, so each one uses whatever credentials its own CLI is already configured with.
Jamat reads the stored token only to show you your rate limits, and never writes it. Background
agent tasks are the exception: they run on a subscription login only, and a task whose runtime
reports an API key fails.

**Why does the version jump from 0.2.6 to 3.0.0?** The number now tracks the generation of the
codebase, and this is the third. The first two generations were never released publicly. The old
tags stay on this repository as the archive of the 0.x line.

**I have 0.2.x installed. What happens?** It updates in place and starts empty. Nothing is converted
and nothing is deleted; the old configuration and state directories stay on disk for you to copy
from or remove. The release notes name them.

**How solid are the macOS and Linux builds?** They are built by the same release workflow and they
have not been run on real hardware by the maintainer. The code is largely platform-neutral, so they
should work, and "should" is exactly the right amount of confidence. Bug reports very welcome.

**What can I run in a session?** Claude Code, Codex, Antigravity, and a plain shell. Nothing else
has an adapter yet.

**Do I need Node.js?** Not for the application, which carries its own runtime. Only if the agent
CLI you use is installed through npm.

**How heavy is it?** An Electron client, so expect that baseline, plus one small terminal process
per running session in the host. The real cost is whatever the agents themselves use: five sessions
in Jamat cost about what five sessions in five terminals cost, gathered into one window.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Star and feedback

If Jamat is useful to you, a star helps other people find it. Ideas, questions and bug reports are
welcome in a [Discussion](https://github.com/ludekvodicka/jamat/discussions) or an
[Issue](https://github.com/ludekvodicka/jamat/issues).

## License

[MIT](LICENSE), and the components Jamat builds on are listed in
[THIRD-PARTY.md](THIRD-PARTY.md).

---

*Not affiliated with Anthropic, OpenAI or Google. Claude and Claude Code are products of Anthropic;
Codex is a product of OpenAI; Antigravity is a product of Google. Jamat is an independent tool that
runs them as your own local subprocesses, on your own keys.*
