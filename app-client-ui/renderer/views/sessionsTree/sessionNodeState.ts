import type {
  AutomationState,
  SessionActivity,
  SessionInfo,
  SessionOperation,
  SessionScriptId,
  SessionScriptRunState,
  SessionScriptsBadge,
  SessionSvnActionInfo,
  SessionWorkflowAction,
  SessionWorkflowKind,
  SessionWorktreeCleanupPhase,
  SessionWorktreeInfo,
  SessionWorktreeKind,
  SvnFinishPhase,
  SvnFinishResult,
  WorktreeCardChip,
  WorktreeCardWho,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"

/**
 * What a row is drawn as. One shape per state a person reads differently: `starting` is not
 * an early `idle`, and `lost` is not `ended` - a runtime nobody can find again and a runtime that
 * exited look the same in a list and mean opposite things to whoever decides what to do next.
 */
export type SessionGlyph =
  | "starting"
  | "working"
  | "compacting"
  | "background"
  | "waiting"
  | "idle"
  /** Idle, with a Jamat service of this session still running. */
  | "idle-shells"
  /** Idle while a linked session it started is still live: its turn is over and it waits for that one. */
  | "awaitingSessions"
  | "unknown"
  | "shell"
  | "service"
  | "ended"
  | "lost"

/**
 * `close` is the odd one and deliberately so: the other four are library operations the row asks
 * for, and this one closes the session's TAB, which is the client's alone. It is here rather than as
 * a button of its own because everything a row action already has - the label, the in-flight rule,
 * the menu - would otherwise be written a second time for one word.
 */
export type SessionAction =
  | "finalize"
  | "close"
  | "reopen"
  | "remove"
  /** Prune: remove, and erase what this computer keeps of the agent's conversation; a running one is stopped first. */
  | "erase"
  | "retrySetup"
  | "updateMain"

/** What a landed row says about its main copy: how far behind HEAD it is, and why it is still here. */
export interface SessionLandingBadge {
  text: string
  title: string
  behind?: number | null
}

/** An UPDATE of a main copy that runs, or waits for the person; the title says which stage or why. */
export interface SessionMainUpdateBadge {
  waiting: boolean
  title: string
}

/** What a merge is doing, as the one word the row shows for it. */
export type SessionMergeBadge = "merging" | "conflict" | "merge-failed"

/**
 * What a click on the scripts badge does, by the badge's state. A running or failed run has a
 * terminal to read; a succeeded one has its saved log; a skipped one has nothing behind it.
 */
export type SessionScriptsBadgeClick = "terminal" | "log" | "none"

/**
 * A launch the Host keeps refusing, as the one word a row says about it. Beside the glyph and never
 * folded into it, for the reason the scripts badge is: the session is still `starting` in the sense
 * that nothing has ended, and what is holding it up is a second sentence.
 */
export type SessionLaunchBadge = "waiting"

/**
 * What colour a state character is drawn in, as a MEANING rather than a colour. Deliberately the
 * same words a tab signal uses, so a tab can take one of these straight as its tone and the
 * two surfaces cannot drift; `sessionsTree.css` and `tabs.css` are the only places these become
 * something to look at.
 */
export type SessionPaint = "ok" | "attention" | "danger" | "accent" | "idle" | "muted"

/**
 * The one derivation of a session's visible state and available tree operations. Every surface that
 * draws a session asks here, so two of them cannot end up disagreeing about the same session - which
 * is exactly how V2's rail and its inspector drifted apart.
 */
export class SessionNodeState
{
  static glyphOf(
    life: SessionInfo["life"],
    kind: SessionInfo["kind"],
    activity: SessionActivity | null,
    activityDetail?: SessionInfo["activityDetail"],
    compacting?: SessionInfo["compacting"],
    shellsRunning?: SessionInfo["shellsRunning"],
    scriptId?: SessionScriptId,
    waitsOnSessions?: boolean,
  ): SessionGlyph
  {
    if (life === "starting") return "starting"
    else if (life === "ended") return "ended"
    else if (life === "lost") return "lost"
    else if (life === "live")
    {
      const glyph = SessionNodeState.liveGlyphOf(kind, activity, activityDetail, compacting, shellsRunning, scriptId)
      // A running service stays in the tooltip only: what the row says is that it waits for another session.
      return (glyph === "idle" || glyph === "idle-shells") && waitsOnSessions === true ? "awaitingSessions" : glyph
    }
    else
      throw new Error(`Unknown session life: ${JSON.stringify(life)}`)
  }

  /**
   * What the tree offers for a session, which is what it can actually be asked for right now.
   * Finish may be drawn on the row; the secondary operations are drawn in its context menu.
   *
   * A running row still reads the library's `admits`: Finish means stopping a live runtime. Once the
   * runtime has ended, the finalize catalog decides whether Finish has anything to ask. That keeps
   * the row label and the dialog on one decision, including failed installs whose only executable
   * ending is Discard inside the dialog.
   */
  static actionsOf(session: {
    life: SessionInfo["life"]
    admits: SessionInfo["admits"]
    completed?: SessionInfo["completed"]
  }, finalizeOffered: boolean): readonly SessionAction[]
  {
    const life = session.life
    if (life !== "live" && life !== "starting" && life !== "ended" && life !== "lost")
      throw new Error(`Unknown session life: ${JSON.stringify(life)}`)
    const running = life === "live" || life === "starting"
    // `remove` is in BOTH orders and gated by `admits` alone, which is what the library already
    // decides: a live session is never removable, and a `starting` one is exactly when its launch
    // named no runtime on the Host. Leaving it out of the running order is how a session whose
    // launch the Host kept refusing ended up with Finish as its only button - and Finish on that
    // shape is the one operation that cannot work, because there is nothing to stop.
    const order: readonly SessionAction[] = running
      ? ["finalize", "close", "remove", "erase"]
      : ["updateMain", "finalize", "close", "retrySetup", "reopen", "remove", "erase"]
    return order.filter((action) =>
    {
      // The person's verdict, not the runtime's: a session they have called finished is one they
      // are done reading, whatever its life says. `admits` has nothing to say about it, because
      // closing a tab asks the library for nothing.
      if (action === "close") return session.completed === true
      if (action === "finalize" && !running) return finalizeOffered
      return session.admits.includes(SessionNodeState.operationOf(action))
    })
  }

  /**
   * The tree's word for an action against the library's. They differ in exactly one place: the tree
   * says Rerun and the library says `restart`, because a rerun of an ended session and a restart of
   * a live one are the same operation asked at two moments.
   */
  private static operationOf(action: SessionAction): SessionOperation
  {
    if (action === "reopen") return "restart"
    else if (action === "finalize" || action === "remove" || action === "erase" || action === "retrySetup"
      || action === "updateMain")
      return action
    // Named rather than swallowed by the throw below: this one HAS no library operation, and a
    // caller that reaches here has filtered the tab action through the admits gate by mistake.
    else if (action === "close")
      throw new Error("Close acts on the tab, so it has no session operation")
    else
      throw new Error(`Unknown session action: ${JSON.stringify(action)}`)
  }

  static actionLabelOf(action: SessionAction): string
  {
    if (action === "finalize") return "Finish"
    else if (action === "close") return "Close"
    else if (action === "reopen") return "Rerun"
    else if (action === "remove") return "End session"
    else if (action === "erase") return "Purge session"
    else if (action === "retrySetup") return "Retry setup"
    else if (action === "updateMain") return "Update main copy"
    else
      throw new Error(`Unknown session action: ${JSON.stringify(action)}`)
  }

  /**
   * A landed row: the Finish committed, and the main copy does not hold it yet. Unknown is drawn
   * as unknown: offline, or not read yet, never as zero.
   */
  static landingOf(retired: SessionInfo["retiredWorktree"]): SessionLandingBadge | null
  {
    const landing = retired?.landing
    if (landing === undefined) return null
    const newest = landing.newest.map((revision) => revision.replace(/^.*:(r\d+)$/, "$1")).join(", ") || "the landed revisions"
    // The person's own state in the main copy keeps the landing unproven, not the distance to HEAD.
    if (landing.local !== undefined) return {
      text: `main copy: ${landing.local.path} ${landing.local.item}`,
      title: `The main copy ${landing.mainCopy} does not show ${newest} as landed. ${landing.local.summary}`,
    }
    if (landing.pin !== undefined) return {
      text: `main copy: ${landing.pin.mount} pinned r${landing.pin.pinned}`,
      title: `The main copy ${landing.mainCopy} pins ${landing.pin.mount} at r${landing.pin.pinned} (published r${landing.pin.published}). Choose Accept as landed to accept it.`,
    }
    if (landing.sparse !== undefined) return {
      text: `main copy: ${landing.sparse} sparse`,
      title: `The main copy ${landing.mainCopy} holds ${landing.sparse} sparse or switched. Choose Accept as landed to accept it.`,
    }
    if (landing.provenAt !== undefined) return {
      text: `published ${newest}`,
      title: `Published ${newest}; in the main copy ${landing.mainCopy}. Choose Close when done.`,
    }
    const roots = landing.behindRoots ?? []
    const where = roots.map((root) => `${root.root === "." ? "root" : root.root} ${root.behind}`).join(", ")
    const externals = roots.some((root) => root.root !== ".")
    const behind = landing.behind === null ? "behind (unknown)" : externals ? `behind: ${where}` : `${landing.behind} behind`
    return {
      text: `main copy ${behind}`,
      title: `The main copy ${landing.mainCopy} does not hold ${newest} yet; it is ${landing.behind === null
        ? "an unknown number of revisions" : `${landing.behind} revision${landing.behind === 1 ? "" : "s"}`} behind HEAD${externals ? ` (${where})` : ""}. `
        + "Update main copy brings them in; the row stays until you close it once the main copy holds them.",
      behind: landing.behind,
    }
  }

  /** An UPDATE of a main copy on this session, or null; a Finish or Discard draws on the worktree instead. */
  static mainUpdateOf(action: SessionSvnActionInfo | undefined): SessionMainUpdateBadge | null
  {
    if (action === undefined) return null
    const kind = action.kind
    if (kind === "finish" || kind === "discard") return null
    else if (kind === "update-main")
      return action.needs === null && action.stage !== "main-update"
        ? { waiting: false, title: SessionNodeState.actionTitleOf(action) }
        : { waiting: true, title: action.needs ?? SessionNodeState.actionTitleOf(action) }
    else
      throw new Error(`Unknown SVN action kind: ${JSON.stringify(kind satisfies never)}`)
  }

  /**
   * A running Finish stops; an ended Finish opens a dialog, which the ellipsis promises. A running
   * SVN worktree session opens the dialog too (`liveFinish`): its action stops it first. A running
   * inner run (service or requested run) labels its stop as `Stop`.
   */
  static finalizeLabelOf(life: SessionInfo["life"], liveFinish = false, innerRun = false): string
  {
    if (life === "live" || life === "starting") return innerRun ? "Stop" : liveFinish ? "Finish…" : "Finish"
    else if (life === "ended" || life === "lost") return "Finish…"
    else
      throw new Error(`Unknown session life: ${JSON.stringify(life)}`)
  }

  /**
   * A failure outranks the phase: a merge that stopped is what the row has to say, whatever it was
   * doing when it stopped. The three words sit beside the scripts badge, in its size.
   */
  static mergeBadgeOf(merge: SessionInfo["merge"]): SessionMergeBadge | null
  {
    if (merge === undefined) return null
    if (merge.failure !== undefined) return "merge-failed"
    if (merge.phase === "resolving") return "conflict"
    else if (merge.phase === "base-merging" || merge.phase === "main-merging"
      || merge.phase === "tearing-down")
      return "merging"
    else
      throw new Error(`Unknown merge phase: ${JSON.stringify(merge.phase)}`)
  }

  /**
   * What the merge word says when it is pointed at. A failure carries the reason the library
   * already put on the wire; the other two say what is happening to the worktree, which the one
   * word beside them cannot.
   */
  static mergeTitleOf(merge: SessionInfo["merge"]): string | null
  {
    const badge = SessionNodeState.mergeBadgeOf(merge)
    if (badge === null) return null
    if (badge === "merge-failed") return merge?.failure ?? "The merge failed"
    else if (badge === "conflict") return "Stopped on conflicts; a resolve session is settling them"
    else if (badge === "merging") return "Merging the worktree back to its base"
    else
      throw new Error(`Unknown session merge badge: ${JSON.stringify(badge)}`)
  }

  /** The word a surface names a worktree's kind with, in a title or a tooltip. */
  static worktreeKindLabelOf(kind: SessionWorktreeKind): string
  {
    if (kind === "git") return "Git"
    else if (kind === "svn") return "SVN"
    else
      throw new Error(`Unknown worktree kind: ${JSON.stringify(kind satisfies never)}`)
  }

  /** The phase of a running SVN finish, beside the merge badge; null while none runs. */
  static finishBadgeOf(finish: SessionWorktreeInfo["finish"]): SvnFinishPhase | null
  {
    if (finish === undefined) return null
    const phase = finish.phase
    if (phase === "updating" || phase === "reviewing" || phase === "main-updating"
      || phase === "removing")
      return phase
    else
      throw new Error(`Unknown finish phase: ${JSON.stringify(phase satisfies never)}`)
  }

  /** What the finish word says when it is pointed at; a review names the scope it waits for. */
  static finishTitleOf(finish: SessionWorktreeInfo["finish"], action?: SessionSvnActionInfo): string | null
  {
    const phase = SessionNodeState.finishBadgeOf(finish)
    if (phase === null) return null
    if (action !== undefined) return SessionNodeState.actionTitleOf(action)
    if (phase === "updating") return "Updating the worktree to HEAD before the review"
    else if (phase === "reviewing")
      return `Waiting for the commit review of ${finish?.scopeRoot ?? "the worktree"}`
    else if (phase === "main-updating") return "Updating the main copy with what was committed"
    else if (phase === "removing") return "Removing the worktree"
    else
      throw new Error(`Unknown finish phase: ${JSON.stringify(phase satisfies never)}`)
  }

  /** The stage of an SVN action in the words a person reads; a review says which of how many. */
  static actionTitleOf(action: SessionSvnActionInfo): string { return action.title ?? action.needs ?? "Finish" }

  /** Why an SVN action waits for the person, or null while it runs or when there is none. */
  static actionNeedsOf(action: SessionSvnActionInfo | undefined): string | null
  {
    return action?.needs ?? null
  }

  /** The mark of a waiting action: the workflow's short badge; a peer without workflows keeps the old words. */
  static needsTextOf(workflow: SessionInfo["workflow"]): string
  {
    return workflow?.badge ?? "finish waits for you"
  }

  /**
   * Whether Finish… on this computer opens the session's workflow instead of the dialog: an SVN
   * action runs or waits, and its workflow says so. A peer's row keeps the dialog. A requested run
   * still running is no action: Finish… goes on, and the run keeps its own Stop (UA1-J07-1).
   */
  static opensWorkflow(session: Pick<SessionInfo, "svnAction" | "workflow" | "actions">, scope: "local" | "remote"): boolean
  {
    if (scope === "remote") return false
    else if (scope === "local") return session.actions?.sections.some((section) => section.open && SessionNodeState.holdsAction(section.kind))
      ?? (session.svnAction !== undefined && session.workflow?.open === true)
    else throw new Error(`Unknown operation scope: ${JSON.stringify(scope satisfies never)}`)
  }

  private static holdsAction(kind: SessionWorkflowKind): boolean
  {
    switch (kind)
    {
      case "before": case "finish": case "discard": case "update-main": case "git-finish": case "main-finish": return true
      case "script": return false
      default: throw new Error(`Unknown workflow kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  /** Formats a `WorktreeCardChip` as `<WHO> · <state>` (D12); carries no live timer. */
  static chipTextOf(chip: WorktreeCardChip): string
  {
    const who = chip.who
    switch (who)
    {
      case "you": return `YOU · ${chip.state}`
      case "jamat": return `JAMAT · ${chip.state}`
      case "agent": return `AGENT · ${chip.state}`
      case null: return chip.state
      default: throw new Error(`Unknown card chip actor: ${JSON.stringify(who satisfies never)}`)
    }
  }

  /**
   * `waiting`: a step waits for the person; otherwise the open sections run on by themselves.
   * When the active section carries a `WorktreeStateCard`, reads `card.chip` (`YOU · checks failed`,
   * `JAMAT · syncing`); sections without a card keep `ready` or `actions` (D12).
   */
  static actionsMarkOf(actions: SessionInfo["actions"]): { text: string; title: string; waiting: boolean; who?: WorktreeCardWho | null; primary?: string } | null
  {
    const open = actions?.sections.filter((section) => section.open) ?? []
    const waiting = open.findLast((section) =>
      section.card?.who === "you" || section.rounds.some((round) => round.steps.some((step) => step.state === "waits")))
    const section = waiting ?? open.at(-1)
    if (section === undefined) return null
    if (section.card !== undefined)
    {
      const chip = section.card.chip
      return {
        text: SessionNodeState.chipTextOf(chip),
        title: [section.card.title, section.card.happened].filter((part) => part !== "").join(": "),
        waiting: chip.who === "you",
        who: chip.who,
        ...chip.primary === undefined ? {} : { primary: chip.primary },
      }
    }
    if (waiting === undefined) return { text: "actions", title: section.summary, waiting: false }
    return { text: "ready", title: [section.badge, section.summary].filter((part) => part !== "").join(": "), waiting: true }
  }

  /**
   * The primary directly executable action of the session's active Session actions section, or null.
   * A `jamat` or `agent` state card has no row button (D12). Actions with `requiresCommit` need
   * the review screen's file selection and message, so they stay inside Session actions.
   */
  static primaryWorkflowActionOf(actions: SessionInfo["actions"]): { workflowId: string; action: SessionWorkflowAction } | null
  {
    if (actions === undefined) return null
    const open = actions.sections.filter((section) => section.open && SessionNodeState.holdsAction(section.kind))
    const waiting = open.findLast((section) =>
      section.card?.who === "you" || section.rounds.some((round) => round.steps.some((step) => step.state === "waits" || step.state === "failed")))
    const active = waiting ?? open.at(-1)
    if (active !== undefined)
    {
      if (active.card !== undefined)
      {
        if (active.card.who === "jamat" || active.card.who === "agent" || active.card.primary === null) return null
        return active.card.primary.requiresCommit ? null : { workflowId: active.workflowId, action: active.card.primary }
      }
      const primary = active.actions.find((action) => action.primary && !action.requiresCommit)
      return primary === undefined ? null : { workflowId: active.workflowId, action: primary }
    }
    const withActions = actions.sections.findLast((section) =>
      SessionNodeState.holdsAction(section.kind) && section.actions.length > 0)
    if (withActions === undefined) return null
    const primary = withActions.actions.find((action) => action.primary && !action.requiresCommit)
    return primary === undefined ? null : { workflowId: withActions.workflowId, action: primary }
  }

  /**
   * What the Session actions item draws, so the tree draws it nowhere else: every run a step opens
   * or logs, and the session's step while an open section runs a step of this client or a run.
   * A paired computer opens no item, so its rows keep everything.
   */
  static heldByActionsOf(actions: SessionInfo["actions"], scope: "local" | "remote"): { runs: ReadonlySet<string>; step: boolean }
  {
    if (scope === "remote") return { runs: new Set(), step: false }
    else if (scope !== "local") throw new Error(`Unknown operation scope: ${JSON.stringify(scope satisfies never)}`)
    const runs = new Set<string>()
    let step = false
    for (const section of actions?.sections ?? [])
      for (const round of section.rounds)
        for (const item of round.steps)
        {
          if (item.body?.kind === "log") runs.add(item.body.runId)
          const target = item.target
          const kind = target.kind
          const running = section.open && item.state === "running"
          // An `agent` step points at an agent task or its Open-in-terminal hand-off session, which keeps its own tree row.
          if (kind === "run" || kind === "commit")
          {
            runs.add(target.runId)
            step ||= running
          }
          else if (kind === "none") step ||= running
          else if (kind !== "conflicts" && kind !== "agent") throw new Error(`Unknown workflow target: ${JSON.stringify(kind satisfies never)}`)
        }
    return { runs, step }
  }

  /**
   * How the last SVN finish ended. A running finish outranks it: what the row says is what is
   * happening now, and the outcome comes back when that finish writes its own.
   */
  static outcomeBadgeOf(worktree: SessionWorktreeInfo | undefined): SvnFinishResult | null
  {
    if (worktree?.outcome === undefined || worktree.finish !== undefined) return null
    const result = worktree.outcome.result
    if (result === "committed" || result === "partial" || result === "not-committed"
      || result === "out-of-date" || result === "updated" || result === "conflict"
      || result === "nothing" || result === "failed" || result === "interrupted")
      return result
    else
      throw new Error(`Unknown finish result: ${JSON.stringify(result satisfies never)}`)
  }

  /**
   * The finish's own lines, verbatim: they already name the paths, the revisions, how many changes
   * were left and what to do next, and a second wording here would drift from them.
   */
  static outcomeTitleOf(worktree: SessionWorktreeInfo | undefined): string | null
  {
    const result = SessionNodeState.outcomeBadgeOf(worktree)
    if (result === null || worktree?.outcome === undefined) return null
    const lines = worktree.outcome.lines
    return lines.length > 0 ? lines.join("\n") : `The last finish ended ${result}`
  }

  /**
   * The removal after the session's end, once it has something to say: a cleanup that was asked
   * for and never judged is the normal state of a running worktree session, and the row stays quiet
   * about it. A running finish outranks it, as it outranks the outcome.
   */
  static cleanupBadgeOf(worktree: SessionWorktreeInfo | undefined): SessionWorktreeCleanupPhase | null
  {
    const cleanup = worktree?.cleanup
    if (cleanup === undefined || worktree?.finish !== undefined) return null
    const phase = cleanup.phase
    if (phase === "kept") return phase
    else if (phase === "pending") return cleanup.reason === undefined ? null : phase
    else
      throw new Error(`Unknown cleanup phase: ${JSON.stringify(phase satisfies never)}`)
  }

  /**
   * The sessions a live child keeps waiting: the one it is linked under and the one that started it.
   * A script run and an ended child keep nobody waiting.
   */
  static waitedForBy(session: Pick<SessionInfo, "sessionId" | "life" | "script" | "parent" | "source">): ReadonlySet<string>
  {
    const parents = new Set<string>()
    if (session.script !== undefined || !SessionNodeState.isLive(session.life)) return parents
    if (session.parent !== undefined && session.parent.sessionId !== session.sessionId)
      parents.add(session.parent.sessionId)
    if (session.source?.caller !== undefined && session.source.caller !== null && session.source.caller !== session.sessionId)
      parents.add(session.source.caller)
    return parents
  }

  /** Counted by the project rows, so `starting` counts: it is a session on its way, not an absence. */
  static isLive(life: SessionInfo["life"]): boolean
  {
    if (life === "live" || life === "starting") return true
    else if (life === "ended" || life === "lost") return false
    else
      throw new Error(`Unknown session life: ${JSON.stringify(life)}`)
  }

  /**
   * The one character each state is drawn as. It lives here rather than in the tree that first drew
   * it because a session tab shows the same mark: two surfaces spelling the same state with two
   * characters is the drift this class exists to prevent.
   *
   * Idle uses a square so it stays distinct from running even when colours are hard to distinguish.
   * Filling it preserves the unseen-result signal without adding another mark to the row.
   *
   * Idle over running shells is an empty ring: the session waits for the person like idle, and the
   * ring says something of its own still runs. Its unseen mark is idle's filled square, because a
   * filled ring is `working`.
   *
   * Idle while waiting for linked sessions is idle's square with a short link to a dot, in idle's
   * colour. An unread result fills the square like any idle square and keeps the link, so the row
   * still says it waits for its children.
   * Rejected on 2026-12-15: a colour of its own (violet), a check inside (the session is not done)
   * and a dotted frame (no visible difference at 6 px).
   */
  static characterOf(glyph: SessionGlyph, marked: boolean): string
  {
    if (glyph === "starting") return "◐"
    else if (glyph === "working") return "●"
    else if (glyph === "compacting") return "🧹"
    else if (glyph === "background") return "◉"
    else if (glyph === "waiting") return "◆"
    else if (glyph === "idle") return marked ? "■" : "□"
    else if (glyph === "idle-shells") return marked ? "■" : "○"
    else if (glyph === "awaitingSessions") return marked ? "▣" : "⧉"
    else if (glyph === "unknown") return "?"
    else if (glyph === "shell") return "❯"
    else if (glyph === "service") return "◈"
    else if (glyph === "ended") return "×"
    else if (glyph === "lost") return "!"
    else throw new Error(`Unknown session glyph: ${JSON.stringify(glyph satisfies never)}`)
  }

  /**
   * What the character is coloured, as one ladder read top down: the most urgent thing true of a
   * session is what its colour says. `marked` is "this session wants you" - a turn that settled
   * while you were away, or a runtime that died. It is not "output arrived": that was measured on
   * 2026-08-20 to be true of every agent session nobody is looking at, because a TUI repaints its
   * own status row, and the mark that fired on it meant nothing.
   *
   * The order is the whole design. A runtime that is gone outranks everything, because nothing
   * else about that row matters as much. A session WAITING for input outranks the unseen mark,
   * because it wants something now rather than merely having something to read. And `working`
   * keeps its own colour even when marked: a session that settled and started working again is
   * working, whatever nobody has read yet, and letting the mark win would erase the
   * green from the tree and leave the colour saying nothing about what anything is doing.
   *
   */
  static paintOf(glyph: SessionGlyph, marked: boolean): SessionPaint
  {
    if (glyph === "lost") return "danger"
    else if (glyph === "waiting") return "attention"
    else if (glyph === "idle") return "idle"
    else if (glyph === "idle-shells") return marked ? "idle" : "ok"
    else if (glyph === "awaitingSessions") return "idle"
    else if (glyph === "ended") return marked ? "accent" : "muted"
    else if (glyph === "working" || glyph === "background" || glyph === "compacting" || glyph === "service") return "ok"
    else if (glyph === "starting") return "accent"
    else if (glyph === "shell" || glyph === "unknown") return "muted"
    else throw new Error(`Unknown session glyph: ${JSON.stringify(glyph satisfies never)}`)
  }

  /**
   * The tree row's paint: `paintOf`, except that an empty idle square of a session its bot marked
   * `blocked` takes the blocked chip's colour (`--automation-blocked` is `--color-danger`). The
   * session waits for a person, and blue would say it merely rests. An unread result keeps idle's
   * filled blue square.
   */
  static rowPaintOf(glyph: SessionGlyph, marked: boolean, automationState: AutomationState | null): SessionPaint
  {
    const blocked = automationState === "blocked" && !marked && (glyph === "idle" || glyph === "awaitingSessions")
    return blocked ? "danger" : SessionNodeState.paintOf(glyph, marked)
  }

  /** A script run drawn as a row of its own history: its outcome as one character. */
  static runCharacterOf(state: SessionScriptRunState): string
  {
    if (state === "running") return "●"
    else if (state === "succeeded") return "✓"
    else if (state === "failed") return "×"
    else if (state === "stopped") return "■"
    else if (state === "lost") return "!"
    else
      throw new Error(`Unknown script run state: ${JSON.stringify(state satisfies never)}`)
  }

  static runPaintOf(state: SessionScriptRunState): SessionPaint
  {
    if (state === "running") return "accent"
    else if (state === "succeeded") return "ok"
    else if (state === "failed" || state === "lost") return "danger"
    else if (state === "stopped") return "muted"
    else
      throw new Error(`Unknown script run state: ${JSON.stringify(state satisfies never)}`)
  }

  /**
   * What the character says when it is pointed at. One wording for both surfaces, and the place the
   * unseen half is spelled out: `working` keeps its colour when marked, so the tooltip is where
   * that session admits nobody has looked since it last stopped.
   */
  static glyphTitleOf(glyph: SessionGlyph, marked: boolean): string
  {
    if (!marked)
    {
      if (glyph === "background") return "background work"
      else if (glyph === "idle-shells") return "idle - service running"
      else if (glyph === "awaitingSessions") return "idle - waiting for linked sessions"
      else if (glyph === "compacting") return "compacting context"
      else if (glyph === "starting" || glyph === "working" || glyph === "waiting"
        || glyph === "idle" || glyph === "unknown" || glyph === "shell"
        || glyph === "service" || glyph === "ended" || glyph === "lost") return glyph
      else throw new Error(`Unknown session glyph: ${JSON.stringify(glyph satisfies never)}`)
    }
    if (glyph === "ended") return "ended - not seen since it ended"
    else if (glyph === "lost") return "lost - not seen since it was lost"
    else if (glyph === "background") return "background work - previous result not seen"
    else if (glyph === "idle-shells") return "idle - service running - not seen since the turn finished"
    else if (glyph === "awaitingSessions") return "idle - waiting for linked sessions - not seen since the turn finished"
    else if (glyph === "compacting") return "compacting context - previous result not seen"
    else if (glyph === "starting" || glyph === "working" || glyph === "waiting"
      || glyph === "idle" || glyph === "unknown" || glyph === "shell" || glyph === "service")
      return `${glyph} - not seen since the turn finished`
    else throw new Error(`Unknown session glyph: ${JSON.stringify(glyph satisfies never)}`)
  }

  /**
   * The library decides WHEN a stuck launch is worth a word - it owns the attempt threshold - so this
   * says only that there is one. A row that re-derived the threshold from `attempts` would drift
   * from the pacing that produced it.
   */
  static launchBadgeOf(launchWait: SessionInfo["launchWait"]): SessionLaunchBadge | null
  {
    return launchWait === undefined ? null : "waiting"
  }

  /** What that badge says when it is pointed at: the Host's own words, and how long this has run. */
  static launchTitleOf(launchWait: SessionInfo["launchWait"]): string | null
  {
    if (launchWait === undefined) return null
    return `The launch has not been accepted yet after ${launchWait.attempts} attempts: ${
      launchWait.reason}`
  }

  /**
   * The badge the library composed, drawn as it stands. A state this build does not know is thrown
   * on rather than drawn: the snapshot validator already drops one, so reaching here is a bug.
   */
  static scriptsBadgeOf(scripts: SessionInfo["scripts"]): SessionScriptsBadge | null
  {
    const badge = scripts?.badge
    if (badge === undefined) return null
    const state = badge.state
    if (state === "running" || state === "failed" || state === "skipped" || state === "succeeded") return badge
    else
      throw new Error(`Unknown scripts badge state: ${JSON.stringify(state satisfies never)}`)
  }

  static scriptsBadgeClickOf(state: SessionScriptsBadge["state"]): SessionScriptsBadgeClick
  {
    if (state === "running" || state === "failed") return "terminal"
    else if (state === "succeeded") return "log"
    else if (state === "skipped") return "none"
    else
      throw new Error(`Unknown scripts badge state: ${JSON.stringify(state satisfies never)}`)
  }

  private static liveGlyphOf(
    kind: SessionInfo["kind"],
    activity: SessionActivity | null,
    activityDetail: SessionInfo["activityDetail"],
    compacting: SessionInfo["compacting"],
    shellsRunning: SessionInfo["shellsRunning"],
    scriptId: SessionScriptId | undefined,
  ): SessionGlyph
  {
    if (kind === "shell") return SessionNodeState.shellGlyphOf(scriptId)
    else if (kind === "agent") return SessionNodeState.activityGlyphOf(activity, activityDetail, compacting, shellsRunning)
    else
      throw new Error(`Unknown session kind: ${JSON.stringify(kind)}`)
  }

  private static shellGlyphOf(scriptId: SessionScriptId | undefined): SessionGlyph
  {
    if (scriptId === undefined) return "shell"
    switch (scriptId)
    {
      case "service": return "service"
      case "setup":
      case "declared":
      case "merge-resolve":
      case "requested":
      case "svn":
      case "checks":
      case "svn-resolve":
      case "svn-merge":
      case "review": return "shell"
      default: throw new Error(`Unknown session script id: ${JSON.stringify(scriptId satisfies never)}`)
    }
  }

  private static activityGlyphOf(
    activity: SessionActivity | null,
    activityDetail: SessionInfo["activityDetail"],
    compacting: SessionInfo["compacting"],
    shellsRunning: SessionInfo["shellsRunning"],
  ): SessionGlyph
  {
    if (shellsRunning === true)
    {
      if (activity === "idle" && activityDetail === undefined && compacting === undefined) return "idle-shells"
      throw new Error(`Running shells require idle activity: ${JSON.stringify(activity)}`)
    }
    if (compacting === true)
    {
      if (activity === "working" && activityDetail === undefined) return "compacting"
      throw new Error("Compacting requires foreground working activity")
    }
    if (activityDetail === "background")
    {
      if (activity === "working") return "background"
      throw new Error(`Background activity detail requires working activity: ${JSON.stringify(activity)}`)
    }
    else if (activityDetail !== undefined)
      throw new Error(`Unknown session activity detail: ${JSON.stringify(activityDetail)}`)
    if (activity === "working") return "working"
    else if (activity === "waiting") return "waiting"
    else if (activity === "idle") return "idle"
    // `null` is the wire's "nothing classifies this", which for a shell is the truth and for a live
    // agent means the record carries no agent to classify. Both are "we do not know", and drawing an
    // agent as idle on that evidence is how a waiting agent goes unnoticed.
    else if (activity === "unknown" || activity === null) return "unknown"
    else
      throw new Error(`Unknown session activity: ${JSON.stringify(activity)}`)
  }
}
