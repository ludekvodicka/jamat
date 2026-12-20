import {
  SessionTreeHierarchy,
  type SessionTreeNesting,
  type SessionTreeParent,
} from "../../../../lib-orchestrator/sessionManager/sessionTreeHierarchy"
import { SessionGroups } from "../../../../lib-orchestrator/sessionManager/sessionGroups"
import { SessionTitle } from "../../../../lib-orchestrator/sessionManager/records/sessionTitle"
import { AutomationStates } from "../../../../lib-orchestrator/sessionManager/automationStates"
import { SessionProcesses, type SessionProcess } from "../../../../lib-orchestrator/sessionTasks/sessionProcesses"
import { SessionWorkspaceKeys } from "../../../shared/sessionWorkspace"
import type { ProjectBinding } from "../../../../lib-orchestrator/projectManager/projectManagerApi.types"
import type { AgentTaskAgentId, AgentTaskInfo, AgentTaskState } from "../../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import type { SessionUncommittedEntry } from "../../../../lib-orchestrator/sessionUncommitted/sessionUncommitted.types"
import type {
  AutomationState,
  SessionAgentId,
  SessionColorName,
  SessionInfo,
  SessionOutcome,
  SessionScriptRunInfo,
  SessionScriptsBadge,
  SessionsSnapshot,
  SessionStepInfo,
  SessionTicketStage,
  SessionTimedFacet,
  SessionWorkflowActionId,
  SessionWorktreeCleanupPhase,
  SessionWorktreeInfo,
  SessionWorktreeKind,
  SvnFinishPhase,
  WorktreeCardChip,
  SvnFinishResult,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  SessionShellCommandKind,
  SessionShellState,
  SessionSubagentState,
  SessionTaskListing,
  SessionTaskRow,
} from "../../../../lib-orchestrator/sessionTasks/sessionTasksApi.types"
import { TabControlTask } from "../../../shared/tabControl"
import { SessionsGroupsState, type SessionGroup } from "../../../shared/sessionsGroupsState"
import { SessionsFilterState, type SessionFilterStatus, type SessionsFilterValue } from "../../../shared/sessionsFilterState"
import { type TerminalTarget, TerminalTargetCodec } from "../../../shared/terminalTarget"
import type { UiSettingsNestingKey, UiSettingsValue } from "../../../shared/uiSettings"
import type { SplitPrimaryActionView } from "../../shell/splitPrimaryActionRegistry"
import { FinalizeAsks } from "../../overlays/finalize/finalizeModel"
import {
  type SessionAction,
  type SessionMergeBadge,
  type SessionGlyph,
  type SessionLandingBadge,
  type SessionLaunchBadge,
  type SessionMainUpdateBadge,
  SessionNodeState,
} from "./sessionNodeState"

/** `null` diff = nothing has measured this worktree yet; zero changes is a measurement, absence is not. */
export interface WorktreeBadge {
  kind: SessionWorktreeKind
  path: string
  /** git: the branch; svn: the checked-out URL. */
  branch: string
  /** A running SVN finish, or null; the title names the scope a review waits for. */
  finish: { phase: SvnFinishPhase; title: string } | null
  /** How the last SVN finish ended, or null while one runs or none has; the title is its lines. */
  outcome: { result: SvnFinishResult; title: string } | null
  /** An SVN action that waits for the person; the text is the workflow's badge, the title says why. It outranks the outcome. */
  needs: { text: string; title: string; tone?: "wait" | "error" | "done" | "running" } | null
  /** Why the worktree is still there after the session's end, or null; the title is the library's sentence. */
  cleanup: { phase: SessionWorktreeCleanupPhase; title: string } | null
  /** True when the worktree holds uncommitted changes so End session keeps it (WS-RMV-15, V34b). */
  changed?: boolean
}

/**
 * What the launcher needs to start something here without asking which project it is: the session's
 * own binding, handed on rather than rebuilt, because it is already the type the intent carries.
 * Only a catalog project has one - an ad-hoc directory has no category to be named by.
 */
export type ProjectLaunch = Extract<ProjectBinding, { kind: "project" }>

/** Live child sessions started by this session (via `parent` or `source.caller`), drawn as `⧗ <numbers>`. */
export interface WaitingChildrenBadge {
  /** Short child numbers joined by `, `, e.g. `182` or `182, 185`. */
  numbers: string
  /** Tooltip sentence, e.g. `Waiting for 182 (001e). Do not close.` */
  title: string
  /** Live children in display order, for tooltips, the close/remove guard and the row's open buttons. */
  children: readonly WaitingChild[]
}

export interface WaitingChild {
  sessionId: string
  label: string
  description: string
  /** The child's own terminal, which its button on the parent's row opens. */
  open: ScriptRunOpen
}

/** Independent facts. None is ever folded into another, which is the whole point of listing them. */
export interface SessionBadges {
  commitOpen: boolean
  /** Files this session changed and has not committed (the grey `*`), or null; a remote row's entry has no paths. */
  uncommitted: SessionUncommittedEntry | null
  agentId: SessionAgentId | null
  accountLabel?: string
  accountExhausted?: boolean
  worktree: WorktreeBadge | null
  /** A landed row: its main copy lacks what its worktree committed, and how far it is behind HEAD. */
  landing: SessionLandingBadge | null
  /** An UPDATE of a main copy this session runs, or that waits for the person. */
  mainUpdate: SessionMainUpdateBadge | null
  /** A turn settled or a runtime exited while the person was looking somewhere else. */
  attention: boolean
  completed: boolean
  /** The bot state a worker or snap-in wrote, drawn as an outlined chip; null for none or a value this build does not know. */
  automationState: AutomationState | null
  /**
   * A ticket session's work stage and where it works (`wt` its own worktree, `wc` the project copy),
   * drawn as a chip before the bot chip; null on any other session.
   */
  ticket: { stage: SessionTicketStage; isolation: "wt" | "wc" } | null
  /** Live child sessions started by this session; null when none are live. */
  waitingChildren: WaitingChildrenBadge | null
  /**
   * Whether this session has a terminal tab open in any workspace window. It is already what keeps
   * a completed row in the tree at all; the row reads it a second time to know whether its Close
   * button has anything to close.
   */
  tabbed: boolean
}

/**
 * Where a script run's terminal is, for a click that opens it. Null where the run has no record left
 * in this snapshot: there is no terminal behind it to open.
 */
export interface ScriptRunOpen {
  target: TerminalTarget
  tabTitle: string
}

/**
 * `open` is the terminal a running or failed badge opens; `logRunId` is the run whose saved log a
 * succeeded badge opens, null on a remote row: a log is local to the computer that ran it.
 */
export type ScriptsBadgeNode = SessionScriptsBadge & { open: ScriptRunOpen | null; logRunId: string | null }

export type ScriptRunNode = SessionScriptRunInfo & { open: ScriptRunOpen | null }

/** Which task a row stands for. The library resolves it again; the renderer never names a file. */
export type TaskRowRef = { kind: "subagent"; subagentId: string } | { kind: "shell"; shellId: string }

/** One sub-agent or background shell of a session, as the library listed it. */
export interface TaskRowNode {
  id: string
  sessionId: string
  task: TaskRowRef
  /** The agent type: `Explore`, `general-purpose`, `workflow`; a shell's `$ <command>`. */
  label: string
  /** A sub-agent's description; what the agent said a shell does, or empty. */
  description: string
  /** What it does now, one line, or null once its state settled; a shell has none. */
  detail: string | null
  state: SessionSubagentState | SessionShellState
  depth: 1 | 2
  /** Shell rows only: whether the full command starts a coding agent. */
  runs?: SessionShellCommandKind
}

/** One agent task of a session (D18): opens its pane. */
export interface AgentTaskRowNode {
  id: string
  sessionId: string
  task: { kind: "agent-task"; taskId: string }
  agentId: AgentTaskAgentId
  title: string
  state: AgentTaskState
  /** Present on ended rows that stay until closed (`interrupted`, `failed`, `result-invalid`): the `endedAt` stamp recorded on close. */
  closeStamp?: number
}

/** One row of a session's process group, in the library's order. */
export type ProcessRowNode =
  | { kind: "run"; sessionId: string }
  | { kind: "history"; run: ScriptRunNode }
  | { kind: "task"; row: TaskRowNode }
  | { kind: "agent-task"; row: AgentTaskRowNode }

