import type { CommandContextSubmenu, CommandId, CommandSurface, ValueCarryingCommandId, CommandDescriptor } from "../../lib-orchestrator/clientApi/commands.types"
export type { CommandContextSubmenu, CommandId, CommandMenuSection, CommandSurface, NewSessionPlace, CommandArgById, CommandArgOf, ValueCarryingCommandId, BareCommandId, CommandDescriptor } from "../../lib-orchestrator/clientApi/commands.types"
import type { WindowRole } from "./windowInfo"

/** The one source of commands: the native menu, the renderer registry and the tab context menu read it. */
export class AppCommands
{
  /**
   * Keys that belong to the terminal; no descriptor may take one (enforced by commands.test.ts).
   *
   * Escape and the four clipboard keys are on the list for the same reason as the rest: the terminal
   * answers them itself - cancel, copy, paste and the interrupt - and a menu accelerator fires
   * whatever has the focus, so a command taking one would break the terminal from a distance.
   */
  static readonly reservedTerminalKeysConst = [
    "Esc",
    "Ctrl+R",
    "Ctrl+J",
    "Ctrl+Enter",
    "Shift+Enter",
    "Ctrl+C",
    "Ctrl+V",
    "Ctrl+Shift+C",
    "Ctrl+Shift+V",
  ] as const

