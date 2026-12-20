import { WorktreeWords } from "../../../../lib-orchestrator/worktrees/worktreeViews"
import { describe, expect, it } from "vitest"

import type {
  SessionActivity,
  SessionInfo,
  SessionScriptsBadge,
  SessionWorktreeInfo,
  SvnFinishPhase,
  SvnFinishResult,
  SessionSvnActionInfo,
  SessionWorkflowInfo,
  SessionWorkflowStep,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { type SessionAction, type SessionGlyph, SessionNodeState } from "./sessionNodeState"

describe("app-client-ui/renderer/views/sessionsTree/sessionNodeState", () =>
{
  it("uses one actions mark and opens the item for a waiting setup", () =>
  {
    const actions: SessionInfo["actions"] = { sections: [{ kind: "before", workflowId: "setup:s1", title: "Setup", badge: "",
      summary: "Approve commands", open: true, actions: [], rounds: [{ title: "Setup", steps: [{ key: "agree", title: "Agree",
        state: "waits", detail: "", startedAt: null, endedAt: null, target: { kind: "none" } }] }] }] }
    expect(SessionNodeState.actionsMarkOf(actions)).toEqual({ text: "ready", title: "Approve commands", waiting: true })
    expect(SessionNodeState.opensWorkflow({ actions }, "local")).toBe(true)
    expect(SessionNodeState.opensWorkflow({ actions }, "remote")).toBe(false)
  })

  it("lets Finish… go on past a requested run, which is no action of the session (UA1-J07-1)", () =>
  {
    const run: SessionWorkflowInfo = { kind: "script", workflowId: "script:v1", title: "Worktree validation", badge: "running",
      summary: "Worktree validation", open: true, actions: [{ id: "stop-run", label: "Stop", primary: false, runId: "v1" }], rounds: [] }
    const kept: SessionWorkflowInfo = { kind: "finish", workflowId: "ended:5", title: "Finish", badge: "partial", summary: "", open: false, actions: [], rounds: [] }
    expect(SessionNodeState.opensWorkflow({ actions: { sections: [kept, run] } }, "local")).toBe(false)
    expect(SessionNodeState.opensWorkflow({ actions: { sections: [{ ...kept, open: true }, run] } }, "local")).toBe(true)
  })

  it("names the runs and the step the Session actions item draws, and nothing for a paired computer", () =>
  {
    const step = (key: string, state: SessionWorkflowStep["state"], target: SessionWorkflowStep["target"], body?: SessionWorkflowStep["body"]): SessionWorkflowStep =>
      ({ key, title: key, state, detail: "", startedAt: null, endedAt: null, target, ...body === undefined ? {} : { body } })
    const section = (open: boolean, steps: SessionWorkflowStep[]): SessionWorkflowInfo =>
      ({ kind: "finish", workflowId: `w-${String(open)}`, title: "Finish", badge: "", summary: "", open, actions: [], rounds: [{ title: "Finish", steps }] })
    const actions: SessionInfo["actions"] = { sections: [
      section(false, [step("install", "done", { kind: "none" }, { kind: "log", runId: "r-install" }), step("old", "running", { kind: "none" })]),
      section(true, [step("check", "done", { kind: "run", runId: "r-check" }), step("fix", "done", { kind: "agent", runId: "r-agent" }),
        step("conflicts", "waits", { kind: "conflicts" }), step("remove", "running", { kind: "none" })]),
    ] }

    const held = SessionNodeState.heldByActionsOf(actions, "local")
    expect([...held.runs].sort()).toEqual(["r-check", "r-install"])
    expect(held.runs.has("r-agent")).toBe(false)
    expect(held.step).toBe(true)
    expect(SessionNodeState.heldByActionsOf({ sections: [actions.sections[0]] }, "local").step).toBe(false)
    expect(SessionNodeState.heldByActionsOf({ sections: [section(true, [step("update", "running", { kind: "run", runId: "r-update" })])] }, "local").step).toBe(true)
    expect(SessionNodeState.heldByActionsOf({ sections: [section(true, [step("fix", "running", { kind: "agent", runId: "r-agent" })])] }, "local").step).toBe(false)
    expect(SessionNodeState.heldByActionsOf(undefined, "local")).toEqual({ runs: new Set(), step: false })
    expect(SessionNodeState.heldByActionsOf(actions, "remote")).toEqual({ runs: new Set(), step: false })
  })

  it("keeps the waiting review visible while a later validation application runs", () =>
  {
    const review: SessionWorkflowInfo = { kind: "finish", workflowId: "finish", title: "Finish", badge: "Ready for validation",
      summary: "Review and publish the prepared changes", open: true, actions: [], rounds: [{ title: "Finish", steps: [{
        key: "review", title: "Review", state: "waits", detail: "", startedAt: null, endedAt: null, target: { kind: "none" },
      }] }] }
    const run: SessionWorkflowInfo = { ...review, kind: "script", workflowId: "run", badge: "running", summary: "Dev server",
      rounds: [{ title: "Run", steps: [{ key: "dev", title: "Dev server", state: "running", detail: "", startedAt: 1,
        endedAt: null, target: { kind: "run", runId: "dev" } }] }] }
    expect(SessionNodeState.actionsMarkOf({ sections: [review, run] }))
      .toEqual({ text: "ready", title: `Ready for validation: ${review.summary}`, waiting: true })
    expect(SessionNodeState.actionsMarkOf({ sections: [{ ...review, open: false }, run] }))
      .toEqual({ text: "actions", title: "Dev server", waiting: false })
    expect(SessionNodeState.actionsMarkOf({ sections: [{ ...review, open: false }] })).toBeNull()
  })

  it("selects the directly executable primary workflow action of the active section and skips requiresCommit", () =>
  {
    const commitClose = { id: "commit-close" as const, label: "Commit & close", primary: true, place: "step" as const,
      command: { operation: "sessions.finishMain" as const, body: { mainChoice: "commit-close" as const } } }
    const mainChoosing: SessionWorkflowInfo = { kind: "main-finish", workflowId: "main-finish:s1:1", title: "Finish", badge: "changes to commit",
      summary: "1 changed file", open: true, actions: [commitClose, { id: "cancel-finish", label: "Back to work", primary: false }],
      rounds: [{ title: "Finish", steps: [{ key: "changes", title: "Changes", detail: "", state: "waits", startedAt: 1, endedAt: null, target: { kind: "none" } }] }] }
    expect(SessionNodeState.primaryWorkflowActionOf({ sections: [mainChoosing] }))
      .toEqual({ workflowId: "main-finish:s1:1", action: commitClose })

    // A running open section without a primary action does not fall through to an earlier section's choice.
    const choice: SessionWorkflowInfo = { kind: "finish", workflowId: "choose:s1", title: "Finish", badge: "not started", summary: "", open: false,
      rounds: [], actions: [{ id: "prepare-worktree", label: "Commit & merge", primary: true }] }
    const committing: SessionWorkflowInfo = { ...mainChoosing, badge: "committing",
      actions: [{ id: "cancel-finish", label: "Keep the session", primary: false }],
      rounds: [{ title: "Finish", steps: [{ key: "commit", title: "Commit", detail: "", state: "running", startedAt: 1, endedAt: null, target: { kind: "none" } }] }] }
    expect(SessionNodeState.primaryWorkflowActionOf({ sections: [committing, choice] })).toBeNull()
    expect(SessionNodeState.primaryWorkflowActionOf({ sections: [choice] }))
      .toEqual({ workflowId: "choose:s1", action: choice.actions[0] })

    // A review primary action with requiresCommit stays inside Session actions.
    const review: SessionWorkflowInfo = { kind: "finish", workflowId: "finish-1", title: "Finish", badge: "Ready", summary: "", open: true,
      rounds: [{ title: "Finish", steps: [{ key: "review", title: "Review", detail: "", state: "waits", startedAt: 1, endedAt: null, target: { kind: "none" } }] }],
      actions: [{ id: "finish-again", label: "Publish verified changes", primary: true, requiresCommit: true }] }
    expect(SessionNodeState.primaryWorkflowActionOf({ sections: [review] })).toBeNull()

    // A failed Git finish step exposes its primary Try again action.
    const gitFailed: SessionWorkflowInfo = { kind: "git-finish", workflowId: "git-finish:s1:1", title: "Finish", badge: "merge failed", summary: "conflict", open: true,
      rounds: [{ title: "Finish", steps: [{ key: "merge:main-merging", title: "Merge", detail: "conflict", state: "failed", startedAt: 1, endedAt: 2, target: { kind: "none" } }] }],
      actions: [{ id: "finish-again", label: "Try again", primary: true }] }
    expect(SessionNodeState.primaryWorkflowActionOf({ sections: [gitFailed] }))
      .toEqual({ workflowId: "git-finish:s1:1", action: gitFailed.actions[0] })

    // Legacy script sections never supply a row primary action.
    const script: SessionWorkflowInfo = { kind: "script", workflowId: "script:r1", title: "Run", badge: "running", summary: "", open: true,
      rounds: [], actions: [{ id: "stop-run", label: "Stop", primary: true, runId: "r1" }] }
    expect(SessionNodeState.primaryWorkflowActionOf({ sections: [script] })).toBeNull()
    expect(SessionNodeState.primaryWorkflowActionOf(undefined)).toBeNull()
  })
  type Life = SessionInfo["life"]
  type Kind = SessionInfo["kind"]
  type Detail = SessionInfo["activityDetail"]

  /** Every combination the wire can carry, and the one shape each is drawn as. */
  const glyphTable: readonly [Life, Kind, SessionActivity | null, Detail, SessionGlyph][] = [
    ["starting", "agent", "unknown", undefined, "starting"],
    ["starting", "agent", "working", undefined, "starting"],
    ["starting", "shell", null, undefined, "starting"],
    ["ended", "agent", "idle", undefined, "ended"],
    ["ended", "shell", null, undefined, "ended"],
    ["lost", "agent", "unknown", undefined, "lost"],
    ["lost", "shell", null, undefined, "lost"],
    ["live", "shell", null, undefined, "shell"],
    ["live", "shell", "working", undefined, "shell"],
    ["live", "agent", "working", undefined, "working"],
    ["live", "agent", "working", "background", "background"],
    ["live", "agent", "waiting", undefined, "waiting"],
    ["live", "agent", "idle", undefined, "idle"],
    ["live", "agent", "unknown", undefined, "unknown"],
    ["live", "agent", null, undefined, "unknown"],
  ]

  it("draws every life, kind and activity the wire can carry", () =>
  {
    const drawn = glyphTable.map(([life, kind, activity, detail]) =>
      SessionNodeState.glyphOf(life, kind, activity, detail))

    expect(drawn).toEqual(glyphTable.map(([, , , , glyph]) => glyph))
  })

  it("throws on a life, a kind or an activity it does not know", () =>
  {
    expect(() => SessionNodeState.glyphOf("zombie" as Life, "agent", "idle"))
      .toThrow("Unknown session life: \"zombie\"")
    expect(() => SessionNodeState.glyphOf("live", "daemon" as Kind, "idle"))
      .toThrow("Unknown session kind: \"daemon\"")
    expect(() => SessionNodeState.glyphOf("live", "agent", "napping" as SessionActivity))
      .toThrow("Unknown session activity: \"napping\"")
    expect(() => SessionNodeState.glyphOf("live", "agent", "idle", "background"))
      .toThrow("Background activity detail requires working activity: \"idle\"")
  })

  /** One character per state, for the row and the tab alike: a state with none is a state undrawn. */
  it("spells every glyph it can produce", () =>
  {
    const spelled = glyphTable.map(([, , , , glyph]) => SessionNodeState.characterOf(glyph, false))

    expect(new Set(spelled).size).toBe(new Set(glyphTable.map(([, , , , g]) => g)).size)
    expect(SessionNodeState.characterOf("working", false)).toBe("●")
    expect(SessionNodeState.characterOf("background", false)).toBe("◉")
    expect(SessionNodeState.characterOf("waiting", false)).toBe("◆")
    expect(() => SessionNodeState.characterOf("napping" as SessionGlyph, false))
      .toThrow("Unknown session glyph: \"napping\"")
  })

  it("fills unseen idle squares and distinguishes them from running by shape and tone", () =>
  {
    expect(SessionNodeState.characterOf("idle", true)).toBe("■")
    expect(SessionNodeState.characterOf("idle", false)).toBe("□")
    expect(SessionNodeState.characterOf("idle", true)).not.toBe(SessionNodeState.characterOf("working", true))
    expect(SessionNodeState.paintOf("idle", true)).toBe("idle")
    expect(SessionNodeState.paintOf("working", true)).toBe("ok")
  })

  it("uses a broom for compaction without turning it into idle or a new result", () =>
  {
    expect(SessionNodeState.glyphOf("live", "agent", "working", undefined, true)).toBe("compacting")
    expect(SessionNodeState.glyphOf("ended", "agent", "working", undefined, true)).toBe("ended")
    expect(SessionNodeState.characterOf("compacting", false)).toBe("🧹")
    expect(SessionNodeState.characterOf("compacting", true)).toBe("🧹")
    expect(SessionNodeState.paintOf("compacting", true)).toBe("ok")
    expect(SessionNodeState.glyphTitleOf("compacting", false)).toBe("compacting context")
    expect(SessionNodeState.glyphTitleOf("compacting", true))
      .toBe("compacting context - previous result not seen")
    expect(() => SessionNodeState.glyphOf("live", "agent", "idle", undefined, true)).toThrow()
  })

  it("draws idle over running shells as an empty green ring, and unseen as idle", () =>
  {
    expect(SessionNodeState.glyphOf("live", "agent", "idle", undefined, undefined, true)).toBe("idle-shells")
    expect(SessionNodeState.glyphOf("ended", "agent", "idle", undefined, undefined, true)).toBe("ended")
    expect(SessionNodeState.characterOf("idle-shells", false)).toBe("○")
    expect(SessionNodeState.paintOf("idle-shells", false)).toBe("ok")
    expect(SessionNodeState.characterOf("idle-shells", true)).toBe("■")
    expect(SessionNodeState.paintOf("idle-shells", true)).toBe("idle")
    expect(SessionNodeState.glyphTitleOf("idle-shells", false)).toBe("idle - service running")
    expect(SessionNodeState.glyphTitleOf("idle-shells", true)).toBe("idle - service running - not seen since the turn finished")
    expect(() => SessionNodeState.glyphOf("live", "agent", "working", undefined, undefined, true))
      .toThrow("Running shells require idle activity: \"working\"")
  })

  it("draws an idle session waiting for linked sessions as a linked idle square, filled while unread", () =>
  {
    expect(SessionNodeState.glyphOf("live", "agent", "idle", undefined, undefined, undefined, undefined, true)).toBe("awaitingSessions")
    expect(SessionNodeState.glyphOf("live", "agent", "idle", undefined, undefined, true, undefined, true)).toBe("awaitingSessions")
    expect(SessionNodeState.glyphOf("live", "agent", "idle", undefined, undefined, undefined, undefined, false)).toBe("idle")
    // Asking a question or still working outranks the wait: orange and green keep their meaning.
    expect(SessionNodeState.glyphOf("live", "agent", "waiting", undefined, undefined, undefined, undefined, true)).toBe("waiting")
    expect(SessionNodeState.glyphOf("live", "agent", "working", undefined, undefined, undefined, undefined, true)).toBe("working")
    expect(SessionNodeState.glyphOf("ended", "agent", "idle", undefined, undefined, undefined, undefined, true)).toBe("ended")
    expect(SessionNodeState.characterOf("awaitingSessions", false)).toBe("⧉")
    expect(SessionNodeState.characterOf("awaitingSessions", true)).toBe("▣")
    expect(SessionNodeState.paintOf("awaitingSessions", false)).toBe("idle")
    expect(SessionNodeState.paintOf("awaitingSessions", true)).toBe("idle")
    expect(SessionNodeState.glyphTitleOf("awaitingSessions", false)).toBe("idle - waiting for linked sessions")
    expect(SessionNodeState.glyphTitleOf("awaitingSessions", true))
      .toBe("idle - waiting for linked sessions - not seen since the turn finished")
  })

  it("paints an empty idle square of a blocked session in the blocked chip's colour, and nothing else", () =>
  {
    expect(SessionNodeState.rowPaintOf("idle", false, "blocked")).toBe("danger")
    expect(SessionNodeState.rowPaintOf("awaitingSessions", false, "blocked")).toBe("danger")
    // An unread result keeps idle's filled blue square; other states and other bot states keep their paint.
    expect(SessionNodeState.rowPaintOf("idle", true, "blocked")).toBe("idle")
    expect(SessionNodeState.rowPaintOf("working", false, "blocked")).toBe("ok")
    expect(SessionNodeState.rowPaintOf("waiting", false, "blocked")).toBe("attention")
    expect(SessionNodeState.rowPaintOf("idle", false, "waiting")).toBe("idle")
    expect(SessionNodeState.rowPaintOf("idle", false, null)).toBe("idle")
  })

  it("counts a live child as waited for by its parent and its starter, never itself", () =>
  {
    const child: Parameters<typeof SessionNodeState.waitedForBy>[0] = { sessionId: "c", life: "live", script: undefined,
      parent: { sessionId: "p", kind: "worker", sameProject: true },
      source: { kind: "plan", path: "Q:/p/plan.md", label: null, caller: "s" } }
    expect([...SessionNodeState.waitedForBy(child)].sort()).toEqual(["p", "s"])
    expect([...SessionNodeState.waitedForBy({ ...child, life: "ended" })]).toEqual([])
    expect([...SessionNodeState.waitedForBy({ ...child, parent: { sessionId: "c", kind: "worker", sameProject: true }, source: undefined })]).toEqual([])
  })

  it("draws a live service run with its own glyph and keeps requested runs as shell", () =>
  {
    expect(SessionNodeState.glyphOf("live", "shell", null, undefined, undefined, undefined, "service")).toBe("service")
    expect(SessionNodeState.glyphOf("live", "shell", null, undefined, undefined, undefined, "requested")).toBe("shell")
    expect(SessionNodeState.glyphOf("starting", "shell", null, undefined, undefined, undefined, "service")).toBe("starting")
    expect(SessionNodeState.glyphOf("ended", "shell", null, undefined, undefined, undefined, "service")).toBe("ended")
    expect(SessionNodeState.characterOf("service", false)).toBe("◈")
    expect(SessionNodeState.characterOf("service", false)).not.toBe(SessionNodeState.characterOf("shell", false))
    expect(SessionNodeState.paintOf("service", false)).toBe("ok")
    expect(SessionNodeState.glyphTitleOf("service", false)).toBe("service")
    expect(SessionNodeState.glyphTitleOf("service", true)).toBe("service - not seen since the turn finished")
    expect(() => SessionNodeState.glyphOf("live", "shell", null, undefined, undefined, undefined, "custom" as never))
      .toThrow("Unknown session script id: \"custom\"")
  })

  it("offers finish while there is a step left, and rerun or remove once there is none", () =>
  {
    expect(SessionNodeState.actionsOf({ life: "live", admits: ["finalize"] }, false))
      .toEqual(["finalize"])
    expect(SessionNodeState.actionsOf({ life: "starting", admits: ["finalize"] }, false))
      .toEqual(["finalize"])
    // A live session is never removable, and the library says so; the row does not decide it twice.
    expect(SessionNodeState.actionsOf({ life: "live", admits: ["finalize", "compact"] }, false))
      .toEqual(["finalize"])
    expect(SessionNodeState.actionsOf({ life: "ended", admits: ["restart", "remove"] }, false))
      .toEqual(["reopen", "remove"])
    expect(SessionNodeState.actionsOf({ life: "lost", admits: ["restart", "remove"] }, false))
      .toEqual(["reopen", "remove"])
    expect(() => SessionNodeState.actionsOf({ life: "zombie" as Life, admits: [] }, false))
      .toThrow("Unknown session life: \"zombie\"")
  })

  /**
   * The row asks the library rather than deciding for itself, and this is the case that proves it
   * had to: `admits` carries no `restart` for a fork, for a Codex session whose conversation was
   * never named, and for a record another flow is holding. The row drew Rerun for all three and
   * every press answered `cannot be reopened` - a button whose only answer is a refusal, which the
   * rule beside Discard already forbade.
   */
  it("offers no rerun where the library would refuse the reopen", () =>
  {
    const worktree = {
      worktreePath: "Q:/p/.worktrees/015",
      branch: "jamat/015",
      baseCommit: "abc",
      diff: null,
      baseMoved: false,
      dirty: false,
    }

    expect(SessionNodeState.actionsOf({ life: "ended", admits: ["remove"] }, false))
      .toEqual(["remove"])
    expect(SessionNodeState.actionsOf({
      life: "lost", admits: ["fork", "newBeside", "remove"],
    }, false))
      .toEqual(["remove"])
    expect(SessionNodeState.actionsOf({
      life: "ended",
      admits: ["finalize", "discardWorktree", "remove"],
    }, true)).toEqual(["finalize", "remove"])
    expect(worktree.baseMoved).toBe(false)
  })

  /**
   * The row a launch nobody accepted leaves behind. The library admits `remove` for it and no
   * `finalize`, because there is no runtime to stop - and the row that filtered `remove` out of
   * every running session is what left it with Finish as its only button, whose one possible answer
   * was `has no runtime on the Host yet`. Neither started nor closable, on a screen, for as long as
   * the Host kept refusing.
   */
  it("offers erase after remove where the library admits it, and labels it", () =>
  {
    expect(SessionNodeState.actionsOf({ life: "ended", admits: ["restart", "remove", "erase"] }, false))
      .toEqual(["reopen", "remove", "erase"])
    expect(SessionNodeState.actionsOf({ life: "starting", admits: ["remove", "erase"] }, false))
      .toEqual(["remove", "erase"])
    expect(SessionNodeState.actionLabelOf("erase")).toBe("Purge session")
  })

  it("offers remove on a starting session the Host never took", () =>
  {
    expect(SessionNodeState.actionsOf({ life: "starting", admits: ["newBeside", "remove"] }, false))
      .toEqual(["remove"])
  })

  /**
   * The one action the library is never asked about: closing a tab is this client's own, so
   * `admits` has no say in it and an empty one still draws it. What decides is the person's
   * verdict, which is why it appears beside Finish on a running session somebody already marked
   * finished rather than only after the runtime stopped.
   */
  it("offers close where the person marked the session completed, and nowhere else", () =>
  {
    expect(SessionNodeState.actionsOf({
      life: "ended", admits: ["restart", "remove"], completed: true,
    }, false)).toEqual(["close", "reopen", "remove"])
    expect(SessionNodeState.actionsOf({ life: "ended", admits: ["restart", "remove"] }, false))
      .toEqual(["reopen", "remove"])
    expect(SessionNodeState.actionsOf({ life: "lost", admits: [], completed: true }, false))
      .toEqual(["close"])
    expect(SessionNodeState.actionsOf({
      life: "live", admits: ["finalize"], completed: true,
    }, false)).toEqual(["finalize", "close"])
    // Second in both orders, so the row reads Finish then Close wherever both are drawn.
    expect(SessionNodeState.actionsOf({
      life: "ended", admits: ["finalize", "retrySetup", "restart", "remove"], completed: true,
    }, true)).toEqual(["finalize", "close", "retrySetup", "reopen", "remove"])
  })

  /**
   * The second sentence beside the glyph, and only once the library says the wait is worth one:
   * below its threshold the row says `starting`, which is what a launch going through looks like.
   */
  it("says a launch is waiting only where the library reports one", () =>
  {
    expect(SessionNodeState.launchBadgeOf(undefined)).toBeNull()
    expect(SessionNodeState.launchTitleOf(undefined)).toBeNull()
    expect(SessionNodeState.launchBadgeOf({ reason: "the limit", attempts: 7 })).toBe("waiting")
    expect(SessionNodeState.launchTitleOf({ reason: "the limit", attempts: 7 }))
      .toBe("The launch has not been accepted yet after 7 attempts: the limit")
  })

  it("names the stop plainly and promises a dialog after the session ended", () =>
  {
    expect(SessionNodeState.finalizeLabelOf("live")).toBe("Finish")
    expect(SessionNodeState.finalizeLabelOf("starting")).toBe("Finish")
    expect(SessionNodeState.finalizeLabelOf("ended")).toBe("Finish…")
    expect(SessionNodeState.finalizeLabelOf("lost")).toBe("Finish…")
    expect(SessionNodeState.finalizeLabelOf("live", false, true)).toBe("Stop")
    expect(SessionNodeState.finalizeLabelOf("starting", false, true)).toBe("Stop")
    expect(SessionNodeState.finalizeLabelOf("live", true, true)).toBe("Stop")
    expect(SessionNodeState.finalizeLabelOf("ended", false, true)).toBe("Finish…")
    expect(SessionNodeState.finalizeLabelOf("lost", false, true)).toBe("Finish…")
    expect(() => SessionNodeState.finalizeLabelOf("zombie" as Life))
      .toThrow("Unknown session life: \"zombie\"")
  })

  it("uses one label for each action across the row and its menu", () =>
  {
    const actions: readonly SessionAction[] =
      ["finalize", "close", "retrySetup", "reopen", "remove", "updateMain"]
    expect(actions.map((action) => SessionNodeState.actionLabelOf(action)))
      .toEqual(["Finish", "Close", "Retry setup", "Rerun", "End session", "Update main copy"])
    expect(() => SessionNodeState.actionLabelOf("discardWorktree" as SessionAction))
      .toThrow("Unknown session action: \"discardWorktree\"")
  })

  it("offers the catalog entry on a finished session and never row-level discard", () =>
  {
    const worktree = {
      worktreePath: "Q:/p/.worktrees/015",
      branch: "jamat/015",
      baseCommit: "abc",
      diff: null,
      baseMoved: false,
      dirty: false,
    }

    const ended = ["finalize", "discardWorktree", "restart", "remove"] as const
    expect(SessionNodeState.actionsOf({ life: "ended", admits: ended }, true))
      .toEqual(["finalize", "reopen", "remove"])
    expect(SessionNodeState.actionsOf({ life: "lost", admits: ended }, true))
      .toEqual(["finalize", "reopen", "remove"])
    expect(SessionNodeState.actionsOf({ life: "live", admits: ["finalize"] }, true))
      .toEqual(["finalize"])
    expect(worktree.branch).toBe("jamat/015")
  })

  /**
   * The agent never ran there, so the only uncommitted thing in that worktree is what the half-run
   * install left. Committing a partial lockfile and merging it into the base branch is not what
   * "finish with this session" means.
   */
  it("offers the catalog dialog on a failed install even without admitted finalize", () =>
  {
    const worktree = {
      worktreePath: "Q:/p/.worktrees/015",
      branch: "jamat/015",
      baseCommit: "abc",
      diff: null,
      baseMoved: false,
      dirty: true,
    }
    // What the library admits for that record: no `finalize`, because there is nothing to bring
    // home from a worktree whose install never finished.
    expect(SessionNodeState.actionsOf({
      life: "ended",
      admits: ["discardWorktree", "retrySetup", "restart", "remove"],
    }, true)).toEqual(["finalize", "retrySetup", "reopen", "remove"])
    expect(SessionNodeState.actionsOf({
      life: "ended",
      admits: ["discardWorktree", "retrySetup", "restart", "remove"],
    }, false)).toEqual(["retrySetup", "reopen", "remove"])
    expect(worktree.dirty).toBe(true)
  })

  it("offers the retry only where the library admitted one", () =>
  {
    expect(SessionNodeState.actionsOf({
      life: "ended",
      admits: ["retrySetup", "restart", "remove"],
    }, false)).toEqual(["retrySetup", "reopen", "remove"])
    expect(SessionNodeState.actionsOf({ life: "ended", admits: ["restart", "remove"] }, false))
      .toEqual(["reopen", "remove"])
  })

  it("draws nothing the library did not admit", () =>
  {
    expect(SessionNodeState.actionsOf({ life: "ended", admits: ["finalize", "remove"] }, true))
      .toEqual(["finalize", "remove"])
    expect(SessionNodeState.actionsOf({ life: "ended", admits: [] }, false)).toEqual([])
    // And nothing of its own: an operation this row has no action for is simply not drawn.
    expect(SessionNodeState.actionsOf({ life: "live", admits: ["fork", "compact"] }, true))
      .toEqual([])
  })

  /** A failure outranks the phase: what the row has to say is that the merge stopped. */
  it("reads the merge badge from the phase, with a failure winning over it", () =>
  {
    expect(SessionNodeState.mergeBadgeOf(undefined)).toBeNull()
    for (const phase of ["base-merging", "main-merging", "tearing-down"] as const)
      expect(SessionNodeState.mergeBadgeOf({ phase, startedAt: 0 })).toBe("merging")
    expect(SessionNodeState.mergeBadgeOf({ phase: "resolving", startedAt: 0 })).toBe("conflict")
    expect(SessionNodeState.mergeBadgeOf({ phase: "resolving", failure: "boom", startedAt: 0 }))
      .toBe("merge-failed")
    expect(SessionNodeState.mergeBadgeOf({ phase: "base-merging", failure: "boom", startedAt: 0 }))
      .toBe("merge-failed")
    expect(() => SessionNodeState.mergeBadgeOf({
      phase: "gluing" as "resolving",
      startedAt: 0,
    })).toThrow("Unknown merge phase: \"gluing\"")
  })

  it("names the kind of a worktree and refuses one it does not know", () =>
  {
    expect(SessionNodeState.worktreeKindLabelOf("git")).toBe("Git")
    expect(SessionNodeState.worktreeKindLabelOf("svn")).toBe("SVN")
    expect(() => SessionNodeState.worktreeKindLabelOf("hg" as "git"))
      .toThrow("Unknown worktree kind: \"hg\"")
  })

  describe("the SVN finish marks", () =>
  {
    const worktree: SessionWorktreeInfo = {
      worktreePath: "C:/p/.worktrees/014-x",
      branch: "http://svn.local/p",
      baseCommit: "r10",
      kind: "svn",
      choices: ["commit", "keep", "discard"],
      diff: null,
      baseMoved: false,
    }
    const outcomeOf = (result: SvnFinishResult, lines: readonly string[] = []): SessionWorktreeInfo => ({
      ...worktree,
      outcome: { result, revisions: [], main: "none", worktree: "kept", lines, at: 0 },
    })

    it("reads every finish phase and names the review scope", () =>
    {
      expect(SessionNodeState.finishBadgeOf(undefined)).toBeNull()
      for (const phase of ["updating", "reviewing", "main-updating", "removing"] as const)
        expect(SessionNodeState.finishBadgeOf({ phase })).toBe(phase)
      expect(SessionNodeState.finishTitleOf({ phase: "reviewing", scopeRoot: "C:/p/.worktrees/014-x/shared" }))
        .toBe("Waiting for the commit review of C:/p/.worktrees/014-x/shared")
      expect(SessionNodeState.finishTitleOf({ phase: "removing" })).toBe("Removing the worktree")
      expect(() => SessionNodeState.finishBadgeOf({ phase: "merging" as SvnFinishPhase }))
        .toThrow("Unknown finish phase: \"merging\"")
    })

    it("reads every finish result, and a running finish outranks the last outcome", () =>
    {
      const results = ["committed", "partial", "not-committed", "out-of-date", "updated", "conflict",
        "nothing", "failed", "interrupted"] as const
      for (const result of results)
        expect(SessionNodeState.outcomeBadgeOf(outcomeOf(result))).toBe(result)
      expect(SessionNodeState.outcomeBadgeOf(worktree)).toBeNull()
      expect(SessionNodeState.outcomeBadgeOf(undefined)).toBeNull()
      expect(SessionNodeState.outcomeBadgeOf({ ...outcomeOf("partial"), finish: { phase: "updating" } }))
        .toBeNull()
      expect(() => SessionNodeState.outcomeBadgeOf(outcomeOf("merged" as SvnFinishResult)))
        .toThrow("Unknown finish result: \"merged\"")
    })

    it("titles an outcome with its own lines, verbatim", () =>
    {
      expect(SessionNodeState.outcomeTitleOf(outcomeOf("partial", ["PARTIAL: r12 left 1 change(s) in x", "  a.ts"])))
        .toBe("PARTIAL: r12 left 1 change(s) in x\n  a.ts")
      expect(SessionNodeState.outcomeTitleOf(outcomeOf("nothing"))).toBe("The last finish ended nothing")
    })

    it("says why a worktree stayed once the removal after the end judged it, and nothing before", () =>
    {
      const kept = { ...worktree, cleanup: { phase: "kept" as const, reason: "2 changes", summary: "kept: 2 changes" } }
      const waiting = { ...worktree, cleanup: { phase: "pending" as const, reason: "in use", summary: "waiting to remove (in use)" } }
      const asked = { ...worktree, cleanup: { phase: "pending" as const, summary: "removed once the session has ended" } }
      expect(SessionNodeState.cleanupBadgeOf(kept)).toBe("kept")
      expect(SessionNodeState.cleanupBadgeOf(waiting)).toBe("pending")
      expect(SessionNodeState.cleanupBadgeOf(asked)).toBeNull()
      expect(SessionNodeState.cleanupBadgeOf(worktree)).toBeNull()
      expect(SessionNodeState.cleanupBadgeOf(undefined)).toBeNull()
      expect(SessionNodeState.cleanupBadgeOf({ ...kept, finish: { phase: "removing" } })).toBeNull()
      expect(() => SessionNodeState.cleanupBadgeOf({ ...kept, cleanup: { ...kept.cleanup, phase: "gone" as "kept" } }))
        .toThrow("Unknown cleanup phase: \"gone\"")
    })
  })

  it("counts a starting session as live and an ended one as not", () =>
  {
    expect(SessionNodeState.isLive("live")).toBe(true)
    expect(SessionNodeState.isLive("starting")).toBe(true)
    expect(SessionNodeState.isLive("ended")).toBe(false)
    expect(SessionNodeState.isLive("lost")).toBe(false)
    expect(() => SessionNodeState.isLive("zombie" as Life))
      .toThrow("Unknown session life: \"zombie\"")
  })

  it("draws the scripts badge the library composed, and nothing without one", () =>
  {
    const badge: SessionScriptsBadge = {
      phase: "before", state: "failed", text: "setup failed", title: "Setup failed", runId: "r-1",
    }
    expect(SessionNodeState.scriptsBadgeOf(undefined)).toBe(null)
    expect(SessionNodeState.scriptsBadgeOf({ runs: [] })).toBe(null)
    expect(SessionNodeState.scriptsBadgeOf({ runs: [], badge })).toBe(badge)
    expect(() => SessionNodeState.scriptsBadgeOf({
      runs: [], badge: { ...badge, state: "queued" } as unknown as SessionScriptsBadge,
    })).toThrow("Unknown scripts badge state: \"queued\"")
  })

  it("routes a badge click by its state: a running or failed run opens its terminal, a succeeded one its log", () =>
  {
    expect(SessionNodeState.scriptsBadgeClickOf("running")).toBe("terminal")
    expect(SessionNodeState.scriptsBadgeClickOf("failed")).toBe("terminal")
    expect(SessionNodeState.scriptsBadgeClickOf("succeeded")).toBe("log")
    expect(SessionNodeState.scriptsBadgeClickOf("skipped")).toBe("none")
    expect(() => SessionNodeState.scriptsBadgeClickOf("queued" as SessionScriptsBadge["state"]))
      .toThrow("Unknown scripts badge state: \"queued\"")
  })

  /**
   * The ladder, read top down. It is one derivation because both surfaces draw from it, and it is
   * exhaustive because a glyph nobody handled must fail loudly rather than come out muted.
   */
  it("paints the most urgent thing true of a session, marked or not", () =>
  {
    const table: readonly [SessionGlyph, boolean, string][] = [
      ["lost", false, "danger"],
      ["lost", true, "danger"],
      ["waiting", false, "attention"],
      ["waiting", true, "attention"],
      ["idle", false, "idle"],
      ["idle", true, "idle"],
      ["ended", false, "muted"],
      ["ended", true, "accent"],
      ["working", false, "ok"],
      ["working", true, "ok"],
      ["background", false, "ok"],
      ["background", true, "ok"],
      ["starting", false, "accent"],
      ["shell", true, "muted"],
      ["unknown", true, "muted"],
    ]

    for (const [glyph, marked, paint] of table)
      expect(`${glyph}/${marked}: ${SessionNodeState.paintOf(glyph, marked)}`)
        .toBe(`${glyph}/${marked}: ${paint}`)
  })

  /**
   * A session that settled and then started working again is working, whatever nobody has read yet.
   * Letting the mark win would erase the green from the tree, so the colour keeps saying what the
   * session is DOING and the tooltip carries the rest.
   */
  it("keeps a working session green while still admitting nobody has looked", () =>
  {
    expect(SessionNodeState.paintOf("working", true)).toBe("ok")
    expect(SessionNodeState.glyphTitleOf("working", true))
      .toBe("working - not seen since the turn finished")
    expect(SessionNodeState.glyphTitleOf("working", false)).toBe("working")
    expect(SessionNodeState.glyphTitleOf("background", false)).toBe("background work")
    expect(SessionNodeState.glyphTitleOf("background", true))
      .toBe("background work - previous result not seen")
  })

  it("says which kind of unseen it is, because an ending is not a finished turn", () =>
  {
    expect(SessionNodeState.glyphTitleOf("ended", true)).toBe("ended - not seen since it ended")
    expect(SessionNodeState.glyphTitleOf("lost", true)).toBe("lost - not seen since it was lost")
    expect(SessionNodeState.glyphTitleOf("idle", true))
      .toBe("idle - not seen since the turn finished")
  })

  it("throws on a glyph the ladder does not handle", () =>
  {
    expect(() => SessionNodeState.paintOf("nonsense" as SessionGlyph, false))
      .toThrow("Unknown session glyph")
  })

  /** The word alone cannot say what is happening to the worktree, nor why a merge stopped. */
  it("carries the merge reason into the merge word", () =>
  {
    expect(SessionNodeState.mergeTitleOf(undefined)).toBeNull()
    expect(SessionNodeState.mergeTitleOf({ phase: "main-merging", startedAt: 1 }))
      .toBe("Merging the worktree back to its base")
    expect(SessionNodeState.mergeTitleOf({ phase: "resolving", startedAt: 1 }))
      .toBe("Stopped on conflicts; a resolve session is settling them")
    expect(SessionNodeState.mergeTitleOf({ phase: "main-merging", startedAt: 1, failure: "the base moved" }))
      .toBe("the base moved")
  })

  describe("an SVN action", () =>
  {
    it("labels a running SVN worktree session Finish… because its Finish opens a dialog", () =>
    {
      expect(SessionNodeState.finalizeLabelOf("live", true)).toBe("Finish…")
      expect(SessionNodeState.finalizeLabelOf("live")).toBe("Finish")
      expect(SessionNodeState.finalizeLabelOf("ended", true)).toBe("Finish…")
    })

    it("titles the finish mark with the stage of the action, and a review with its place among the roots", () =>
    {
      const action = (stage: SessionSvnActionInfo["stage"], review: SessionSvnActionInfo["review"] = null): SessionSvnActionInfo =>
        ({ kind: "finish", stage, needs: null, needsKind: null, review, title: WorktreeWords.legacyActionTitle({ kind: "finish", stage, needs: null, needsKind: null, review }) })
      expect(SessionNodeState.finishTitleOf({ phase: "updating" }, action("checks"))).toBe("Running the project's checks")
      expect(SessionNodeState.finishTitleOf({ phase: "reviewing" }, action("reviewing", { index: 1, count: 2, scopeRoot: "C:/w/lib" })))
        .toBe("Waiting for the commit review 1 of 2: C:/w/lib")
      expect(SessionNodeState.finishTitleOf({ phase: "removing" }, action("recording"))).toBe("Writing how the Finish ended")
      expect(SessionNodeState.finishTitleOf({ phase: "updating" }, action("resolving"))).toBe("Claude resolves the conflicts of the update")
      expect(SessionNodeState.finishTitleOf({ phase: "updating" }, action("verifying"))).toBe("Checking the files the conflict resolver edited")
      expect(SessionNodeState.finishTitleOf(undefined, action("checks"))).toBe(null)
      expect(() => SessionNodeState.actionTitleOf(action("landing" as SessionSvnActionInfo["stage"]))).toThrow(/Unknown SVN action stage/)
    })

    it("names why an action waits, and nothing while it runs", () =>
    {
      expect(SessionNodeState.actionNeedsOf({ kind: "finish", stage: "checks", needs: "tests failed", needsKind: "check-failed", review: null }))
        .toBe("tests failed")
      expect(SessionNodeState.actionNeedsOf({ kind: "finish", stage: "checks", needs: null, needsKind: null, review: null })).toBe(null)
      expect(SessionNodeState.actionNeedsOf(undefined)).toBe(null)
    })
  })

  describe("a landed row", () =>
  {
    const landing = (behind: number | null, behindRoots?: { root: string; behind: number }[]): SessionInfo["retiredWorktree"] => ({
      worktreePath: "C:/w/.worktrees/016-fix",
      revisions: ["http://svn/repo:r52"],
      landing: { mainCopy: "C:/w", behind, newest: ["http://svn/repo:r52"], ...behindRoots === undefined ? {} : { behindRoots } },
    })

    it("offers Update main copy first on an ended row, where the library admitted it", () =>
    {
      expect(SessionNodeState.actionsOf({ life: "ended", admits: ["newBeside", "updateMain", "remove"] }, false))
        .toEqual(["updateMain", "remove"])
      expect(SessionNodeState.actionsOf({ life: "ended", admits: ["remove"] }, false)).toEqual(["remove"])
    })

    it("says how far the main copy is behind, unknown while it is unknown, and what brings the revisions in", () =>
    {
      expect(SessionNodeState.landingOf(landing(3))?.text).toBe("main copy 3 behind")
      expect(SessionNodeState.landingOf(landing(1))?.title)
        .toBe("The main copy C:/w does not hold r52 yet; it is 1 revision behind HEAD. Update main copy brings them in; "
          + "the row stays until you close it once the main copy holds them.")
      expect(SessionNodeState.landingOf(landing(null))?.text).toBe("main copy behind (unknown)")
      expect(SessionNodeState.landingOf({ worktreePath: "C:/w/.worktrees/013", revisions: [] })).toBeNull()
      expect(SessionNodeState.landingOf(undefined)).toBeNull()
    })

    it("names the external working copies that are behind, and the main copy root among them", () =>
    {
      const externals = landing(2, [{ root: "shared/ea", behind: 1 }, { root: "shared/eb", behind: 1 }])
      expect(SessionNodeState.landingOf(externals)?.text).toBe("main copy behind: shared/ea 1, shared/eb 1")
      expect(SessionNodeState.landingOf(externals)?.title)
        .toBe("The main copy C:/w does not hold r52 yet; it is 2 revisions behind HEAD (shared/ea 1, shared/eb 1). Update main copy brings them in; "
          + "the row stays until you close it once the main copy holds them.")
      expect(SessionNodeState.landingOf(landing(4, [{ root: ".", behind: 3 }, { root: "shared/ea", behind: 1 }]))?.text)
        .toBe("main copy behind: root 3, shared/ea 1")
      expect(SessionNodeState.landingOf(landing(3, [{ root: ".", behind: 3 }]))?.text).toBe("main copy 3 behind")
    })

    it("names the local state of the main copy that keeps the landing unproven instead of claiming an update brings it in", () =>
    {
      const summary = "docs/gone.txt is locally deleted in the main copy, and an update does not change that, so the landing cannot be proven. "
        + "Revert or commit the local delete in an SVN client. To accept it, choose Accept as landed; the worktree result stays."
      const blocked = landing(0)!
      blocked.landing = { ...blocked.landing!, local: { path: "docs/gone.txt", item: "deleted", summary } }
      expect(SessionNodeState.landingOf(blocked)).toEqual({
        text: "main copy: docs/gone.txt deleted",
        title: `The main copy C:/w does not show r52 as landed. ${summary}`,
      })
      const proven = landing(0)!
      proven.landing = { ...proven.landing!, provenAt: 1_000 }
      expect(SessionNodeState.landingOf(proven)).toEqual({
        text: "published r52",
        title: "Published r52; in the main copy C:/w. Choose Close when done.",
      })
    })

    it("draws an UPDATE by its stage, or why it waits, and leaves a Finish to the worktree marks", () =>
    {
      const update = (stage: SessionSvnActionInfo["stage"], needs: string | null = null): SessionSvnActionInfo =>
        ({ kind: "update-main", stage, needs, needsKind: needs === null ? null : "locked", review: null, title: WorktreeWords.legacyActionTitle({ kind: "update-main", stage, needs, needsKind: null, review: null }) })
      expect(SessionNodeState.mainUpdateOf(update("updating"))).toEqual({ waiting: false, title: "Updating the main copy" })
      expect(SessionNodeState.mainUpdateOf(update("main-update"))).toEqual({ waiting: true, title: "Update the main copy from Session actions" })
      expect(SessionNodeState.mainUpdateOf(update("diffing"))).toEqual({ waiting: false, title: "Showing the merge of the resolved files" })
      expect(SessionNodeState.mainUpdateOf(update("updating", "C:/w is locked"))).toEqual({ waiting: true, title: "C:/w is locked" })
      expect(SessionNodeState.mainUpdateOf({ kind: "finish", stage: "checks", needs: null, needsKind: null, review: null })).toBeNull()
      expect(SessionNodeState.mainUpdateOf(undefined)).toBeNull()
      expect(() => SessionNodeState.mainUpdateOf({ ...update("updating"), kind: "merge" as SessionSvnActionInfo["kind"] }))
        .toThrow(/Unknown SVN action kind/)
    })

    it("reads card.chip for actionsMarkOf and suppresses row primary buttons on jamat and agent cards (D12)", () =>
    {
      const checksCard: SessionInfo["actions"] = {
        sections: [{
          kind: "finish", workflowId: "w1", title: "Finish", badge: "checks failed", summary: "", open: true, rounds: [], actions: [],
          card: {
            state: "checks-failed", who: "you", title: "Checks failed", happened: "Check lint failed.", why: "Checks must pass.",
            primary: { id: "solve-with-agent", label: "Fix with helper", primary: true, localOnly: true },
            alternatives: [], more: [], chip: { who: "you", state: "checks failed", primary: "Fix with helper" },
          },
        }],
      }
      expect(SessionNodeState.actionsMarkOf(checksCard)).toEqual({
        text: "YOU · checks failed",
        title: "Checks failed: Check lint failed.",
        waiting: true,
        who: "you",
        primary: "Fix with helper",
      })
      expect(SessionNodeState.primaryWorkflowActionOf(checksCard)?.action.label).toBe("Fix with helper")

      const syncingCard: SessionInfo["actions"] = {
        sections: [{
          kind: "finish", workflowId: "w2", title: "Finish", badge: "syncing", summary: "", open: true, rounds: [], actions: [],
          card: {
            state: "syncing", who: "jamat", title: "Syncing with HEAD", happened: "Bringing in 2 revisions.", why: "Checks run next.",
            primary: null, alternatives: [], more: [], chip: { who: "jamat", state: "syncing" },
          },
        }],
      }
      expect(SessionNodeState.actionsMarkOf(syncingCard)).toMatchObject({ text: "JAMAT · syncing", waiting: false, who: "jamat" })
      expect(SessionNodeState.primaryWorkflowActionOf(syncingCard)).toBeNull()

      const legacyNoCard: SessionInfo["actions"] = {
        sections: [{
          kind: "git-finish", workflowId: "g1", title: "Finish", badge: "waits", summary: "Review", open: true, actions: [],
          rounds: [{ title: "Finish", steps: [{ key: "1", title: "Review", detail: "", state: "waits", startedAt: null, endedAt: null, target: { kind: "none" } }] }],
        }],
      }
      expect(SessionNodeState.actionsMarkOf(legacyNoCard)).toEqual({ text: "ready", title: "waits: Review", waiting: true })
    })
  })
})