/** The trailing overflow row when more than three processes are retained. */
export interface SessionProcessesMore {
  count: number
  /** Local sessions open the Processes tab; paired computers show the count only. */
  opens: boolean
}

/** The primary directly executable action exposed on a row while its Session actions split view is active. */
export interface SessionWorkflowPrimaryAction {
  workflowId: string
  actionId: SessionWorkflowActionId
  label: string
  title: string | null
}

/** At most three retained process rows (two plus `more` when over the limit), ordered running first, then newest. */
export interface SessionProcessesNode {
  /** `beside`: the `Nest sub-agents` setting is off, so the rows are drawn at the session row's level. */
  placement: "nested" | "beside"
  /** The session's number on `beside` rows, which no longer hang under it; null when nested or unnumbered. */
  numberPrefix: string | null
  rows: readonly ProcessRowNode[]
  more: SessionProcessesMore | null
}

export type TreeNode = { group: SessionGroup } & (
  | {
      kind: "category"
      id: string
      label: string
      /**
       * The catalog's own id, or null on the two roots the catalog does not name - AD-HOC and NO
       * PROJECT. Null is what says "nothing can be started from this row": there is no category to
       * open the launcher in.
       */
      categoryId: string | null
      children: readonly TreeNode[]
    }
  | {
      kind: "project"
      id: string
      label: string
      path: string
      /** Null on an ad-hoc directory, which is the one project row nothing can be launched from. */
      launch: ProjectLaunch | null
      /**
       * One of this row's sessions, for local folder actions to prove the path with. Null on a
       * remote row, whose path describes the target computer and is never opened on this one.
       */
      folderSessionId: string | null
      children: readonly TreeNode[]
    }
  | {
      kind: "session"
      id: string
      target: TerminalTarget
      operationScope: "local" | "remote"
      interactive: boolean
      sessionId: string
      title: string
      /** The session number and the reference id (`280 - 001e.H29`), kept whole before the truncated name; null when unnumbered. */
      titleId: string | null
      /** The remainder of `title` after `titleId` (including `" - "`), which truncates with an ellipsis. */
      titleName: string
      /**
       * What a tab for this session is called. It is not the row's own label: the row hangs under
       * the project already, and a tab does not.
       */
      tabTitle: string
      /** The person's note, or null. Never a label: the row offers it only as its tooltip. */
      note: string | null
      /** Where its worktree is or what became of it, or null; the tooltip carries it. */
      worktreeLine: string | null
      /** Present when launched from a timed session schedule; used for tooltip and Open schedule link. */
      timedSession?: SessionTimedFacet | null
      /** The name of the colour this session was given, or null. The row paints itself with it. */
      color: SessionColorName | null
      glyph: SessionGlyph
      badges: SessionBadges
      /** The library's badge about this session's before or after scripts, or null. */
      scriptsBadge: ScriptsBadgeNode | null
      /** The run this session's own launch waits for: a click on the row opens it instead. */
      waitingOn: ScriptRunOpen | null
      scriptHistoryRows: readonly ScriptRunNode[]
      /** The library composed a workflow for this session: the row's menu offers Show workflow. */
      workflow: boolean
      actionsMark?: { text: string; title: string; waiting: boolean; who?: import("../../../../lib-orchestrator/sessionManager/sessionManagerApi.types").WorktreeCardWho | null; primary?: string; taskId?: string; taskTitle?: string }
      /** Primary action of the active Session actions split view for this local session, or null. */
      workflowPrimary: SessionWorkflowPrimaryAction | null
      /** Primary action of the active split pane (Commit files, Publish verified changes), or null. */
      splitPrimary: SplitPrimaryActionView | null
      /** Finish… brings an open action forward; a requested run alone leaves Finish… on the row. */
      opensWorkflow: boolean
      /**
       * This row is filed in the section of the session above it, a script run under the session it
       * runs for or a session child under its parent, so a group of its own would change nothing on
       * screen.
       */
      filedWithParent: boolean
      /** A launch the Host keeps refusing, or null while nothing is holding one up. */
      launch: SessionLaunchBadge | null
      /** What the launch word says when it is pointed at, or null where there is no word. */
      launchTitle: string | null
      merge: SessionMergeBadge | null
      /** What the merge word says when it is pointed at, or null where there is no word. */
      mergeTitle: string | null
      /** True for an inner script run (requested run or service), which labels Stop and offers inline Remove once ended. */
      innerRun: boolean
      /** Operations available across the row and its context menu. */
      actions: readonly SessionAction[]
      /** What Finish is called here, or null on a row that offers none. */
      finalizeLabel: string | null
      /**
       * Whether a runtime is behind this row. It decides whether Finish takes the tab with it, and it
       * is a fact rather than something the view re-reads off the glyph: two derivations of one thing
       * is how the surface and the model come to disagree.
       */
      live: boolean
      endedAt: number | null
      /**
       * How it ended, as the library reads it, or null while it has not. The row draws this and
       * never the exit code: what a kill code means is not the tree's to decide.
       */
      outcome: SessionOutcome | null
      exitCode: number | null
      endedReason: string | null
      /** Its ordered process rows (inner runs, background shells and sub-agents), or null when none are retained. */
      processes: SessionProcessesNode | null
      /** What this client does for the session now, as the library said it; null while nothing runs. */
      step: SessionStepInfo | null
      /**
       * The script runs that still run for this one, or failed and still hold it. A run is something
       * that happened TO this session, so it is drawn under it rather than beside it, where it would
       * read as a second session the user started and does not recognise. Then the session children
       * of the same project, which are part of this one's work, each with its own runs under it.
       */
      children: readonly TreeNode[]
    }
)

export type TreeStateGroup = "attention" | "unread" | "running" | "read"

export interface TreeViewState {
  assignments?: ReadonlyMap<string, SessionGroup>
  group?: SessionGroup
  /** The list has the Tickets section, so a ticket session falls into it by itself (D15). */
  ticketsSection?: boolean
  filters: SessionsFilterValue
  filterText: string
  stateGroup?: TreeStateGroup
  /**
   * The sessions visible workspace windows have a tab in front for. Only the `attention` filter
   * reads it, and only to keep such a row on the list: opening a session is what TAKES its mark, so
   * under that filter the act of looking at a row removed it from under the cursor, mid-gesture.
   */
  inFront: ReadonlySet<string>
  /**
   * The sessions a workspace window has a tab open for, in front or not. A row whose session is in
   * here survives the state filter, so the tab bar and the tree cannot disagree about what exists.
   */
  tabbed: ReadonlySet<string>
  /**
   * When this build is happening, for closed-session filtering and task expiry. An
   * argument rather than a clock the model reads, so the build stays pure and its tests name the
   * moment. Whatever rebuilds the tree refreshes it - a snapshot poll, a filter change - so a
   * session leaves the window at the next rebuild rather than on the exact minute. Task deadlines
   * also rebuild the tree through the view's next-expiry timer.
   */
  now: number
  /** Task split items in this window, including inactive items. */
  openTaskKeys?: ReadonlySet<string>
  /** Ended agent tasks closed in the sessions tree: task key -> `endedAt` stamp when closed. */
  closedAgentTasks?: ReadonlyMap<string, number>
  /** Local sessions whose Session actions item is currently active in a split view. */
  openWorkflows?: ReadonlySet<string>
  /** Active split-pane primary actions keyed by `TerminalTargetCodec.key(target)`. */
  splitPrimaryActions?: ReadonlyMap<string, SplitPrimaryActionView>
  /** The display toggles of Settings; absent nests everything, as a file without them does. */
  nesting?: SessionsNesting
  /** Show plain background shells and requested script runs in the tree; absent hides them. */
  showHelperProcesses?: boolean
}

export interface TreeResult {
  nodes: readonly TreeNode[]
  emptyState: "none" | "noSessions" | "noMatch"
  nextTaskExpiryAt: number | null
  /**
   * What each node looked like when this result was built, by node id, so the next build compares
   * one string per node instead of serializing both sides again. A session's process rows are printed
   * apart from it, under `SessionsTreeModel.processesPrintKeyOf(id)`.
   */
  fingerprints: ReadonlyMap<string, string>
}

interface SessionEntry {
  info: SessionInfo
  badges: SessionBadges
  searchText: string
  targetKey: string
  group: SessionGroup
}