  private static readonly catalogConst: readonly CommandDescriptor[] = [
    /*
     * The one way into the launcher: it opens on its project screen, so a second command that only
     * opened the same screen was two menu items for one action. The overlay's own keys (F1, F3, F4,
     * F6, F7, F8, arrows, type-to-jump) are keydown inside the card and never enter this catalog -
     * which is also why F2 was free for the rename below: it gated the manage mode the launcher
     * retired on 2026-08-11 and has answered nothing since. F3 and Shift+F3 below are registered as
     * well: inside the open card they still toggle its view, and their command finds the overlay
     * claimed and opens nothing.
     *
     * It held Ctrl+N until 2026-08-31, when the two launcher cards became a swappable pair and one
     * accelerator per descriptor meant the third key had to go. Ctrl+N going rather than Ctrl+T is
     * what the pair is FOR: two keys opening the same launcher is the mistake that retired Ctrl+P
     * on 2026-08-11, and the key the pair is worth having is the one people reach for. Ctrl+N went
     * to the network card below on the same day.
     */
    {
      id: "session.new",
      title: "New Session",
      target: "renderer",
      windowScope: "any",
      menu: { section: "file", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+T",
      terminalSafe: true,
    },
    /*
     * The create card opened on the session in front: its project, agent and account, and its
     * worktree when it runs in one, so a second session can work in the same checkout. The shifted
     * key also links the new session under that one in the tree (`subsession`). Both act on the
     * active tab only: the native menu sends no session, and a row of the tree has its own menu.
     */
    {
      id: "session.newInProject",
      title: "New Session in Same Project",
      target: "renderer",
      windowScope: "any",
      menu: { section: "file", group: 0 },
      surfaces: ["menu"],
      accelerator: "F3",
      keyFor: "session.newBeside",
      terminalSafe: true,
    },
    {
      id: "session.newLinked",
      title: "New Linked Session",
      target: "renderer",
      windowScope: "any",
      menu: { section: "file", group: 0 },
      surfaces: ["menu"],
      accelerator: "Shift+F3",
      keyFor: "session.newLinkedBeside",
      terminalSafe: true,
    },
    {
      id: "session.history",
      title: "Historic sessions",
      target: "renderer",
      windowScope: "any",
      menu: { section: "file", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+H",
      terminalSafe: true,
    },
    {
      id: "session.favorites",
      title: "Favorite sessions",
      target: "renderer",
      windowScope: "main",
      menu: { section: "file", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+Shift+H",
      terminalSafe: true,
    },
    /*
     * The third profile of the same launcher, and the key the pair above freed. It is NOT part of
     * that pair: the preference swaps which card the two local keys open, and this one always opens
     * the network card, so `acceleratorOf` answers Ctrl+N under either value.
     *
     * A card rather than a second overlay, and a command rather than a mode of `session.new`,
     * because what it asks for is a different first question: which computer. The tree's context
     * action on a connected computer writes the same intent with the answer already filled in.
     */
    {
      id: "session.newRemote",
      title: "New Remote Session",
      target: "renderer",
      windowScope: "any",
      menu: { section: "file", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+N",
      terminalSafe: true,
    },
    // Ctrl+, is what every editor uses for settings and belongs to no terminal binding: readline
    // reads a bare comma, and the key is on neither the reserved list nor any other descriptor.
    {
      id: "settings.open",
      title: "Settings",
      target: "renderer",
      windowScope: "any",
      menu: { section: "file", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+,",
      terminalSafe: true,
    },
    {
      id: "app.quit",
      title: "Quit",
      target: "main",
      menu: { section: "file", group: 1 },
      surfaces: ["menu"],
      // Declared, not passed on: Electron's `quit` role binds this itself. It is here so the
      // gate knows the key is claimed. Windows and Linux; the first release platform is win32.
      accelerator: "Ctrl+Q",
      terminalSafe: true,
      role: "quit",
    },
    /*
     * The session block of the tab menu and of the sessions tree's menu. Every one of these acts on
     * ONE session: the tree names the clicked row's session through `CommandArgById`, and without
     * that argument the handler falls back to the session behind the tab the menu was opened on.
     * Which of them appear is decided by what that session ADMITS - the library's answer, read off
     * the snapshot, never re-derived here. The details dialog is the one exception: a name, a note
     * and a colour make sense for an ended session too, so it gates only on the tab being a
     * session's.
     *
     * The colour is the one command in this catalog that carries a value, which is why it may not
     * declare the `menu` surface: the native menu can send an id and nothing more.
     */
    // First of the block, and first of the whole menu, because it is the one row reached for
    // repeatedly: a colour is how a person tells one of a dozen rows from the next, and it is set
    // again and again while the rest of this block is opened once per session.
    {
      id: "session.setColor",
      title: "Session Appearance",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 0,
      carriesValue: true,
      terminalSafe: true,
    },
    // Offered only on a row that carries a bot chip; it removes the state and keeps the note (D13).
    {
      id: "session.clearAutomationState",
      title: "Clear bot state",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 0,
      terminalSafe: true,
    },
    // The one session command with a key, which is V1's key for the same dialog. An accelerator is
    // registered by the native menu item and by nothing else, so it declares the `menu` surface as
    // well - legal here because it carries no value, only an optional target. It sits in the Tab
    // section's first group, beside the two other things done to the tab in front.
    //
    // Named for what the dialog IS rather than for one of the things it does: it sets a name, a note
    // and a colour, and "Rename session" said only the first of the three.
    {
      id: "session.details",
      title: "Session properties…",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 0 },
      surfaces: ["menu", "contextMenu", "sessionsTree"],
      contextMenuGroup: 0,
      accelerator: "F2",
      terminalSafe: true,
    },
    /*
     * The launcher pre-bound to the place a click named - a project, or a category with the project
     * still to pick. It is `session.new` with the place filled in, which is exactly why it is a
     * second command: a place is a value, and the native menu can send an id and nothing more, so
     * `Ctrl+N` and the File menu keep pointing at the bare one.
     *
     * A PROJECT row's command, and no longer a session row's. On a session row it drew a second
     * "New session…" beside the one below, and the one below knows strictly more: the same project,
     * plus the name and the agent of the session that was clicked.
     */
    {
      id: "session.newHere",
      title: "New session…",
      target: "renderer",
      windowScope: "any",
      surfaces: ["sessionsTreeGroup"],
      contextMenuGroup: 1,
      carriesValue: true,
      terminalSafe: true,
    },
    /*
     * `New session` holds three blocks: fresh sessions beside the clicked session, fresh reference
     * sessions that pass the clicked session's reference as an initial prompt, and session fork
     * (offered whenever the session admits `fork`). None starts work outright: each opens
     * the create card with what the clicked session already answers.
     *
     * The session's own agent comes first in both agent blocks: `session.newBeside` and
     * `session.newReferenceBeside` keep the clicked session's agent, and the menus label them with
     * that agent's name. The other agents follow, filtered to those the session does not run.
     */
    {
      id: "session.newBeside",
      title: "New session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 0 },
      terminalSafe: true,
    },
    {
      id: "session.newInClaude",
      title: "Claude",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 0 },
      terminalSafe: true,
    },
    {
      id: "session.newInCodex",
      title: "Codex",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 0 },
      terminalSafe: true,
    },
    {
      id: "session.newInAntigravity",
      title: "Antigravity",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 0 },
      terminalSafe: true,
    },
    {
      id: "session.newReferenceBeside",
      title: "New reference session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 1 },
      terminalSafe: true,
    },
    {
      id: "session.newReferenceInClaude",
      title: "New Claude reference session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 1 },
      terminalSafe: true,
    },
    {
      id: "session.newReferenceInCodex",
      title: "New Codex reference session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 1 },
      terminalSafe: true,
    },
    {
      id: "session.newReferenceInAntigravity",
      title: "New Antigravity reference session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 1 },
      terminalSafe: true,
    },
    // Beside the reference sessions: the other way a new session points back at this one. Local
    // only, because `parent` is a record field of this computer. Shift+F3 runs it on the active tab.
    {
      id: "session.newLinkedBeside",
      title: "New linked session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 1 },
      terminalSafe: true,
    },
    {
      id: "session.fork",
      title: "Fork session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 1,
      contextSubmenu: { id: "new", group: 2 },
      terminalSafe: true,
    },
    /*
     * The other half of the fork, offered only where the session has ENDED: a resume brings that
     * very session back - its number, its name, its colour, its note - where a fork branches its
     * conversation into a new one. `Restart session` is the live half of the same operation and the
     * two are never drawn together.
     */
    {
      id: "session.resume",
      title: "Resume session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 2,
      terminalSafe: true,
    },
    {
      id: "session.restart",
      title: "Restart session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 2,
      terminalSafe: true,
    },
    {
      id: "session.compact",
      title: "Compact session",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 2,
      terminalSafe: true,
    },
    // The tab's way to the row's Finish; the tree row draws its own Finish button and menu item.
    {
      id: "session.finish", title: "Finish…", target: "renderer", windowScope: "any",
      surfaces: ["contextMenu"], contextMenuGroup: 2, terminalSafe: true,
    },
    // `Show`: the views of a session that open in its own tab's split.
    {
      id: "session.showActions", title: "Session actions", target: "renderer", windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"], contextMenuGroup: 3, contextSubmenu: { id: "show", group: 0 }, terminalSafe: true,
    },
    // The project todo list is a file of this computer, so the menus offer it for local sessions only.
    {
      id: "session.showTodos", title: "Todo list", target: "renderer", windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"], contextMenuGroup: 3, contextSubmenu: { id: "show", group: 0 }, terminalSafe: true,
    },
    // The processes list of a local session, opening in its own tab's split.
    {
      id: "session.showProcesses", title: "Processes", target: "renderer", windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"], contextMenuGroup: 3, contextSubmenu: { id: "show", group: 0 }, terminalSafe: true,
    },
    // The prompt draft of a local session, in its own tab's split with the caret in it.
    {
      id: "session.showDraft", title: "Draft", target: "renderer", windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"], contextMenuGroup: 3, contextSubmenu: { id: "show", group: 0 }, terminalSafe: true,
    },
    {
      id: "session.commitGit", title: "Git…", target: "renderer", windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"], contextMenuGroup: 3, contextSubmenu: { id: "commit", group: 0 }, terminalSafe: true,
    },
    {
      id: "session.commitSvn", title: "SVN…", target: "renderer", windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"], contextMenuGroup: 3, contextSubmenu: { id: "commit", group: 0 }, terminalSafe: true,
    },
    {
      id: "tab.openProjectFolder",
      title: "Project folder",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 3,
      contextSubmenu: { id: "open", group: 0 },
      terminalSafe: true,
    },
    // The project root, or the workspace file it holds: the main process chooses, from the session.
    {
      id: "session.openInVsCode",
      title: "VS Code",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 3,
      contextSubmenu: { id: "open", group: 0 },
      terminalSafe: true,
    },
    {
      id: "session.toggleFavorite",
      title: "Add to favorites",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 4,
      terminalSafe: true,
    },
    {
      id: "tab.copyProjectFolder",
      title: "Copy project folder",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 5,
      terminalSafe: true,
    },
    // Beside the folder copy, because it is the second thing somebody copies out of a session, and
    // the only one meant for a SECOND agent: the machine, the agent's own conversation id, the
    // directory and the transcript, in one block to paste.
    {
      id: "session.copyReference",
      title: "Copy unique session id",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu", "sessionsTree"],
      contextMenuGroup: 5,
      terminalSafe: true,
    },
    // The same two words on a project row, and two commands rather than a widened argument on the
    // pair above: those take a session and fall back to the tab in front, while a project row has a
    // path and no session of its own. One required argument each says so in the type.
    {
      id: "project.openFolder",
      title: "Open project folder",
      target: "renderer",
      windowScope: "any",
      surfaces: ["sessionsTreeGroup"],
      contextMenuGroup: 5,
      carriesValue: true,
      terminalSafe: true,
    },
    {
      id: "project.copyFolderPath",
      title: "Copy project folder",
      target: "renderer",
      windowScope: "any",
      surfaces: ["sessionsTreeGroup"],
      contextMenuGroup: 5,
      carriesValue: true,
      terminalSafe: true,
    },
    {
      id: "project.worktreeSetup",
      title: "Worktree setup…",
      target: "renderer",
      windowScope: "any",
      surfaces: ["sessionsTreeGroup"],
      contextMenuGroup: 5,
      carriesValue: true,
      terminalSafe: true,
    },
    // Only ever for the ONE provisional tab, so the tab menu filters on what that tab is. It says
    // the same thing a move or a double-click says, for someone who reaches for the menu instead.
    {
      id: "tab.keepOpen",
      title: "Keep Open",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu"],
      contextMenuGroup: 6,
      terminalSafe: true,
    },
    {
      id: "tab.close",
      title: "Close Tab",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 0 },
      surfaces: ["menu", "contextMenu"],
      contextMenuGroup: 6,
      accelerator: "Ctrl+W",
      terminalSafe: true,
    },
    {
      id: "tab.closeOthers",
      title: "Close Other Tabs",
      target: "renderer",
      windowScope: "any",
      surfaces: ["contextMenu"],
      contextMenuGroup: 6,
      terminalSafe: true,
    },
    {
      id: "tab.splitRight",
      title: "Split Right",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 1 },
      surfaces: ["menu", "contextMenu"],
      contextMenuGroup: 6,
      accelerator: "Ctrl+Shift+Right",
      terminalSafe: true,
    },
    {
      id: "tab.splitDown",
      title: "Split Down",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 1 },
      surfaces: ["menu", "contextMenu"],
      contextMenuGroup: 6,
      accelerator: "Ctrl+Shift+Down",
      terminalSafe: true,
    },
    {
      id: "tab.moveToNewWindow",
      title: "Move to New Window",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 1 },
      surfaces: ["menu", "contextMenu"],
      contextMenuGroup: 6,
      terminalSafe: true,
    },
    /*
     * The four moves, and the one group of this catalog whose keys are a CHORD: `Alt+T` arms, and
     * the second stroke picks a direction. It is `chord` rather than `accelerator` because Electron
     * holds one combination per item and can register neither half of this; the menu prints it and
     * `ShellChord` in the window delivers it, reading these very strings so that what a person sees
     * in the menu and what the window answers to cannot come apart. That is the one exception to
     * "the native menu is the single deliverer", and it is safe for the reason the field's own note
     * gives: nothing here is registered, so no stroke is dispatched twice.
     *
     * They are V1's keys, unchanged, because a key people already have in their fingers is the whole
     * point of porting the commands at all: n for the next group, p for the previous, u and d.
     */
    {
      id: "tab.moveRight",
      title: "Move Right",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 2 },
      surfaces: ["menu"],
      chord: "Alt+T Alt+N",
      terminalSafe: true,
    },
    {
      id: "tab.moveLeft",
      title: "Move Left",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 2 },
      surfaces: ["menu"],
      chord: "Alt+T Alt+P",
      terminalSafe: true,
    },
    {
      id: "tab.moveUp",
      title: "Move Up",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 2 },
      surfaces: ["menu"],
      chord: "Alt+T Alt+U",
      terminalSafe: true,
    },
    {
      id: "tab.moveDown",
      title: "Move Down",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 2 },
      surfaces: ["menu"],
      chord: "Alt+T Alt+D",
      terminalSafe: true,
    },
    {
      id: "tab.resetLayout",
      title: "Reset Layout",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tab", group: 3 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    // Ctrl+B shadows readline's backward-char and tmux's prefix, the same trade Ctrl+T and Ctrl+W
    // already make. Neither key is on the reserved list, and VSCode sets the same precedent.
    {
      id: "view.toggleLeftSidebar",
      title: "Toggle Left Sidebar",
      target: "renderer",
      windowScope: "main",
      menu: { section: "view", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+B",
      terminalSafe: true,
    },
    {
      id: "view.toggleRightSidebar",
      title: "Toggle Right Sidebar",
      target: "renderer",
      windowScope: "main",
      menu: { section: "view", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+Alt+B",
      terminalSafe: true,
    },
    {
      id: "view.toggleTabSidebar",
      title: "Toggle File Tools",
      target: "renderer",
      windowScope: "any",
      menu: { section: "view", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+G",
      terminalSafe: true,
    },
    {
      id: "view.fileChanges",
      title: "File Changes",
      target: "renderer",
      windowScope: "any",
      menu: { section: "view", group: 0 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    // The split of the local terminal in front; its sidebar's Todo tab opens the same item. Pressed
    // with the caret in the split's list, it hides the list, like Ctrl+D for the draft. Ctrl+E is the
    // end of line in a shell and an agent's prompt, asked for anyway (2026-12-19) when Ctrl+D went to
    // the prompt draft: End does the same there.
    {
      id: "view.projectTodos",
      title: "Project Todo",
      target: "renderer",
      windowScope: "any",
      menu: { section: "view", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+E",
      keyFor: "session.showTodos",
      terminalSafe: true,
    },
    // The prompt draft in the split of the local terminal in front, with the caret in it; pressed
    // again with the caret there, it hides the draft like Escape and the text stays. Ctrl+D is the
    // shell's end of input, asked for anyway: `exit` still ends a shell.
    {
      id: "view.promptDraft",
      title: "Prompt Draft",
      target: "renderer",
      windowScope: "any",
      menu: { section: "view", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+D",
      keyFor: "session.showDraft",
      terminalSafe: true,
    },
    {
      id: "view.fileBack",
      title: "Back in File Viewer",
      target: "renderer",
      windowScope: "any",
      surfaces: [],
      terminalSafe: true,
    },
    {
      id: "view.fileForward",
      title: "Forward in File Viewer",
      target: "renderer",
      windowScope: "any",
      surfaces: [],
      terminalSafe: true,
    },
    {
      id: "view.maximizeToggle",
      title: "Maximize Group",
      target: "renderer",
      windowScope: "any",
      menu: { section: "view", group: 0 },
      surfaces: ["menu"],
      accelerator: "F11",
      terminalSafe: true,
    },
    {
      id: "app.toggleDevTools",
      title: "Toggle DevTools",
      target: "main",
      menu: { section: "view", group: 1 },
      surfaces: ["menu"],
      // Declared for the gate, bound by Electron's own role. Nothing was doubled before this line
      // existed, and the reason was luck: this xterm encodes nothing for `Ctrl+Shift+<letter>`, so
      // the byte that would have arrived beside the role was empty.
      accelerator: "Ctrl+Shift+I",
      terminalSafe: true,
      role: "toggleDevTools",
    },
    {
      id: "tools.usage",
      title: "Usage",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tools", group: 0 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    {
      id: "tools.timedSessions",
      title: "Timed sessions",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tools", group: 0 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    {
      id: "tools.remarkable",
      title: "Remarkable",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tools", group: 0 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    {
      id: "tools.memory",
      title: "Memory files",
      target: "renderer",
      windowScope: "any",
      menu: { section: "tools", group: 0 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    // The only way anybody asks for an update, and it belongs to the main process because the
    // updater lives there: nothing is downloaded until this is clicked and answered. Its own group,
    // so a separator keeps a question about the whole application apart from a panel. No
    // accelerator - a key for something asked once a month would cost the terminal one for nothing.
    {
      id: "app.checkForUpdates",
      title: "Check for Updates…",
      target: "main",
      menu: { section: "tools", group: 1 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    // Opening a window is the main process's own work, which is also why `assertCovers` in the
    // renderer never has to know about it. Ctrl+Shift+D takes no reserved terminal key.
    {
      id: "window.new",
      title: "New Window",
      target: "main",
      menu: { section: "window", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+Shift+N",
      terminalSafe: true,
    },
    {
      id: "window.settings",
      title: "Window Settings",
      target: "renderer",
      windowScope: "any",
      menu: { section: "window", group: 0 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    {
      id: "debug.open",
      title: "Debug",
      target: "renderer",
      windowScope: "any",
      menu: { section: "debug", group: 0 },
      surfaces: ["menu"],
      accelerator: "Ctrl+Shift+D",
      terminalSafe: true,
    },
    // No accelerator and deliberately no `role: 'reload'`: the role would register Ctrl+R, which is
    // the shell's reverse-search.
    {
      id: "app.reload",
      title: "Reload",
      target: "main",
      menu: { section: "debug", group: 0 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
    // A whole-app restart, not a window reload: a main-process change needs the bundle rebuilt and
    // the process replaced, which Reload above cannot do. Its own group, so a separator keeps the
    // action that ends the client apart from the ones that do not.
    {
      id: "app.restart",
      title: "Restart App",
      target: "main",
      menu: { section: "debug", group: 1 },
      surfaces: ["menu"],
      terminalSafe: true,
    },
  ]

  static all(): readonly CommandDescriptor[]
  {
    return AppCommands.catalogConst
  }

  /**
   * For a surface that draws ONE command of its own - a button on a sidebar's title line naming the
   * key that does the same thing. It reads the accelerator here rather than repeating it, because a
   * tooltip that says a key the catalog no longer registers is worse than no tooltip.
   */
  static byId(id: CommandId): CommandDescriptor
  {
    const found = AppCommands.catalogConst.find((descriptor) => descriptor.id === id)
    if (!found)
      throw new Error(`Unknown command: ${JSON.stringify(id)}`)
    return found
  }

  /**
   * The key a menu prints beside a command: its own accelerator, or the one of the key command that
   * delivers it (`keyFor`). A chord is printed by the native menu only.
   */
  static shortcutOf(id: CommandId): string | undefined
  {
    return AppCommands.byId(id).accelerator
      ?? AppCommands.catalogConst.find((descriptor) => descriptor.keyFor === id)?.accelerator
  }

  /**
   * The runtime shadow of `ValueCarryingCommandId`, for a caller holding a plain `CommandId` - the
   * tab menu, whose ids arrive from a filtered catalog rather than as literals. The catalog's own
   * `carriesValue` flag is the source; `commands.test.ts` holds the flagged set and the type equal,
   * so the two cannot drift and this predicate cannot start lying.
   */
  static carriesValue(id: CommandId): id is ValueCarryingCommandId
  {
    return AppCommands.byId(id).carriesValue === true
  }

  /** The label of a session context menu's parent row. */
  static submenuTitleOf(id: CommandContextSubmenu): string
  {
    if (id === "new") return "New session"
    else if (id === "show") return "Show"
    else if (id === "commit") return "Commit"
    else if (id === "open") return "Open in"
    else throw new Error(`Unknown context submenu: ${JSON.stringify(id satisfies never)}`)
  }

  static forSurface(surface: CommandSurface): readonly CommandDescriptor[]
  {
    return AppCommands.catalogConst.filter((descriptor) => descriptor.surfaces.includes(surface))
  }

  static rendererFor(role: WindowRole): readonly CommandDescriptor[]
  {
    if (role === "main")
      return AppCommands.catalogConst.filter((descriptor) => descriptor.target === "renderer")
    else if (role === "holder")
      return AppCommands.catalogConst.filter(
        (descriptor) => descriptor.target === "renderer" && descriptor.windowScope === "any",
      )
    else
      throw new Error(`Unknown workspace role: ${JSON.stringify(role)}`)
  }
}
