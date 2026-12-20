import { useEffect, useState } from "react"
import type { AccountView } from "../../../../lib-orchestrator/agentAccounts/agentAccountsApi.types"
import { AppControl } from "../../ipc/appControl"
import type {
  SessionOperation,
  SessionTimedFacet,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { AppCommands, type CommandDescriptor, type CommandId } from "../../../shared/commands"
import type { CommandRegistry } from "../../commands/commandRegistry"
import { SessionCommandRun } from "../../commands/sessionCommandRun"
import { CommandMenuEntries } from "../../widgets/commandMenuEntries"
import {
  ContextMenu,
  type ContextMenuEntry,
  type ContextMenuPosition,
} from "../../widgets/contextMenu"
import { SessionMenuLabels, type TabSessionFacts } from "../../widgets/tabs/tabContextMenu"
import { type SessionAction, SessionNodeState } from "./sessionNodeState"

/**
 * The session row's menu. Its general commands come from the same catalog as the tab menu, followed
 * by the secondary operations currently admitted for this session. Every command runs with the
 * CLICKED row's session, which may have no tab open in this window at all. The container class is
 * the tab menu's on purpose: one builder, one stylesheet, one look.
 */
export function SessionsTreeContextMenu(props: {
  position: ContextMenuPosition
  commands: CommandRegistry
  /** The clicked row's session; every executed command names it. */
  sessionId: string
  /** What that session is, captured when the menu opened: a menu lives for a moment. */
  facts: TabSessionFacts
  actions: readonly SessionAction[]
  groupItem?: ContextMenuEntry
  parentItems?: readonly ContextMenuEntry[]
  timedSession?: SessionTimedFacet | null
  onAction: (action: SessionAction) => void
  onSwitchAccount: (accounts: readonly AccountView[]) => void
  onClose: () => void
}): React.JSX.Element
{
  const [accounts, setAccounts] = useState<readonly AccountView[]>([])
  const agentId = props.facts.agentId
  const currentAccount = props.facts.accountId ?? "main"
  useEffect(() =>
  {
    let active = true
    if ((agentId === "claude" || agentId === "codex") && props.facts.admits.includes("restart"))
      void AppControl.value("accounts.list", { excludeAccount: { agentId, accountId: currentAccount } }).then(result =>
      {
        if (active && result.ok) setAccounts(result.value.filter(account => account.agentId === agentId
          && account.accountId !== currentAccount && account.state === "active"))
      }).catch(() => {})
    return () => { active = false }
  }, [agentId, currentAccount, props.facts.admits])
  const switchItems: ContextMenuEntry[] = accounts.length > 0 ? [{ key: "switch-account", label: "Continue on another account…",
    onSelect: () => props.onSwitchAccount(accounts) }] : []
  const timedItems: ContextMenuEntry[] = props.timedSession
    ? [{
        key: "open-timed-schedule",
        label: "Open schedule…",
        title: `Open timed schedule "${props.timedSession.scheduleName}"`,
        onSelect: () => {
          if (props.timedSession)
            props.commands.execute("tools.timedSessions", { scheduleId: props.timedSession.scheduleId })
        },
      }]
    : []
  return (
    <ContextMenu
      position={props.position}
      ariaLabel="Session actions"
      className="jamat-tab-menu"
      items={SessionsTreeMenuItems.forNode(
        props.commands,
        props.sessionId,
        props.facts,
        props.actions,
        props.onAction,
      ).flatMap((item) => item.key === "session.setColor" && props.groupItem !== undefined ? [item, props.groupItem]
        // Another account continues the conversation, so it stands with Restart and Resume.
        : item.key === "session.restart" || item.key === "session.resume" ? [item, ...switchItems]
          : item.key === "session.details" ? [item, ...timedItems, ...(props.parentItems ?? [])]
            : [item])}
      onClose={props.onClose}
    />
  )
}

/**
 * Which catalog commands and current operations apply to THIS row. The command gates mirror the tab
 * menu's one for one, minus the "is this tab a session's" question the tree never has to ask: every
 * row here IS a session.
 */
export class SessionsTreeMenuItems
{
  /**
   * What a paired computer's row leaves out: VS Code and the todo file are this computer's, and the
   * remote row draws its own Session actions and copy items, gated on what the peer offers.
   */
  private static readonly localOnlyConst: ReadonlySet<CommandId> = new Set<CommandId>([
    "session.toggleFavorite", "session.openInVsCode", "session.showTodos", "session.showProcesses", "session.showDraft", "session.showActions", "session.copyReference",
    "session.newLinkedBeside",
  ])

  static forNode(
    commands: CommandRegistry,
    sessionId: string,
    facts: TabSessionFacts,
    actions: readonly SessionAction[],
    onAction: (action: SessionAction) => void,
    remoteEndpointId?: string,
  ): readonly ContextMenuEntry[]
  {
    const commandItems = CommandMenuEntries.of(
      SessionsTreeMenuItems.applicable(facts).filter((entry) => !remoteEndpointId || !SessionsTreeMenuItems.localOnlyConst.has(entry.id)),
      facts.color,
      {
        run: (id) => SessionCommandRun.at(commands, id, sessionId, remoteEndpointId),
        labelOf: SessionMenuLabels.of(facts.agentId, facts.isFavorite === true),
        setColor: (color) => commands.execute("session.setColor", { color, sessionId, ...(remoteEndpointId ? { remoteEndpointId } : {}) }),
      },
    )
    // A running session's way out is its own section right below the block that holds Restart session.
    const ending = facts.ended ? [] : SessionsTreeMenuItems.endings(actions, onAction)
    const restart = commandItems.findIndex((item) => item.key === "session.restart")
    const blockEnd = restart === -1 ? -1 : commandItems.findIndex((item, index) => index > restart && "kind" in item)
    const commandsWithEnding = ending.length === 0 || restart === -1 ? commandItems
      : blockEnd === -1 ? [...commandItems, SessionsTreeMenuItems.separator("tree-endings"), ...ending]
        : [...commandItems.slice(0, blockEnd), SessionsTreeMenuItems.separator("tree-endings"), ...ending,
            ...commandItems.slice(blockEnd)]
    const tools = SessionsTreeMenuItems.operations(actions, onAction, facts.ended, "tools")
    const removals = SessionsTreeMenuItems.operations(actions, onAction, facts.ended, "removals")
    return [
      commandsWithEnding,
      restart === -1 ? ending : [],
      tools,
      removals,
    ].filter((section) => section.length > 0)
      .flatMap((section, index) => index === 0 ? section
        : [SessionsTreeMenuItems.separator(`tree-section-${index}`), ...section])
  }

  private static separator(key: string): ContextMenuEntry
  {
    return { kind: "separator", key }
  }

  /** Finish, and Finish and purge, of a running session. */
  private static endings(
    actions: readonly SessionAction[],
    onAction: (action: SessionAction) => void,
  ): readonly ContextMenuEntry[]
  {
    const items: ContextMenuEntry[] = []
    if (actions.includes("finalize"))
      items.push({ key: "tree-finalize", label: "Finish session", onSelect: () => onAction("finalize") })
    // Arms the row's own button: stopping and deleting the conversation for good takes a second click.
    if (actions.includes("erase"))
      items.push({
        key: "tree-erase",
        label: "Finish and purge session…",
        title: "Stops the session, then permanently deletes its transcript, prompt history and Jamat records from this computer",
        onSelect: () => onAction("erase"),
      })
    return items
  }

  private static operations(
    actions: readonly SessionAction[],
    onAction: (action: SessionAction) => void,
    ended: boolean,
    section: "tools" | "removals",
  ): readonly ContextMenuEntry[]
  {
    const items: ContextMenuEntry[] = []
    for (const action of actions)
    {
      // Finish and Close are the row's own buttons, and Rerun is `Resume session` in the block above
      // since 2026-09-10: the catalog item opens the card that says what it will bring back.
      if (action === "finalize" || action === "close" || action === "reopen") continue
      else if (action === "retrySetup" || action === "updateMain")
      {
        if (section === "tools")
          items.push({ key: `tree-${action}`, label: SessionNodeState.actionLabelOf(action), onSelect: () => onAction(action) })
      }
      else if (action === "remove")
      {
        if (section === "removals")
          items.push({
            key: "tree-remove",
            label: "End session…",
            title: "Closes this row from the Sessions tree; the conversation stays in History (Ctrl+H)",
            onSelect: () => onAction(action),
          })
      }
      // A running session's Purge is drawn with its Finish; an ended one's beside End session, which it extends.
      else if (action === "erase")
      {
        if (ended && section === "removals")
          items.push({
            key: "tree-erase",
            label: "Purge session…",
            title: "Ends the session and permanently deletes its transcript, prompt history and Jamat records from this computer",
            onSelect: () => onAction(action),
          })
      }
      else
        throw new Error(`Unknown session action: ${JSON.stringify(action)}`)
    }
    return items
  }

  private static applicable(facts: TabSessionFacts): readonly CommandDescriptor[]
  {
    const admits = (operation: SessionOperation): boolean => facts.admits.includes(operation)
    // The four that open the create card need a place to open it on, which a session founded with no
    // directory at all does not have.
    const placed = facts.directoryPath !== null
    return AppCommands.forSurface("sessionsTree")
      // No gate on details, setColor or openProjectFolder: renaming and colouring ask nothing of
      // the runtime, so an ended or lost session keeps both, and the folder tab needs only the
      // session the row already is.
      .filter((descriptor) => descriptor.id !== "session.newBeside"
        || placed && admits("newBeside"))
      // Only ever OTHER agents: the one this session already runs is not an alternative to itself.
      .filter((descriptor) => descriptor.id !== "session.newInClaude"
        || placed && admits("newBeside") && facts.agentId !== null && facts.agentId !== "claude")
      .filter((descriptor) => descriptor.id !== "session.newInCodex"
        || placed && admits("newBeside") && facts.agentId !== null && facts.agentId !== "codex")
      .filter((descriptor) => descriptor.id !== "session.newInAntigravity"
        || placed && admits("newBeside") && facts.agentId !== null && facts.agentId !== "antigravity")
      .filter((descriptor) => descriptor.id !== "session.newReferenceBeside"
        || placed && admits("newBeside") && facts.agentId !== null)
      .filter((descriptor) => descriptor.id !== "session.newReferenceInClaude"
        || placed && admits("newBeside") && facts.agentId !== null && facts.agentId !== "claude")
      .filter((descriptor) => descriptor.id !== "session.newReferenceInCodex"
        || placed && admits("newBeside") && facts.agentId !== null && facts.agentId !== "codex")
      .filter((descriptor) => descriptor.id !== "session.newReferenceInAntigravity"
        || placed && admits("newBeside") && facts.agentId !== null && facts.agentId !== "antigravity")
      .filter((descriptor) => descriptor.id !== "session.newLinkedBeside" || placed && admits("newBeside"))
      .filter((descriptor) => descriptor.id !== "session.fork"
        || placed && admits("fork"))
      // Resume uses the selected record directly; only creation commands need a launcher binding.
      .filter((descriptor) => descriptor.id !== "session.resume"
        || admits("restart") && facts.ended)
      .filter((descriptor) => descriptor.id !== "session.restart"
        || admits("restart") && !facts.ended)
      .filter((descriptor) => descriptor.id !== "session.compact" || admits("compact"))
      .filter((descriptor) => descriptor.id !== "session.toggleFavorite" || facts.canFavorite === true)
      .filter((descriptor) => descriptor.id !== "session.clearAutomationState" || facts.hasAutomationState)
      .filter((descriptor) => (descriptor.id !== "session.commitSvn" && descriptor.id !== "session.commitGit") || facts.live)
      .filter((descriptor) => (descriptor.id !== "tab.copyProjectFolder" && descriptor.id !== "session.openInVsCode")
        || facts.directoryPath !== null)
  }

}