export interface SessionsTreeBuildOptions {
  namespace: string
  target: { kind: "local" } | { kind: "remote"; remoteEndpointId: string }
  operationScope: "local" | "remote"
  interactive: boolean
  allowLocalPaths: boolean
}

/** The one session a row is drawn under: the session a run runs for, or a session child's parent. */
type ParentLink = SessionTreeParent<SessionEntry>

export type SessionsNesting = SessionTreeNesting

/** What every session node of one build reads beside its own entry. */
interface NodeContext {
  children: ReadonlyMap<string, readonly SessionEntry[]>
  links: ReadonlyMap<string, ParentLink>
  /** Every session of the snapshot, matching or not: a run's terminal is opened by its own record. */
  byId: ReadonlyMap<string, SessionEntry>
  options: SessionsTreeBuildOptions
  tasks: ReadonlyMap<string, SessionTaskListing>
  /** This computer's agent tasks by parent session id; empty for a remote build. */
  agentTasks: ReadonlyMap<string, readonly AgentTaskInfo[]>
  nesting: SessionsNesting
  showHelperProcesses: boolean
  now: number
  openTaskKeys: ReadonlySet<string>
  closedAgentTasks: ReadonlyMap<string, number>
  openWorkflows: ReadonlySet<string>
  splitPrimaryActions: ReadonlyMap<string, SplitPrimaryActionView>
  nextTaskExpiryAt: number | null
}

/**
 * The sessions tree in one pure function: a snapshot and what the user filtered by go in, the nodes
 * a component draws come out. Every surface fact - which glyph a session gets, which project it
 * belongs to, what a filter hides, where an install is drawn - is decided here, so the component
 * only draws. Deciding in the component is how three different answers to "is this session live"
 * end up in one tree.
 */
export class SessionsTreeModel
{
  private static readonly taskRetentionMsConst = 5_000
  private static readonly emptyClosedAgentTasksConst: ReadonlyMap<string, number> = new Map()
  static readonly groupsConst = [
    { key: "attention", title: "Needs attention" },
    { key: "unread", title: "Idle unread" },
    { key: "running", title: "Running" },
    { key: "read", title: "Read" },
  ] as const satisfies readonly { key: TreeStateGroup; title: string }[]
  /**
   * A tree that was never built, for a section nothing can be in. Shared rather than made per call:
   * it holds no node, so nothing about it can differ between two of them.
   */
  static readonly emptyConst: TreeResult = {
    nodes: [],
    emptyState: "noSessions",
    nextTaskExpiryAt: null,
    fingerprints: new Map(),
  }
  static readonly nestedConst: SessionsNesting = SessionTreeHierarchy.nestedConst

  /** The Settings toggles as the build reads them; only `false` turns one off. */
  static nestingOf(settings: Pick<UiSettingsValue, UiSettingsNestingKey>): SessionsNesting
  {
    return {
      subagents: settings.sessionsNestSubagents !== false,
      worktrees: settings.sessionsNestWorktrees !== false,
      tickets: settings.sessionsNestTickets !== false,
    }
  }

  /** Only `true` shows plain background shells and requested script runs in the tree. */
  static showHelperProcessesOf(settings: Pick<UiSettingsValue, "sessionsShowHelperProcesses">): boolean
  {
    return settings.sessionsShowHelperProcesses === true
  }

  static build(
    snapshot: SessionsSnapshot,
    view: TreeViewState,
    marks: ReadonlySet<string>,
    previous: TreeResult | null,
    options: SessionsTreeBuildOptions = SessionsTreeModel.localOptions(),
    commitOpen: ReadonlySet<string> = new Set(),
    tasks: ReadonlyMap<string, SessionTaskListing> = new Map(),
    uncommitted: Readonly<Record<string, SessionUncommittedEntry>> = {},
    agentTasks: ReadonlyMap<string, readonly AgentTaskInfo[]> = new Map(),
  ): TreeResult
  {
    if (snapshot.sessions.length === 0)
      return { nodes: [], emptyState: "noSessions", nextTaskExpiryAt: null, fingerprints: new Map() }
    const waitingChildren = SessionsTreeModel.waitingChildrenByParent(snapshot.sessions, options)
    const entries = snapshot.sessions.map((info) =>
      SessionsTreeModel.entryOf(info, marks, options, commitOpen, view, uncommitted, waitingChildren.get(info.sessionId) ?? null))
    const byId = new Map(entries.map((entry) => [entry.info.sessionId, entry]))
    const nesting: SessionTreeNesting = {
      ...(view.nesting ?? SessionsTreeModel.nestedConst),
      separateTickets: view.ticketsSection === true,
    }
    const links = SessionTreeHierarchy.linksOf(entries, nesting)
    const families = SessionsTreeModel.familyGroupsOf(entries, links)
    const matching = entries.filter((entry) =>
    {
      if (SessionsTreeModel.heldByActions(entry, links, options)) return false
      const section = SessionTreeHierarchy.sectionOf(entry, links)
      const family = families.get(section.info.sessionId) ?? SessionsTreeModel.stateGroupOf(section)
      if (SessionsTreeModel.matches(section, family, entry, view)) return true
      // A run happened TO its parent, so a filter that keeps the parent keeps its running work. A
      // session child is work of its own and keeps its own filter.
      const link = links.get(entry.info.sessionId)
      return link?.via === "script" && SessionsTreeModel.matches(section, family, link.parent, view)
    })
    if (matching.length === 0)
      return { nodes: [], emptyState: "noMatch", nextTaskExpiryAt: null, fingerprints: new Map() }

    const children = SessionTreeHierarchy.childrenByParent(matching, links)
    const nested = new Set([...children.values()].flat().map((entry) => entry.info.sessionId))
    const roots = matching.filter((entry) => !nested.has(entry.info.sessionId))
    const context: NodeContext = { children, links, byId, options, tasks, agentTasks, nesting,
      showHelperProcesses: view.showHelperProcesses === true, now: view.now,
      openTaskKeys: view.openTaskKeys ?? new Set(), closedAgentTasks: view.closedAgentTasks ?? SessionsTreeModel.emptyClosedAgentTasksConst,
      openWorkflows: view.openWorkflows ?? new Set(),
      splitPrimaryActions: view.splitPrimaryActions ?? new Map(), nextTaskExpiryAt: null }
    const nodes = SessionsTreeModel.decorate(
      SessionsTreeModel.rootNodes(roots, snapshot, context),
      options,
      view.assignments,
    )
    return SessionsTreeModel.withIdentity(previous, {
      nodes,
      emptyState: "none",
      nextTaskExpiryAt: context.nextTaskExpiryAt,
      fingerprints: new Map(),
    })
  }

  private static worktreeBadgeOf(worktree: SessionWorktreeInfo, action: SessionInfo["svnAction"], workflow: SessionInfo["workflow"], view?: SessionInfo["worktreeView"], uncommittedCount = 0): WorktreeBadge
  {
    const phase = SessionNodeState.finishBadgeOf(worktree.finish)
    const needs = SessionNodeState.actionNeedsOf(action)
    const result = SessionNodeState.outcomeBadgeOf(worktree)
    const cleanup = SessionNodeState.cleanupBadgeOf(worktree)
    const changed = (worktree.diff !== null && worktree.diff.changedFiles > 0) || uncommittedCount > 0
    return {
      kind: worktree.kind,
      path: worktree.worktreePath,
      branch: worktree.branch,
      finish: phase === null
        ? null
        : { phase, title: view?.title ?? SessionNodeState.finishTitleOf(worktree.finish, action) ?? phase },
      outcome: result === null
        ? null
        : { result, title: SessionNodeState.outcomeTitleOf(worktree) ?? result },
      needs: needs === null ? null : { text: view?.title ?? SessionNodeState.needsTextOf(workflow), title: needs, tone: view?.tone },
      cleanup: cleanup === null ? null : { phase: cleanup, title: worktree.cleanup?.summary ?? cleanup },
      ...changed ? { changed: true } : {},
    }
  }

  /**
   * Where the session runs or ran, for the row's tooltip: the worktree with its kind, or where a
   * removed worktree's work went. Null for a session that never had one.
   */
  static worktreeLineOf(info: Pick<SessionInfo, "worktree" | "retiredWorktree">): string | null
  {
    if (info.worktree !== undefined)
    {
      const kind = SessionNodeState.worktreeKindLabelOf(info.worktree.kind)
      const cleanup = info.worktree.cleanup === undefined ? "" : `; ${info.worktree.cleanup.summary}`
      return `${kind} worktree ${info.worktree.worktreePath}${cleanup}`
    }
    if (info.retiredWorktree !== undefined)
    {
      const revisions = info.retiredWorktree.revisions
      return `Worktree ${info.retiredWorktree.worktreePath} removed after ${
        revisions.length === 0 ? "no commit" : revisions.join(", ")}`
    }
    return null
  }

  /**
   * Live linked children per starter session, computed over the full snapshot before filters so a
   * child in Tickets & Plans or hidden by a filter still marks its waiting parent.
   */
  private static waitingChildrenByParent(sessions: readonly SessionInfo[], options: SessionsTreeBuildOptions): ReadonlyMap<string, WaitingChildrenBadge>
  {
    const grouped = new Map<string, SessionInfo[]>()
    for (const session of sessions)
    {
      for (const parentId of SessionNodeState.waitedForBy(session))
      {
        const list = grouped.get(parentId)
        if (list === undefined) grouped.set(parentId, [session])
        else list.push(session)
      }
    }
    const badges = new Map<string, WaitingChildrenBadge>()
    for (const [parentId, list] of grouped)
    {
      const ordered = [...list].sort((a, b) => a.title.localeCompare(b.title) || a.sessionId.localeCompare(b.sessionId))
      const children = ordered.map((info) => SessionsTreeModel.waitingChildOf(info, options))
      badges.set(parentId, {
        numbers: children.map((child) => child.label).join(", "),
        title: `Waiting for ${children.map((child) => child.description).join(", ")}. Do not close.`,
        children,
      })
    }
    return badges
  }

  private static titleSplitOf(info: Pick<SessionInfo, "title" | "titleParts">): { titleId: string | null; titleName: string }
  {
    const id = info.titleParts.number
    if (id !== null && id.length > 0 && info.title.startsWith(id))
      return { titleId: SessionTitle.displayNumberOf(info.titleParts), titleName: info.title.slice(id.length) }
    return { titleId: null, titleName: info.title }
  }

  private static waitingChildOf(info: Pick<SessionInfo, "sessionId" | "title" | "titleParts" | "tabTitle">, options: SessionsTreeBuildOptions): WaitingChild
  {
    const parsed = info.titleParts.sessionNumber === undefined && info.titleParts.reference === undefined
      ? SessionTitle.partsOf(info.title)
      : info.titleParts
    const sessionNumber = parsed.sessionNumber ?? null
    const reference = parsed.reference ?? null
    const label = sessionNumber ?? reference ?? parsed.number ?? info.title
    const detail = sessionNumber !== null && reference !== null
      ? reference
      : parsed.name.length > 0 && label !== info.title
        ? parsed.name
        : null
    return {
      sessionId: info.sessionId,
      label,
      description: detail === null ? label : `${label} (${detail})`,
      open: { target: SessionsTreeModel.targetOf(info.sessionId, options), tabTitle: info.tabTitle },
    }
  }

  private static entryOf(
    info: SessionInfo,
    marks: ReadonlySet<string>,
    options: SessionsTreeBuildOptions,
    commitOpen: ReadonlySet<string>,
    view: Pick<TreeViewState, "assignments" | "tabbed" | "ticketsSection">,
    uncommitted: Readonly<Record<string, SessionUncommittedEntry>>,
    waitingChildren: WaitingChildrenBadge | null,
  ): SessionEntry
  {
    const { assignments, tabbed } = view
    const target = SessionsTreeModel.targetOf(info.sessionId, options)
    const targetKey = TerminalTargetCodec.key(target)
    const sessionUncommitted = uncommitted[options.target.kind === "local" ? info.sessionId : targetKey] ?? null
    const badges: SessionBadges = {
      commitOpen: commitOpen.has(options.target.kind === "local" ? info.sessionId : targetKey),
      uncommitted: sessionUncommitted,
      agentId: info.agent?.agentId ?? null,
      ...(info.agent?.accountExhausted ? { accountExhausted: true } : {}),
      ...(info.agent?.accountId && info.agent.accountId !== "main"
        ? { accountLabel: info.agent.accountLabel ?? info.agent.accountId } : {}),
      worktree: info.worktree ? SessionsTreeModel.worktreeBadgeOf(info.worktree, info.svnAction, info.workflow, info.worktreeView, sessionUncommitted === null ? 0 : 1) : null,
      landing: SessionNodeState.landingOf(info.retiredWorktree),
      mainUpdate: SessionNodeState.mainUpdateOf(info.svnAction),
      attention: marks.has(targetKey),
      completed: info.completed === true,
      automationState: AutomationStates.readOf(info.automationState) ?? null,
      // A finished worktree session keeps `retiredWorktree` once Finish removed its worktree.
      // A plan or task session runs the implement stage of its file and shows its WT or WC the same way.
      ticket: info.ticket !== undefined ? { stage: info.ticket.stage, isolation: info.worktree || info.retiredWorktree ? "wt" : "wc" }
        : info.source !== undefined ? { stage: "implement", isolation: info.worktree || info.retiredWorktree ? "wt" : "wc" } : null,
      waitingChildren,
      tabbed: tabbed.has(targetKey),
    }
    const searchText = [
      info.title,
      SessionTitle.displayOf(info.title),
      info.agent?.agentId ?? "",
      SessionTreeHierarchy.projectTextOf(info.project),
    ].join(" ").toLowerCase()
    const groupKeys = SessionsGroupsState.keysOf(target, info.project, options.namespace)
    const derived = SessionGroups.derivedOf(info, view.ticketsSection === true)
    return { info, badges, searchText, targetKey, group: SessionsGroupsState.groupOf(groupKeys, assignments, derived) }
  }

  static groupKeyOf(node: TreeNode): string
  {
    if (node.kind === "session") return SessionsGroupsState.sessionKeyOf(node.target)
    else if (node.kind === "category" || node.kind === "project") return node.id
    else throw new Error(`Unknown tree node: ${JSON.stringify(node satisfies never)}`)
  }

  /**
   * Local non-script sessions in the same project that `childId` may be moved under without forming
   * a cycle, ordered live first then by title.
   */
  static parentCandidatesOf(sessions: readonly SessionInfo[], childId: string): readonly SessionInfo[]
  {
    const byId = new Map(sessions.map((session) => [session.sessionId, session]))
    const child = byId.get(childId)
    if (child === undefined || child.script !== undefined) return []
    return sessions
      .filter((candidate) => candidate.sessionId !== childId
        && candidate.script === undefined
        && SessionTreeHierarchy.sameProject(child.project, candidate.project)
        && !SessionsTreeModel.isDescendantOf(candidate, childId, byId))
      .sort((a, b) => Number(SessionNodeState.isLive(b.life)) - Number(SessionNodeState.isLive(a.life))
        || a.title.localeCompare(b.title)
        || a.sessionId.localeCompare(b.sessionId))
  }

  /** Whether dragging `childId` onto `parentId` is a valid parent change in the same project. */
  static canReparent(sessions: readonly SessionInfo[], childId: string, parentId: string): boolean
  {
    if (childId === parentId) return false
    const byId = new Map(sessions.map((session) => [session.sessionId, session]))
    const child = byId.get(childId)
    const parent = byId.get(parentId)
    if (child === undefined || parent === undefined) return false
    if (child.script !== undefined || parent.script !== undefined) return false
    if (child.parent?.sessionId === parentId) return false
    if (!SessionTreeHierarchy.sameProject(child.project, parent.project)) return false
    return !SessionsTreeModel.isDescendantOf(parent, childId, byId)
  }

  private static isDescendantOf(
    candidate: SessionInfo,
    ancestorId: string,
    byId: ReadonlyMap<string, SessionInfo>,
  ): boolean
  {
    const visited = new Set<string>()
    for (let cursor: SessionInfo | undefined = candidate; cursor !== undefined && !visited.has(cursor.sessionId);)
    {
      if (cursor.sessionId === ancestorId) return true
      visited.add(cursor.sessionId)
      cursor = cursor.parent === undefined ? undefined : byId.get(cursor.parent.sessionId)
    }
    return false
  }

  private static namespaced(id: string, options: SessionsTreeBuildOptions): string
  {
    return options.namespace.length === 0 ? id : `${options.namespace}/${id}`
  }

  /**
   * `section` answers the group and `family` the state group; every other filter reads the entry
   * itself.
   */
  private static matches(
    section: SessionEntry,
    family: TreeStateGroup,
    entry: SessionEntry,
    view: TreeViewState,
  ): boolean
  {
    if (view.group !== undefined && section.group !== view.group) return false
    if (view.stateGroup !== undefined && family !== view.stateGroup) return false
    const text = view.filterText.trim().toLowerCase()
    if (text.length > 0 && !entry.searchText.includes(text))
      return false
    const { colors, agents, states } = view.filters
    if (colors.length > 0 && !colors.includes(entry.info.color ?? null)) return false
    const automation = SessionsFilterState.automationOf(view.filters)
    if (automation.length > 0 && !automation.includes(entry.badges.automationState ?? "none")) return false
    if (agents.length > 0 && !agents.includes(entry.badges.agentId)) return false
    if (states.length === 0) return true
    // A session keeps its row for as long as it has a tab open somewhere. Finalizing a session does
    // not close its tab, deliberately: the tab is where the person reads what happened. The state
    // filter dropped the row anyway, so a tab could sit on screen with nothing in the list that owns
    // it, and no way to act on the session from there. Only the state filter is overruled: narrowing
    // by text, color or agent is the person asking to see less, and is left alone.
    if (view.tabbed.has(entry.targetKey)) return true
    return states.some((state) => SessionsTreeModel.inState(entry, state, view))
  }

  private static stateGroupOf(entry: SessionEntry): TreeStateGroup
  {
    const info = entry.info
    const glyph = SessionNodeState.glyphOf(info.life, info.kind, info.activity, info.activityDetail, info.compacting, info.shellsRunning, info.script?.scriptId, entry.badges.waitingChildren !== null)
    switch (glyph)
    {
      case "waiting": return "attention"
      case "starting":
      case "working":
      case "compacting":
      case "background":
      case "shell": return "running"
      case "ended":
      case "lost": return entry.badges.completed ? "read" : "attention"
      case "idle":
      case "idle-shells":
      case "awaitingSessions":
      case "service": return entry.badges.attention ? "unread" : "read"
      case "unknown": return "attention"
      default: throw new Error(`Unknown session glyph: ${JSON.stringify(glyph satisfies never)}`)
    }
  }

  private static inState(entry: SessionEntry, state: SessionFilterStatus, view: TreeViewState): boolean
  {
    const info = entry.info
    const glyph = SessionNodeState.glyphOf(info.life, info.kind, info.activity, info.activityDetail, info.compacting, info.shellsRunning, info.script?.scriptId, entry.badges.waitingChildren !== null)
    switch (state)
    {
      case "active": return !entry.badges.completed
        || (entry.info.actions?.sections.some((section) => section.open && section.card?.state === "nothing-to-publish") ?? false)
      // Viewing a marked row takes its mark; retain it so a double-click cannot open the next row.
      case "attention": return entry.badges.attention || view.inFront.has(entry.targetKey)
      case "running": return glyph === "working" || glyph === "background"
        || glyph === "compacting" || glyph === "shell"
      case "question": return glyph === "waiting"
      case "idle": return glyph === "idle" || glyph === "idle-shells" || glyph === "awaitingSessions" || glyph === "service"
      case "starting": return glyph === "starting"
      case "background": return glyph === "background"
      case "ended": return glyph === "ended"
      case "lost": return glyph === "lost"
      case "completed": return entry.badges.completed
      case "unknown": return glyph === "unknown"
      // `endedAt` is the only closing time a record keeps, and a session that is still running has
      // none: absence is what says "this one has not closed", not a zero to compare against.
      case "closedRecently": return info.endedAt !== undefined
        && view.now - info.endedAt <= SessionsFilterState.closedWithinMsConst
      default: throw new Error(`Unknown session filter state: ${JSON.stringify(state)}`)
    }
  }

  /**
   * The family's state group, by the id of the session at its top: the most urgent of that session
   * and its live nested session children. A question asked by a worktree child is the family's
   * question, while a child that ended is history and leaves the family where its parent is. Read
   * over every session, before any filter, so a filter cannot move a family between groups.
   */
  private static familyGroupsOf(
    entries: readonly SessionEntry[],
    links: ReadonlyMap<string, ParentLink>,
  ): ReadonlyMap<string, TreeStateGroup>
  {
    const families = new Map(entries.map((entry) => [entry.info.sessionId, SessionsTreeModel.stateGroupOf(entry)]))
    for (const entry of entries)
    {
      const link = links.get(entry.info.sessionId)
      if (link === undefined || link.via !== "session" || !SessionNodeState.isLive(entry.info.life)) continue
      // The family is filed by its top row, so a live member at any depth counts there.
      const top = SessionTreeHierarchy.sectionOf(entry, links)
      const family = families.get(top.info.sessionId) ?? SessionsTreeModel.stateGroupOf(top)
      families.set(top.info.sessionId, SessionsTreeModel.moreUrgent(family, SessionsTreeModel.stateGroupOf(entry)))
    }
    return families
  }

  /** The order of `groupsConst` is the order of urgency. */
  private static moreUrgent(left: TreeStateGroup, right: TreeStateGroup): TreeStateGroup
  {
    const rank = (group: TreeStateGroup): number =>
      SessionsTreeModel.groupsConst.findIndex((entry) => entry.key === group)
    return rank(right) < rank(left) ? right : left
  }

  /** A run its parent's Session actions item draws: it is neither a child row nor a root. Inner runs stay plain rows. */
  private static heldByActions(entry: SessionEntry, links: ReadonlyMap<string, ParentLink>, options: SessionsTreeBuildOptions): boolean
  {
    if (entry.info.script?.phase === "inner") return false
    const link = links.get(entry.info.sessionId)
    return link?.via === "script"
      && SessionNodeState.heldByActionsOf(link.parent.info.actions, options.operationScope).runs.has(entry.info.sessionId)
  }

  private static rootNodes(
    roots: readonly SessionEntry[],
    snapshot: SessionsSnapshot,
    context: NodeContext,
  ): readonly TreeNode[]
  {
    return SessionTreeHierarchy.categories(roots, snapshot.categories).map(category => ({
      kind: "category", group: "none", id: category.id, label: category.label, categoryId: category.categoryId,
      children: [
        ...category.projects.map((project): TreeNode => ({
          kind: "project", group: "none", id: project.id, label: project.label,
          path: project.path, launch: project.launch,
          folderSessionId: SessionTreeHierarchy.sorted(project.entries)[0].info.sessionId,
          children: SessionsTreeModel.sessionNodes(project.entries, context),
        })),
        ...SessionsTreeModel.sessionNodes(category.sessions, context),
      ],
    }))
  }

  /** Sorted by what the user reads, so a row does not move when a random session id sorts elsewhere. */
  private static sessionNodes(
    entries: readonly SessionEntry[],
    context: NodeContext,
  ): readonly TreeNode[]
  {
    return SessionTreeHierarchy.sorted(entries).map((entry) => SessionsTreeModel.sessionNode(
      entry,
      // Ends because `linksOf` links no cycle and never puts a run under a run.
      SessionsTreeModel.sessionNodes(context.children.get(entry.info.sessionId) ?? [], context),
      context,
    ))
  }

  private static sessionNode(
    entry: SessionEntry,
    children: readonly TreeNode[],
    context: NodeContext,
  ): TreeNode
  {
    const { options } = context
    const info = entry.info
    const badge = info.actions === undefined ? SessionNodeState.scriptsBadgeOf(info.scripts) : null
    const waitingOn = info.actions === undefined ? info.scripts?.waitingOn : undefined
    const waitingTask = SessionsTreeModel.agentTasksOf(info.sessionId, context).find((task) => task.state === "waiting-person") ?? null
    const summaryChip = "chip" in info ? (info as { chip?: WorktreeCardChip }).chip : undefined
    const actionsMark = waitingTask !== null
      ? {
        text: "waiting",
        title: `${waitingTask.title}: ${waitingTask.pending[0]?.kind === "permission"
          ? `permission requested (${waitingTask.pending[0].summary})`
          : waitingTask.pending[0]?.kind === "question"
            ? waitingTask.pending[0].text
            : "waiting for you"}`,
        waiting: true,
        taskId: waitingTask.taskId,
        taskTitle: waitingTask.title,
      }
      : SessionNodeState.actionsMarkOf(info.actions)
        ?? (summaryChip === undefined ? null : {
          text: SessionNodeState.chipTextOf(summaryChip),
          title: SessionNodeState.chipTextOf(summaryChip),
          waiting: summaryChip.who === "you",
          who: summaryChip.who,
          primary: summaryChip.primary,
        })
    const hasYouCard = actionsMark !== null && "who" in actionsMark && actionsMark.who === "you"
    const primaryAction = options.operationScope === "local" && (context.openWorkflows.has(info.sessionId) || hasYouCard)
      ? SessionNodeState.primaryWorkflowActionOf(info.actions)
      : null
    const workflowPrimary: SessionWorkflowPrimaryAction | null = primaryAction === null ? null : {
      workflowId: primaryAction.workflowId,
      actionId: primaryAction.action.id,
      label: primaryAction.action.label,
      title: primaryAction.action.confirm ?? primaryAction.action.note ?? actionsMark?.title ?? null,
    }
    const held = SessionNodeState.heldByActionsOf(info.actions, options.operationScope)
    const target = SessionsTreeModel.targetOf(info.sessionId, options)
    const actions = SessionsTreeModel.scopedActions(FinalizeAsks.rowActionsOf(info, options.operationScope), options)
    const innerRun = info.script?.phase === "inner"
    const scriptRuns = (info.scripts?.runs ?? []).map((run) => ({
      ...run,
      open: run.row ? SessionsTreeModel.runOpenOf(run.runId, context) : null,
    }))
    const { processes, drawnRuns } = SessionsTreeModel.processesOf(info, scriptRuns, children, context)
    return {
      kind: "session",
      group: entry.group,
      id: `session:${info.sessionId}`,
      target,
      operationScope: options.operationScope,
      interactive: options.interactive,
      sessionId: info.sessionId,
      title: SessionTitle.displayOf(info.title),
      ...SessionsTreeModel.titleSplitOf(info),
      tabTitle: info.tabTitle,
      note: info.note ?? null,
      worktreeLine: SessionsTreeModel.worktreeLineOf(info),
      timedSession: info.timedSession ?? null,
      color: info.color ?? null,
      glyph: SessionNodeState.glyphOf(info.life, info.kind, info.activity, info.activityDetail, info.compacting, info.shellsRunning, info.script?.scriptId, entry.badges.waitingChildren !== null),
      badges: entry.badges,
      scriptsBadge: badge === null ? null : {
        ...badge,
        open: badge.runId !== undefined && SessionNodeState.scriptsBadgeClickOf(badge.state) === "terminal"
          ? SessionsTreeModel.runOpenOf(badge.runId, context)
          : null,
        logRunId: badge.runId !== undefined && SessionNodeState.scriptsBadgeClickOf(badge.state) === "log"
          ? SessionsTreeModel.savedLogOf(badge.runId, info)
          : null,
      },
      waitingOn: waitingOn === undefined ? null : SessionsTreeModel.runOpenOf(waitingOn, context),
      scriptHistoryRows: SessionsTreeModel.scriptHistoryOf(info.sessionId, scriptRuns.filter((run) =>
      {
        if (run.phase === "inner") return false
        else if (run.phase === "before" || run.phase === "after") return !held.runs.has(run.runId)
        else throw new Error(`Unknown script phase: ${JSON.stringify(run.phase satisfies never)}`)
      }), context),
      workflow: info.actions?.sections.length !== undefined ? info.actions.sections.length > 0 : info.workflow !== undefined,
      ...actionsMark === null ? {} : { actionsMark },
      workflowPrimary,
      splitPrimary: options.interactive ? context.splitPrimaryActions.get(entry.targetKey) ?? null : null,
      opensWorkflow: SessionNodeState.opensWorkflow(info, options.operationScope),
      filedWithParent: context.links.has(info.sessionId),
      launch: SessionNodeState.launchBadgeOf(info.launchWait),
      launchTitle: SessionNodeState.launchTitleOf(info.launchWait),
      innerRun,
      actions,
      finalizeLabel: actions.includes("finalize")
        ? SessionNodeState.finalizeLabelOf(info.life, info.worktree?.liveFinish === true, innerRun)
        : null,
      live: SessionNodeState.isLive(info.life),
      merge: SessionNodeState.mergeBadgeOf(info.merge),
      mergeTitle: SessionNodeState.mergeTitleOf(info.merge),
      endedAt: info.endedAt ?? null,
      outcome: info.outcome ?? null,
      exitCode: info.exitCode ?? null,
      endedReason: info.endedReason ?? null,
      processes,
      step: held.step ? null : info.step ?? null,
      // Run nodes stay in `children` so decorate, withIdentity, drawnSessionIdsOf and sessionNodeOf walk them; a run past the limit leaves.
      children: children.filter((child) =>
      {
        const runInfo = SessionsTreeModel.innerRunOf(child, context)
        return runInfo === null || drawnRuns.has(runInfo.sessionId)
      }),
    }
  }

  private static innerRunOf(child: TreeNode, context: NodeContext): SessionInfo | null
  {
    if (child.kind !== "session" || !child.innerRun) return null
    return context.byId.get(child.sessionId)?.info ?? null
  }

  private static listedRowsOf(info: SessionInfo, context: NodeContext): readonly SessionTaskRow[]
  {
    const listing = context.tasks.get(info.sessionId)
    if (listing === undefined || listing.kind === "none") return []
    else if (listing.kind === "tasks") return listing.rows
    else throw new Error(`Unknown session task listing: ${JSON.stringify(listing satisfies never)}`)
  }

  private static listedScriptRunsOf(
    info: SessionInfo,
    children: readonly TreeNode[],
    context: NodeContext,
  ): readonly SessionScriptRunInfo[]
  {
    const runs = [...(info.scripts?.runs ?? [])]
    const seen = new Set(runs.map((run) => run.runId))
    for (const child of children)
    {
      const runInfo = SessionsTreeModel.innerRunOf(child, context)
      if (runInfo === null || seen.has(runInfo.sessionId)) continue
      const scriptId = runInfo.script?.scriptId
      if (scriptId !== "service" && scriptId !== "requested") continue
      runs.push({
        runId: runInfo.sessionId,
        phase: "inner",
        scriptId,
        name: runInfo.title,
        title: runInfo.title,
        commands: [],
        state: SessionNodeState.isLive(runInfo.life) ? "running"
          : runInfo.outcome === "failed" ? "failed"
            : runInfo.outcome === "interrupted" ? "lost" : "succeeded",
        startedAt: 0,
        endedAt: runInfo.endedAt,
        row: true,
        summary: runInfo.title,
        log: "none",
      })
    }
    return runs
  }

  private static processesOf(
    info: SessionInfo,
    scriptRuns: readonly ScriptRunNode[],
    children: readonly TreeNode[],
    context: NodeContext,
  ): { processes: SessionProcessesNode | null; drawnRuns: ReadonlySet<string> }
  {
    const listedRows = SessionsTreeModel.listedRowsOf(info, context)
    const agentTasks = SessionsTreeModel.agentTasksOf(info.sessionId, context)
    const agentTasksById = new Map(agentTasks.map((task) => [task.taskId, task]))
    const listed = SessionProcesses.listOf(SessionsTreeModel.listedScriptRunsOf(info, children, context), listedRows, agentTasks)
    const visible = context.showHelperProcesses
      ? listed
      : listed.filter((process) => SessionProcesses.isPrimaryInTree(process))
    // A run whose record exists stays until it goes; interrupted/failed/result-invalid agent tasks stay until closed; others expire after 5 s.
    const kept = visible.filter((process) =>
    {
      if (process.row) return true
      const key = SessionsTreeModel.taskKey(info.sessionId, process.task, context)
      if (process.task.kind === "agent-task")
      {
        const task = agentTasksById.get(process.task.taskId)
        if (task !== undefined && SessionsTreeModel.staysUntilClosed(task.state))
          return context.closedAgentTasks.get(key) !== (task.endedAt ?? 0)
      }
      return SessionsTreeModel.keepsTask(key, process.running, process.endedAt, context)
    })
    const { shown, more } = SessionProcesses.shownOf(kept)
    const drawnRuns = new Set(shown.flatMap((process) =>
      process.row && process.task.kind === "script" ? [process.task.runId] : []))
    if (shown.length === 0) return { processes: null, drawnRuns }
    const scriptById = new Map(scriptRuns.map((run) => [run.runId, run]))
    const shellById = new Map<string, Extract<SessionTaskRow, { kind: "shell" }>>()
    const subagentById = new Map<string, Extract<SessionTaskRow, { kind: "subagent" }>>()
    for (const row of listedRows)
      if (row.kind === "shell") shellById.set(row.shellId, row)
      else if (row.kind === "subagent") subagentById.set(row.subagentId, row)
      else throw new Error(`Unknown session task row: ${JSON.stringify(row satisfies never)}`)
    const ordered = SessionsTreeModel.underTheirParents(shown, subagentById)
    const nested = context.nesting.subagents
    return {
      drawnRuns,
      processes: {
        placement: nested ? "nested" : "beside",
        numberPrefix: nested ? null : SessionTitle.displayNumberOf(info.titleParts),
        rows: ordered.map((process) => SessionsTreeModel.processRowOf(process, info.sessionId, scriptById, shellById, subagentById, agentTasksById)),
        more: more === 0 ? null : { count: more, opens: context.options.operationScope === "local" },
      },
    }
  }

  private static processRowOf(
    process: SessionProcess,
    sessionId: string,
    scripts: ReadonlyMap<string, ScriptRunNode>,
    shells: ReadonlyMap<string, Extract<SessionTaskRow, { kind: "shell" }>>,
    subagents: ReadonlyMap<string, Extract<SessionTaskRow, { kind: "subagent" }>>,
    agentTasks: ReadonlyMap<string, AgentTaskInfo>,
  ): ProcessRowNode
  {
    const task = process.task
    switch (task.kind)
    {
      case "script": {
        if (process.row) return { kind: "run", sessionId: task.runId }
        const run = scripts.get(task.runId)
        if (run === undefined) throw new Error(`Missing script run ${task.runId} for session ${sessionId}`)
        return { kind: "history", run }
      }
      case "shell": {
        const row = shells.get(task.shellId)
        if (row === undefined) throw new Error(`Missing shell ${task.shellId} for session ${sessionId}`)
        return { kind: "task", row: SessionsTreeModel.taskRowOf(sessionId, row) }
      }
      case "subagent": {
        const row = subagents.get(task.subagentId)
        if (row === undefined) throw new Error(`Missing subagent ${task.subagentId} for session ${sessionId}`)
        return { kind: "task", row: SessionsTreeModel.taskRowOf(sessionId, row) }
      }
      case "agent-task": {
        const info = agentTasks.get(task.taskId)
        if (info === undefined) throw new Error(`Missing agent task ${task.taskId} for session ${sessionId}`)
        return {
          kind: "agent-task",
          row: {
            id: `task:${sessionId}:agent-task:${task.taskId}`,
            sessionId,
            task,
            agentId: info.agentId,
            title: info.title,
            state: info.state,
            ...(SessionsTreeModel.staysUntilClosed(info.state) ? { closeStamp: info.endedAt ?? 0 } : {}),
          },
        }
      }
      default:
        throw new Error(`Unknown process task: ${JSON.stringify(task satisfies never)}`)
    }
  }

  /** Ended agent task states that stay in the sessions tree until the person closes them (R1). */
  static staysUntilClosed(state: AgentTaskState): boolean
  {
    switch (state)
    {
      case "interrupted":
      case "failed":
      case "result-invalid":
        return true
      case "starting":
      case "running":
      case "waiting-person":
      case "cancelling":
      case "handing-off":
      case "completed":
      case "cancelled":
      case "handed-off":
        return false
      default:
        throw new Error(`Unknown agent task state: ${JSON.stringify(state satisfies never)}`)
    }
  }

  static taskKeyOf(target: TerminalTarget, task: Parameters<typeof TabControlTask.keyOf>[1]): string
  {
    const key = TabControlTask.keyOf(target.sessionId, task)
    if (target.kind === "local") return key
    else if (target.kind === "remote") return SessionWorkspaceKeys.of(target, key)
    else throw new Error(`Unknown task target: ${JSON.stringify(target satisfies never)}`)
  }

  private static taskKey(sessionId: string, task: Parameters<typeof TabControlTask.keyOf>[1], context: NodeContext): string
  {
    return SessionsTreeModel.taskKeyOf({ ...context.options.target, sessionId }, task)
  }

  /** A task whose id a session record holds was handed to that terminal: the session's own row stands for it. */
  private static agentTasksOf(sessionId: string, context: NodeContext): readonly AgentTaskInfo[]
  {
    return (context.agentTasks.get(sessionId) ?? []).filter((task) => !context.byId.has(task.taskId))
  }

  private static keepsTask(key: string, running: boolean, endedAt: number | null, context: NodeContext): boolean
  {
    if (running || context.openTaskKeys.has(key)) return true
    if (endedAt === null) return false
    const expiresAt = endedAt + SessionsTreeModel.taskRetentionMsConst
    if (expiresAt <= context.now) return false
    context.nextTaskExpiryAt = Math.min(context.nextTaskExpiryAt ?? expiresAt, expiresAt)
    return true
  }

  /**
   * An svn step of a Finish, Discard or UPDATE never gets a row: one action runs an svn command per
   * external for a few seconds each, and every row that came and went moved the tree under the mouse.
   */
  private static scriptHistoryOf(sessionId: string, runs: readonly ScriptRunNode[], context: NodeContext): readonly ScriptRunNode[]
  {
    return runs.filter((run) => !run.row && run.scriptId !== "svn" && SessionsTreeModel.keepsTask(
      SessionsTreeModel.taskKey(sessionId, { kind: "script", runId: run.runId }, context),
      run.state === "running", run.endedAt ?? null, context))
  }

  /**
   * The shown processes' order, except that a depth-2 sub-agent moves under its depth-1 row when
   * both are shown. A shell or script run is never placed under anything.
   */
  private static underTheirParents(
    shown: readonly SessionProcess[],
    subagents: ReadonlyMap<string, Extract<SessionTaskRow, { kind: "subagent" }>>,
  ): readonly SessionProcess[]
  {
    const listed = new Set(shown.flatMap((process) =>
      process.task.kind === "subagent" ? [process.task.subagentId] : []))
    const parentOf = (process: SessionProcess): string | null =>
    {
      if (process.task.kind !== "subagent") return null
      const row = subagents.get(process.task.subagentId)
      if (row === undefined || row.depth !== 2 || row.parentSubagentId === null
        || row.parentSubagentId === row.subagentId || !listed.has(row.parentSubagentId))
        return null
      return row.parentSubagentId
    }
    const out: SessionProcess[] = []
    for (const process of shown)
    {
      if (parentOf(process) !== null) continue
      out.push(process)
      if (process.task.kind === "subagent")
      {
        const parentId = process.task.subagentId
        out.push(...shown.filter((child) => parentOf(child) === parentId))
      }
    }
    return out
  }

  private static taskRowOf(sessionId: string, row: SessionTaskRow): TaskRowNode
  {
    switch (row.kind)
    {
      case "subagent":
        return {
          id: `task:${sessionId}:subagent:${row.subagentId}`,
          sessionId,
          task: { kind: "subagent", subagentId: row.subagentId },
          label: row.agentType,
          description: row.description,
          detail: row.step,
          state: row.state,
          depth: row.depth,
        }
      case "shell":
        return {
          id: `task:${sessionId}:shell:${row.shellId}`,
          sessionId,
          task: { kind: "shell", shellId: row.shellId },
          label: `$ ${row.command}`,
          description: row.description ?? "",
          detail: null,
          state: row.state,
          depth: 1,
          runs: row.runs ?? "command",
        }
      default:
        throw new Error(`Unknown session task row: ${JSON.stringify(row satisfies never)}`)
    }
  }

  /** The run's own tab title, so its tab says which project it belongs to like every other tab. */
  private static runOpenOf(runId: string, context: NodeContext): ScriptRunOpen | null
  {
    const run = context.byId.get(runId)
    if (run === undefined) return null
    return { target: SessionsTreeModel.targetOf(runId, context.options), tabTitle: run.info.tabTitle }
  }

  /** The run id when its log is saved and this computer holds it; the main process proves it again. */
  private static savedLogOf(runId: string, info: SessionInfo): string | null
  {
    return info.scripts?.runs.some((run) => run.runId === runId && run.log === "saved") ? runId : null
  }

  private static decorate(
    nodes: readonly TreeNode[],
    options: SessionsTreeBuildOptions,
    assignments: TreeViewState["assignments"],
    inherited: SessionGroup = "none",
  ): readonly TreeNode[]
  {
    return nodes.map((node): TreeNode =>
    {
      const id = SessionsTreeModel.namespaced(node.id, options)
      const group = node.kind === "session" ? node.group
        : assignments?.get(id) ?? inherited
      const children = SessionsTreeModel.decorate(node.children, options, assignments, group)
      if (node.kind === "category")
        return {
          ...node,
          id,
          categoryId: options.allowLocalPaths ? node.categoryId : null,
          group,
          children,
        }
      else if (node.kind === "project")
        return {
          ...node,
          id,
          launch: options.allowLocalPaths ? node.launch : null,
          group,
          folderSessionId: options.allowLocalPaths ? node.folderSessionId : null,
          children,
        }
      else if (node.kind === "session")
      {
        return {
          ...node,
          id,
          children,
        }
      }
      else
        throw new Error(`Unknown tree node: ${JSON.stringify(node satisfies never)}`)
    })
  }

  private static targetOf(sessionId: string, options: SessionsTreeBuildOptions): TerminalTarget
  {
    if (options.target.kind === "local") return { kind: "local", sessionId }
    else if (options.target.kind === "remote")
      return { kind: "remote", remoteEndpointId: options.target.remoteEndpointId, sessionId }
    else
      throw new Error(`Unknown sessions tree target: ${JSON.stringify(options.target)}`)
  }

  /**
   * Remote control exposes only rerun and finalize; the catalog still decides remote finalize.
   * `close` survives the narrowing because it is not a remote operation at all: the tab it closes is
   * this computer's, and a remote row that has one can be put away exactly like a local one.
   */
  private static scopedActions(
    actions: readonly SessionAction[],
    options: SessionsTreeBuildOptions,
  ): readonly SessionAction[]
  {
    if (!options.interactive) return []
    if (options.operationScope === "local") return actions
    else if (options.operationScope === "remote")
      return actions.filter((action) => action === "reopen" || action === "finalize"
        || action === "close")
    else
      throw new Error(`Unknown operation scope: ${JSON.stringify(options.operationScope)}`)
  }

  private static localOptions(): SessionsTreeBuildOptions
  {
    return {
      namespace: "",
      target: { kind: "local" },
      operationScope: "local",
      interactive: true,
      allowLocalPaths: true,
    }
  }

  /**
   * A tick that only moved one session must not hand every row a new object: React would re-render
   * the whole tree, and in a tree of live sessions that is every second.
   */
  private static withIdentity(previous: TreeResult | null, next: TreeResult): TreeResult
  {
    const byId = new Map<string, TreeNode>()
    const index = (nodes: readonly TreeNode[]): void =>
    {
      for (const node of nodes)
      {
        byId.set(node.id, node)
        index(node.children)
      }
    }
    if (previous)
      index(previous.nodes)
    const before = previous?.fingerprints ?? new Map<string, string>()
    const prints = new Map<string, string>()

    const reuse = (nodes: readonly TreeNode[]): readonly TreeNode[] => nodes.map((node): TreeNode =>
    {
      const children = reuse(node.children)
      // A node prints its OWN fields only. Its subtree is already decided by the children the line
      // above returned, so comparing their identity is both cheaper and exact - serializing the
      // subtree again would re-walk every session under every category, per tick.
      const print = SessionsTreeModel.ownPrintOf(node)
      prints.set(node.id, print)
      const old = byId.get(node.id)
      const same = old !== undefined && old.kind === node.kind && before.get(node.id) === print
        && SessionsTreeModel.sameNodes(old.children, children)
      if (node.kind !== "session")
        return same ? old : { ...node, children }
      // Printed on their own, so a moved step leaves the session's own print alone, and an unmoved
      // listing keeps the object its rows were drawn from.
      const processesKey = SessionsTreeModel.processesPrintKeyOf(node.id)
      const processesPrint = JSON.stringify(node.processes)
      prints.set(processesKey, processesPrint)
      const processes = old?.kind === "session" && before.get(processesKey) === processesPrint ? old.processes : node.processes
      if (same && old.kind === "session" && old.processes === processes)
        return old
      return { ...node, processes, children }
    })

    return { ...next, nodes: reuse(next.nodes), fingerprints: prints }
  }

  /**
   * The sessions these trees put on screen: every session node that no collapsed category or
   * project folds away. A session's own children are always drawn, so they count with it.
   */
  static drawnSessionIdsOf(results: readonly TreeResult[], collapsed: ReadonlySet<string>): ReadonlySet<string>
  {
    const drawn = new Set<string>()
    const walk = (nodes: readonly TreeNode[]): void =>
    {
      for (const node of nodes)
        if (node.kind === "session")
        {
          drawn.add(node.sessionId)
          walk(node.children)
        }
        else if (node.kind === "category" || node.kind === "project")
        {
          if (!collapsed.has(node.id)) walk(node.children)
        }
        else
          throw new Error(`Unknown tree node: ${JSON.stringify(node satisfies never)}`)
    }
    for (const result of results)
      walk(result.nodes)
    return drawn
  }

  /** Where `fingerprints` keeps the print of a session node's process rows. */
  static processesPrintKeyOf(nodeId: string): string
  {
    return `${nodeId}#processes`
  }

  private static ownPrintOf(node: TreeNode): string
  {
    if (node.kind === "session")
    {
      const { children: _subtree, processes: _processes, ...own } = node
      return JSON.stringify(own)
    }
    const { children: _subtree, ...own } = node
    return JSON.stringify(own)
  }

  private static sameNodes(left: readonly TreeNode[], right: readonly TreeNode[]): boolean
  {
    if (left.length !== right.length)
      return false
    return left.every((node, index) => node === right[index])
  }
}

/**
 * Ended agent tasks (`interrupted`, `failed`, `result-invalid`) the person closed in the sessions
 * tree, keyed by task key -> `endedAt` stamp so a later Continue and second end reappears.
 */
export class ClosedAgentTasks
{
  static readonly storageKeyConst = "jamat:closed-agent-tasks"
  static readonly maxEntriesConst = 500

  static read(storage: Pick<Storage, "getItem"> | null = ClosedAgentTasks.defaultStorage()): ReadonlyMap<string, number>
  {
    if (storage === null) return new Map()
    try
    {
      const raw = storage.getItem(ClosedAgentTasks.storageKeyConst)
      if (raw === null) return new Map()
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return new Map()
      const result = new Map<string, number>()
      for (const [key, value] of Object.entries(parsed))
        if (typeof value === "number" && Number.isFinite(value)) result.set(key, value)
      return result
    }
    catch
    {
      return new Map()
    }
  }

  static close(
    current: ReadonlyMap<string, number>,
    key: string,
    stamp: number,
    storage: Pick<Storage, "setItem"> | null = ClosedAgentTasks.defaultStorage(),
  ): ReadonlyMap<string, number>
  {
    if (current.get(key) === stamp) return current
    const next = new Map(current)
    next.set(key, stamp)
    const trimmed = ClosedAgentTasks.trim(next)
    if (storage !== null)
      try { storage.setItem(ClosedAgentTasks.storageKeyConst, JSON.stringify(Object.fromEntries(trimmed))) }
      catch { /* storage unavailable or full; in-memory close still holds */ }
    return trimmed
  }

  private static trim(entries: Map<string, number>): ReadonlyMap<string, number>
  {
    if (entries.size <= ClosedAgentTasks.maxEntriesConst) return entries
    const kept = [...entries.entries()].sort((left, right) => right[1] - left[1]).slice(0, ClosedAgentTasks.maxEntriesConst)
    return new Map(kept)
  }

  private static defaultStorage(): Storage | null
  {
    try { return typeof localStorage === "undefined" ? null : localStorage }
    catch { return null }
  }
}
