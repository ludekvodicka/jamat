import { afterEach, describe, expect, it, vi } from "vitest"

import type { TabControlCommand } from "../../shared/tabControl"
import { PanelKeysConst } from "../../shared/tabTransfer"
import { PanelSplitParams } from "../widgets/tabs/panelSplit"
import { PanelSidebarParams } from "../widgets/tabs/panelSidebar"
import type { TabsController } from "../widgets/tabs/tabsController"
import { UnsavedEditsRegistry } from "../fileViewer/unsavedEditsRegistry"
import { WorkspacePanels } from "./workspacePanels"

class WorkspacePanelsTestController
{
  readonly panelId = "terminal:{\"sessionId\":\"session-one\"}"
  key: string | null = PanelKeysConst.terminal
  params: Record<string, unknown> = { sessionId: "session-one" }
  writes = 0
  readonly hidden: string[] = []
  readonly activated: string[] = []
  readonly focused: string[] = []
  activatePanel(id: string): boolean { this.activated.push(id); return true }
  focusPanelContent(id: string, target: "primary" | "content" = "content"): void { this.focused.push(target === "content" ? id : `${target}:${id}`) }

  activePanelId(): string | null
  {
    return this.key === null ? null : this.panelId
  }

  keyOf(panelId: string): string | null
  {
    return panelId === this.panelId ? this.key : null
  }

  transferPayload(): { params: Record<string, unknown> }
  {
    return { params: this.params }
  }

  applyPanelParameters(
    panelId: string,
    merge: (params: Record<string, unknown>) => Record<string, unknown>,
  ): boolean
  {
    if (panelId !== this.panelId)
      return false
    const current = { ...this.params }
    const next = merge(current)
    if (next !== current)
    {
      this.params = next
      this.writes += 1
    }
    return true
  }

  hidePanel(panelId: string): Promise<void>
  {
    if (panelId !== this.panelId)
      return Promise.resolve()
    this.hidden.push(panelId)
    this.key = null
return Promise.resolve()
  }

  asController(): TabsController
  {
    return this as unknown as TabsController
  }
}

describe("app-client-ui/renderer/shell/workspacePanels", () =>
{
  it.each([false, true])("opens or focuses the fixed snap-in panel, existing: %s", async (existing) =>
  {
    const openPanel = vi.fn(() => Promise.resolve({ kind: "opened", panelId: "snapin:review-todos" }))
    const activatePanel = vi.fn()
    const controller = { keyOf: () => existing ? PanelKeysConst.snapin : null, openPanel, activatePanel } as unknown as TabsController
    expect(await WorkspacePanels.tabControlResult(controller, { kind: "open-snapin", requestId: "r", panelId: "snapin:review-todos", snapinKind: "review-todos", title: "Review todos" }))
      .toEqual({ kind: "snapin-opened", panelId: "snapin:review-todos" })
    if (existing) { expect(activatePanel).toHaveBeenCalledWith("snapin:review-todos"); expect(openPanel).not.toHaveBeenCalled() }
    else expect(openPanel).toHaveBeenCalledWith(PanelKeysConst.snapin, "Review todos", { kind: "review-todos" }, "snapin:review-todos")
  })

  it("opens a scoped snap-in tab with its scope in the panel params", async () =>
  {
    const openPanel = vi.fn(() => Promise.resolve({ kind: "opened", panelId: "snapin:review-todos:p1" }))
    const controller = { keyOf: () => null, openPanel, activatePanel: vi.fn() } as unknown as TabsController
    expect(await WorkspacePanels.tabControlResult(controller, { kind: "open-snapin", requestId: "r", panelId: "snapin:review-todos:p1",
      snapinKind: "review-todos", title: "Project todos", scope: "p1" })).toEqual({ kind: "snapin-opened", panelId: "snapin:review-todos:p1" })
    expect(openPanel).toHaveBeenCalledWith(PanelKeysConst.snapin, "Project todos", { kind: "review-todos", scope: "p1" }, "snapin:review-todos:p1")
  })

  it("throws for an unknown tab control command", async () =>
  {
    await expect(WorkspacePanels.tabControlResult({} as TabsController, { kind: "future" } as unknown as TabControlCommand)).rejects.toThrow("Unknown tab control command")
  })
  it("collects every open terminal task item, including inactive items, but excludes file history and other panels", () =>
  {
    const task = (sessionId: string, runId: string) => ({ kind: "task" as const,
      key: `task:${sessionId}:script:${runId}`, title: runId, sessionId, task: { kind: "script" as const, runId } })
    const active = task("one", "active")
    const inactive = task("one", "inactive")
    const background = task("two", "background")
    const history = task("one", "history")
    const params = (items: ReturnType<typeof task>[]) => ({ split: {
      ...PanelSplitParams.default(), items, active: items[0]?.key ?? null, history: [history],
    } })
    const controller = { openPanels: () => [
      { key: PanelKeysConst.terminal, params: params([active, inactive]) },
      { key: PanelKeysConst.terminal, params: params([background]) },
      { key: PanelKeysConst.fileViewer, params: params([task("other", "unrelated")]) },
    ] } as unknown as TabsController
    expect([...WorkspacePanels.openTaskKeys(controller)]).toEqual([active.key, inactive.key, background.key])
  })

  it("collects only local sessions whose Session actions split item is active in a terminal panel", () =>
  {
    const activeWorkflow = PanelSplitParams.workflowItemOf("s-active")
    const inactiveWorkflow = PanelSplitParams.workflowItemOf("s-inactive")
    const remoteWorkflow = PanelSplitParams.workflowItemOf("s-remote", { kind: "remote", remoteEndpointId: "ep-1", sessionId: "s-remote" })
    const file = WorkspacePanelsTest.item("one")
    const controller = { openPanels: () => [
      { key: PanelKeysConst.terminal, params: { split: { ...PanelSplitParams.default(), items: [activeWorkflow, file], active: activeWorkflow.key } } },
      { key: PanelKeysConst.terminal, params: { split: { ...PanelSplitParams.default(), items: [inactiveWorkflow, file], active: file.key } } },
      { key: PanelKeysConst.terminal, params: { split: { ...PanelSplitParams.default(), items: [remoteWorkflow], active: remoteWorkflow.key } } },
      { key: PanelKeysConst.fileViewer, params: { split: { ...PanelSplitParams.default(), items: [PanelSplitParams.workflowItemOf("s-other")], active: "workflow:s-other" } } },
    ] } as unknown as TabsController
    expect([...WorkspacePanels.openWorkflowSessionIds(controller)]).toEqual(["s-active"])
  })

  it("offers Escape only for a full file viewer or the active file, task, todo or draft view in a terminal split", () =>
  {
    const controller = new WorkspacePanelsTestController()
    const file = WorkspacePanelsTest.item("one")
    const commit = { kind: "commit" as const, key: "commit", title: "Commit", vcs: "svn" as const, scopeRoot: "Q:/app" }
    const shell = { kind: "task" as const, key: "task:session-one:shell:b1", title: "$ ping", sessionId: "session-one",
      task: { kind: "shell" as const, shellId: "b1" } }
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.default(), items: [file, commit, shell], active: file.key,
    })
    expect(WorkspacePanels.hasActiveViewer(controller.asController())).toBe(true)
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.of(controller.params), active: shell.key,
    })
    expect(WorkspacePanels.hasActiveViewer(controller.asController())).toBe(true)
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.of(controller.params), active: commit.key,
    })
    expect(WorkspacePanels.hasActiveViewer(controller.asController())).toBe(false)
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.of(controller.params), items: [file, commit, shell, PanelSplitParams.todosItemOf("session-one")], active: "todos:session-one",
    })
    expect(WorkspacePanels.hasActiveViewer(controller.asController())).toBe(true)
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.of(controller.params), items: [file, PanelSplitParams.draftItemOf("session-one")], active: "draft:session-one",
    })
    expect(WorkspacePanels.hasActiveViewer(controller.asController())).toBe(true)
    controller.params = {}
    expect(WorkspacePanels.hasActiveViewer(controller.asController())).toBe(false)
    controller.key = PanelKeysConst.fileViewer
    expect(WorkspacePanels.hasActiveViewer(controller.asController())).toBe(true)
    for (const key of [null, PanelKeysConst.welcome, PanelKeysConst.directoryViewer])
    {
      controller.key = key
      expect(WorkspacePanels.hasActiveViewer(controller.asController())).toBe(false)
    }
  })

  it("puts the caret where the person types after rendering only for a focus with caret", async () =>
  {
    const c = new WorkspacePanelsTestController()
    expect(await WorkspacePanels.tabControlResult(c.asController(), { kind: "focus-panel", requestId: "plain", panelId: c.panelId }))
      .toEqual({ kind: "focused", panelId: c.panelId })
    expect(await WorkspacePanels.tabControlResult(c.asController(), { kind: "focus-panel", requestId: "caret", panelId: c.panelId, caret: true }))
      .toEqual({ kind: "focused", panelId: c.panelId })
    expect(c.activated).toEqual([c.panelId, c.panelId])
    await vi.waitFor(() => expect(c.focused).toEqual([`primary:${c.panelId}`]))
  })

  it("focuses the selected commit after rendering only for an activating open", async () =>
  {
    const c = new WorkspacePanelsTestController()
    const command: Extract<TabControlCommand, { kind: "open-commit" }> = { kind: "open-commit", requestId: "open", panelId: c.panelId,
      vcs: "svn", scopeRoot: "Q:/app", title: "Commit SVN", messageApplied: true, activate: false }
    await WorkspacePanels.tabControlResult(c.asController(), command)
    expect(c.activated).toEqual([])
    expect(c.focused).toEqual([])
    await WorkspacePanels.tabControlResult(c.asController(), { ...command, activate: true })
    expect(c.activated).toEqual([c.panelId])
    await vi.waitFor(() => expect(c.focused).toEqual([c.panelId]))
    expect(PanelSplitParams.of(c.params).active).toBe(PanelSplitParams.commitKeyOf("svn", "Q:/app"))
  })

  it("persists different file selections as separate commits beside the directory review", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    const command: Extract<TabControlCommand, { kind: "open-commit" }> = { kind: "open-commit", requestId: "commit", panelId: controller.panelId,
      vcs: "svn", scopeRoot: "Q:/app", title: "Commit SVN", messageApplied: true }
    for (const paths of [undefined, ["Q:/app/one.txt"], ["Q:/app/two.txt"]])
      await WorkspacePanels.tabControlResult(controller.asController(), { ...command, paths })
    const items = PanelSplitParams.of(JSON.parse(JSON.stringify(controller.params))).items
    expect(items).toHaveLength(3)
    expect(items[1]).toMatchObject({ paths: ["Q:/app/one.txt"], key: PanelSplitParams.commitKeyOf("svn", "Q:/app", ["Q:/app/one.txt"]) })
    expect(items[2]).toMatchObject({ paths: ["Q:/app/two.txt"] })
  })

  it("keeps the current commit or diff visible when another review arrives in the background", async () =>
  {
    const c = new WorkspacePanelsTestController()
    const command: Extract<TabControlCommand, { kind: "open-commit" }> = { kind: "open-commit", requestId: "open", panelId: c.panelId,
      vcs: "svn", scopeRoot: "Q:/app/first", title: "Commit SVN", messageApplied: true, activate: false }
    await WorkspacePanels.tabControlResult(c.asController(), command)
    const first = PanelSplitParams.of(c.params)
    await WorkspacePanels.tabControlResult(c.asController(), { ...command, scopeRoot: "Q:/app/second" })
    expect(PanelSplitParams.of(c.params)).toMatchObject({ active: first.active, history: first.history })
    expect(PanelSplitParams.of(c.params).items).toHaveLength(2)

    await WorkspacePanels.tabControlResult(c.asController(), WorkspacePanelsTest.command())
    const diff = PanelSplitParams.of(c.params)
    await WorkspacePanels.tabControlResult(c.asController(), { ...command, scopeRoot: "Q:/app/third" })
    expect(PanelSplitParams.of(c.params)).toMatchObject({ active: diff.active, history: diff.history, preview: diff.preview })
    expect(c.activated).toEqual([])

    await WorkspacePanels.tabControlResult(c.asController(), { ...command, scopeRoot: "Q:/app/second", activate: true })
    expect(PanelSplitParams.of(c.params).active).toBe(PanelSplitParams.commitKeyOf("svn", "Q:/app/second"))
    expect(PanelSplitParams.of(c.params).items).toHaveLength(4)
  })

  it("does not recreate a queued commit closed before its activation reaches the renderer", async () =>
  {
    const c = new WorkspacePanelsTestController()
    const command: Extract<TabControlCommand, { kind: "open-commit" }> = { kind: "open-commit", requestId: "open", panelId: c.panelId,
      vcs: "svn", scopeRoot: "Q:/app", title: "Commit SVN", messageApplied: false }
    await WorkspacePanels.tabControlResult(c.asController(), { ...command, activate: false })
    expect(await WorkspacePanels.tabControlResult(c.asController(), { ...command, activate: true, existingOnly: true }))
      .toMatchObject({ kind: "commit-opened" })
    const state = PanelSplitParams.of(c.params)
    c.params = PanelSplitParams.merged(c.params, PanelSplitParams.closed(state, state.active!))
    const closed = structuredClone(c.params)
    expect(await WorkspacePanels.tabControlResult(c.asController(), { ...command, activate: true, existingOnly: true }))
      .toEqual({ kind: "failed", detail: "The commit dialog is no longer open" })
    expect(c.params).toEqual(closed)
    expect(c.activated).toHaveLength(1)
  })
  it("brings forward a review the shared opens put in under its draft id", async () =>
  {
    const c = new WorkspacePanelsTestController()
    const shared = { kind: "commit" as const, key: "draft-1", reviewId: "draft-1", openId: "open-1", title: "Commit SVN", vcs: "svn" as const, scopeRoot: "Q:/app" }
    const file = WorkspacePanelsTest.item("one")
    c.params = PanelSplitParams.merged(c.params, { ...PanelSplitParams.default(), items: [shared, file], active: file.key })
    const command: Extract<TabControlCommand, { kind: "open-commit" }> = { kind: "open-commit", requestId: "show", panelId: c.panelId,
      reviewId: "draft-1", vcs: "svn", scopeRoot: "Q:/app", paths: ["Q:/app/a.txt"], title: "Commit SVN", messageApplied: false }
    expect(await WorkspacePanels.tabControlResult(c.asController(), { ...command, activate: false })).toMatchObject({ kind: "commit-opened" })
    expect(PanelSplitParams.of(c.params).active).toBe(file.key)
    expect(await WorkspacePanels.tabControlResult(c.asController(), { ...command, activate: true, existingOnly: true }))
      .toEqual({ kind: "commit-opened", panelId: c.panelId })
    expect(PanelSplitParams.of(c.params)).toMatchObject({ active: "draft-1", items: [shared, file] })
    expect(c.activated).toEqual([c.panelId])
  })
  it("puts an agent review in front of its split without activating the tab", async () =>
  {
    const c = new WorkspacePanelsTestController()
    const shared = { kind: "commit" as const, key: "draft-1", reviewId: "draft-1", openId: "open-1", title: "Commit SVN", vcs: "svn" as const, scopeRoot: "Q:/app" }
    const file = WorkspacePanelsTest.item("one")
    c.params = PanelSplitParams.merged(c.params, { ...PanelSplitParams.default(), items: [shared, file], active: file.key })
    const command: Extract<TabControlCommand, { kind: "open-commit" }> = { kind: "open-commit", requestId: "open", panelId: c.panelId,
      vcs: "svn", scopeRoot: "Q:/app/new", title: "Commit SVN", messageApplied: true, activate: false, splitFront: true }
    expect(await WorkspacePanels.tabControlResult(c.asController(), command)).toEqual({ kind: "commit-opened", panelId: c.panelId })
    expect(PanelSplitParams.of(c.params).active).toBe(PanelSplitParams.commitKeyOf("svn", "Q:/app/new"))
    await WorkspacePanels.tabControlResult(c.asController(), { ...command, reviewId: "draft-1", scopeRoot: "Q:/app" })
    expect(PanelSplitParams.of(c.params).active).toBe("draft-1")
    expect(c.activated).toEqual([])
  })
  it("replaces a finished review in place when a fresh review opens for the same scope and selection", async () =>
  {
    const c = new WorkspacePanelsTestController()
    const command: Extract<TabControlCommand, { kind: "open-commit" }> = { kind: "open-commit", requestId: "open", panelId: c.panelId,
      reviewId: "draft-1", vcs: "svn", scopeRoot: "Q:/app", paths: ["Q:/app/a.txt"], title: "Commit SVN", messageApplied: true, activate: false, splitFront: true }
    await WorkspacePanels.tabControlResult(c.asController(), command)
    const key = PanelSplitParams.commitKeyOf("svn", "Q:/app", ["Q:/app/a.txt"])
    expect(PanelSplitParams.of(c.params).items).toEqual([expect.objectContaining({ kind: "commit", key, reviewId: "draft-1" })])

    await WorkspacePanels.tabControlResult(c.asController(), { ...command, requestId: "open-2", reviewId: "draft-2" })
    expect(PanelSplitParams.of(c.params)).toMatchObject({ active: key, items: [expect.objectContaining({ kind: "commit", key, reviewId: "draft-2" })] })

    await WorkspacePanels.tabControlResult(c.asController(), { ...command, requestId: "open-3", reviewId: "draft-3", splitFront: undefined })
    expect(PanelSplitParams.of(c.params)).toMatchObject({ active: key, items: [expect.objectContaining({ kind: "commit", key, reviewId: "draft-3" })] })
  })
  it("adds a permanent commit to the terminal split with no count limit", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    const command: Extract<TabControlCommand, { kind: "open-commit" }> = { kind: "open-commit", requestId: "commit", panelId: controller.panelId,
      vcs: "svn", scopeRoot: "Q:/app", title: "Commit SVN", messageApplied: true }
    for (let i = 0; i < 8; i++) expect(await WorkspacePanels.tabControlResult(controller.asController(), { ...command, scopeRoot: `Q:/app/${i}` }))
      .toEqual({ kind: "commit-opened", panelId: controller.panelId })
    expect(await WorkspacePanels.tabControlResult(controller.asController(), command))
      .toEqual({ kind: "commit-opened", panelId: controller.panelId })
    expect(PanelSplitParams.of(controller.params).items).toHaveLength(9)
    expect(PanelSplitParams.of(controller.params).preview).toBeNull()
    controller.key = "fileViewer"
    expect(await WorkspacePanels.tabControlResult(controller.asController(), command)).toMatchObject({ kind: "failed", detail: expect.stringContaining("Not a terminal panel") as unknown })
  })
  it("opens a task view in the terminal split, brings the tab forward, and takes a ninth one", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    const command = (subagentId: string): Extract<TabControlCommand, { kind: "open-task" }> => ({
      kind: "open-task", requestId: `task-${subagentId}`, panelId: controller.panelId,
      item: { key: `task:session-one:subagent:${subagentId}`, title: `Explore: ${subagentId}`, sessionId: "session-one",
        task: { kind: "subagent", subagentId } },
    })

    expect(await WorkspacePanels.tabControlResult(controller.asController(), command("a0")))
      .toEqual({ kind: "task-opened", panelId: controller.panelId })
    expect(PanelSplitParams.of(controller.params)).toMatchObject({ active: "task:session-one:subagent:a0", preview: null,
      items: [{ kind: "task", title: "Explore: a0", task: { kind: "subagent", subagentId: "a0" } }] })
    expect(controller.activated).toEqual([controller.panelId])

    for (let i = 1; i < 8; i++) await WorkspacePanels.tabControlResult(controller.asController(), command(`a${i}`))
    expect(await WorkspacePanels.tabControlResult(controller.asController(), command("ninth")))
      .toEqual({ kind: "task-opened", panelId: controller.panelId })
    expect(PanelSplitParams.of(controller.params).items).toHaveLength(9)
  })

  it("writes a proven source into the existing terminal panel split", async () =>
  {
    const controller = new WorkspacePanelsTestController()

    expect(await WorkspacePanels.tabControlResult(
      controller.asController(),
      WorkspacePanelsTest.command(),
    )).toEqual({ kind: "file-opened", panelId: controller.panelId })
    expect(PanelSplitParams.of(controller.params)).toMatchObject({
      active: "document-report",
      preview: "document-report",
      items: [{
        key: "document-report",
        title: "report.md",
        source: {
          kind: "workspace",
          sessionId: "session-one",
          path: "Q:\\Apps\\Project\\reports\\report.md",
        },
      }],
    })
    expect(JSON.stringify(controller.params)).not.toContain("documentId")
    expect(controller.writes).toBe(1)
  })

  it("fails closed when the exact panel is not a terminal", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    controller.key = PanelKeysConst.fileViewer

    expect(await WorkspacePanels.tabControlResult(
      controller.asController(),
      WorkspacePanelsTest.command(),
    )).toEqual({
      kind: "failed",
      detail: `Not a terminal panel: ${controller.panelId}`,
    })
    expect(controller.writes).toBe(0)
  })

  it("adds a ninth file beside eight kept ones", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    const items = Array.from({ length: 8 }, (_, index) => ({
      kind: "file" as const,
      key: `document-${index}`,
      title: `file-${index}.md`,
      source: {
        kind: "workspace" as const,
        sessionId: "session-one",
        path: `Q:\\Apps\\Project\\file-${index}.md`,
      },
    }))
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.default(),
      ratio: 0.5,
      active: items[0]?.key ?? null,
      preview: null,
      items,
    })

    expect(await WorkspacePanels.tabControlResult(
      controller.asController(),
      WorkspacePanelsTest.command(),
    )).toEqual({ kind: "file-opened", panelId: controller.panelId })
    expect(PanelSplitParams.of(controller.params)).toMatchObject({ active: "document-report", preview: "document-report" })
    expect(PanelSplitParams.of(controller.params).items).toHaveLength(9)
  })

  it("closes active split files before it closes the terminal panel", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    const first = WorkspacePanelsTest.item("one")
    const second = WorkspacePanelsTest.item("two")
    const items = [first, second]
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.default(),
      ratio: 0.6,
      active: second.key,
      preview: null,
      items,
    })

    await WorkspacePanels.closeActive(controller.asController())
    expect(PanelSplitParams.of(controller.params)).toMatchObject({
      ratio: 0.6,
      active: first.key,
      items: [first],
    })
    expect(controller.hidden).toEqual([])

    await WorkspacePanels.closeActive(controller.asController())
    expect(PanelSplitParams.of(controller.params)).toMatchObject({
      ratio: 0.6,
      active: null,
      items: [],
    })
    expect(controller.hidden).toEqual([])

    await WorkspacePanels.closeActive(controller.asController())
    expect(controller.hidden).toEqual([controller.panelId])
    expect(controller.writes).toBe(2)
  })

  it("closes the whole terminal panel when the active split file is pinned", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    const loose = WorkspacePanelsTest.item("loose")
    const pinned = { ...WorkspacePanelsTest.item("pinned"), pinned: true as const }
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.default(),
      active: pinned.key,
      items: [loose, pinned],
    })
    const before = structuredClone(controller.params)

    await WorkspacePanels.closeActive(controller.asController())
    expect(controller.hidden).toEqual([controller.panelId])
    expect(controller.params).toEqual(before)
  })

  it("refuses programmatic close-panel immediately when the panel has unsaved edits", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    const registry = new UnsavedEditsRegistry()
    registry.register("edit-1", {
      panelId: controller.panelId,
      documentKey: "document-one",
      title: "one.md",
      save: () => Promise.resolve(true),
    })

    const result = await WorkspacePanels.tabControlResult(
      controller.asController(),
      { kind: "close-panel", requestId: "req-close", panelId: controller.panelId },
      registry,
    )

    expect(result).toEqual({ kind: "failed", detail: "The tab has unsaved changes" })
    expect(controller.hidden).toEqual([])
  })

  it("inserts programmatic open-file and open-task behind a dirty active split item", async () =>
  {
    const controller = new WorkspacePanelsTestController()
    const editing = WorkspacePanelsTest.item("editing")
    controller.params = PanelSplitParams.merged(controller.params, {
      ...PanelSplitParams.default(),
      active: editing.key,
      preview: null,
      items: [editing],
    })
    const registry = new UnsavedEditsRegistry()
    registry.register("edit-1", {
      panelId: controller.panelId,
      documentKey: editing.key,
      title: "editing.md",
      save: () => Promise.resolve(true),
    })

    const fileResult = await WorkspacePanels.tabControlResult(
      controller.asController(),
      WorkspacePanelsTest.command(),
      registry,
    )
    expect(fileResult).toEqual({ kind: "file-opened", panelId: controller.panelId })
    expect(PanelSplitParams.of(controller.params)).toMatchObject({
      active: editing.key,
      items: [editing, { key: "document-report" }],
    })

    const taskResult = await WorkspacePanels.tabControlResult(
      controller.asController(),
      {
        kind: "open-task",
        requestId: "req-task",
        panelId: controller.panelId,
        item: {
          key: "task:session-one:subagent:a0",
          title: "Explore: a0",
          sessionId: "session-one",
          task: { kind: "subagent", subagentId: "a0" },
        },
      },
      registry,
    )
    expect(taskResult).toEqual({ kind: "task-opened", panelId: controller.panelId })
    expect(PanelSplitParams.of(controller.params)).toMatchObject({
      active: editing.key,
    })
    expect(PanelSplitParams.of(controller.params).items.map((item) => item.key)).toEqual([
      editing.key,
      "document-report",
      "task:session-one:subagent:a0",
    ])
    expect(controller.activated).toEqual([])
  })
})

class WorkspacePanelsTest
{
  static item(name: string)
  {
    return {
      kind: "file" as const,
      key: `document-${name}`,
      title: `${name}.md`,
      source: {
        kind: "workspace" as const,
        sessionId: "session-one",
        path: `Q:\\Apps\\Project\\${name}.md`,
      },
    }
  }

  static command(): Extract<TabControlCommand, { kind: "open-file" }>
  {
    return {
      kind: "open-file",
      requestId: "request-file",
      panelId: "terminal:{\"sessionId\":\"session-one\"}",
      source: {
        kind: "workspace",
        sessionId: "session-one",
        path: "Q:\\Apps\\Project\\reports\\report.md",
      },
      documentKey: "document-report",
      title: "report.md",
    }
  }
}

describe("Session actions panel routing", () =>
{
  afterEach(() => vi.unstubAllGlobals())

  const target = { kind: "remote", remoteEndpointId: "peer", sessionId: "session" } as const

  it("forwards opening the split to the main broker when another window owns the terminal", async () =>
  {
    const openSessionActions = vi.fn(() => Promise.resolve({ ok: true, value: undefined }))
    const openSharedItem = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: {} } }))
    const closeView = vi.fn(() => Promise.resolve({ ok: true, value: undefined }))
    vi.stubGlobal("appClient", { tabs: { openSessionActions }, remote: { openSharedItem, closeView,
      openView: () => Promise.resolve({ ok: true, value: { ok: true, value: { viewId: "view" } } }) } })
    const controller = {
      openPanel: () => Promise.resolve({ kind: "focusedExisting", panelId: "remote", windowId: "holder" }),
      applyPanelParameters: () => false,
    } as unknown as TabsController
    await WorkspacePanels.openSessionActions(controller, target, "Remote")
    expect(openSessionActions).toHaveBeenCalledWith(target)
    expect(openSharedItem).toHaveBeenCalledExactlyOnceWith(target.remoteEndpointId, "view", { openId: expect.any(String) as unknown, item: { kind: "workflow" } })
    expect(closeView).toHaveBeenCalledOnce()
  })

  it.each(["local", "remote"] as const)("publishes an intentional %s Session actions open once and never republishes a projected command", async (kind) =>
  {
    const chosen = kind === "remote" ? target : { kind: "local" as const, sessionId: "session" }
    const openSharedItem = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: {} } }))
    const closeView = vi.fn(() => Promise.resolve({ ok: true, value: undefined }))
    vi.stubGlobal("appClient", { tabs: { openSharedItem }, remote: { openSharedItem, closeView,
      openView: () => Promise.resolve({ ok: true, value: { ok: true, value: { viewId: "view" } } }) } })
    let params: Record<string, unknown> = kind === "remote" ? { target: chosen } : { sessionId: "session" }
    const controller = { openPanel: () => Promise.resolve({ kind: "opened", panelId: "panel" }), keyOf: () => "terminal",
      focusPanelContent: vi.fn(), activatePanel: vi.fn(),
      applyPanelParameters: (_id: string, merge: (value: Record<string, unknown>) => Record<string, unknown>) => { params = merge(params); return true },
    } as unknown as TabsController
    await WorkspacePanels.openSessionActions(controller, chosen, "Session")
    expect(openSharedItem).toHaveBeenCalledOnce()
    expect(PanelSplitParams.of(params).items).toHaveLength(1)
    await WorkspacePanels.tabControlResult(controller, { kind: "open-workflow", requestId: "projected", panelId: "panel", sessionId: "session", target: chosen })
    expect(openSharedItem).toHaveBeenCalledOnce()
    expect(closeView).toHaveBeenCalledTimes(kind === "remote" ? 1 : 0)
  })

  it("forwards a remote task to its owner and shares once only after acknowledgement", async () =>
  {
    const task = { kind: "shell", shellId: "same" } as const
    const openSessionTask = vi.fn(() => Promise.resolve({ ok: true, value: undefined }))
    const openSharedItem = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: {} } }))
    const closeView = vi.fn(() => Promise.resolve({ ok: true, value: undefined }))
    vi.stubGlobal("appClient", { tabs: { openSessionTask }, remote: { openSharedItem, closeView,
      openView: () => Promise.resolve({ ok: true, value: { ok: true, value: { viewId: "view" } } }) } })
    const controller = { openPanel: () => Promise.resolve({ kind: "focusedExisting", panelId: "remote", windowId: "holder" }),
      keyOf: () => null } as unknown as TabsController
    await WorkspacePanels.openTask(controller, target, task, "Shell")
    expect(openSessionTask).toHaveBeenCalledExactlyOnceWith(target, task, "Shell")
    expect(openSharedItem).toHaveBeenCalledExactlyOnceWith(target.remoteEndpointId, "view", { openId: expect.any(String) as unknown, item: { kind: "task", task } })
    expect(closeView).toHaveBeenCalledOnce()
  })

  it("opens the todo list in a local tab and refuses a remote or foreign one", async () =>
  {
    let params: Record<string, unknown> = { sessionId: "session" }
    const activatePanel = vi.fn()
    const controller = {
      keyOf: () => "terminal", activatePanel, focusPanelContent: vi.fn(),
      applyPanelParameters: (_id: string, merge: (value: Record<string, unknown>) => Record<string, unknown>) =>
      {
        params = merge(params)
        return true
      },
    } as unknown as TabsController
    const command = { kind: "open-todos", requestId: "one", panelId: "panel", sessionId: "session", view: "split" } as const
    expect(await WorkspacePanels.tabControlResult(controller, command)).toEqual({ kind: "todos-opened", panelId: "panel" })
    expect(PanelSplitParams.of(params).items).toEqual([PanelSplitParams.todosItemOf("session")])
    expect(PanelSidebarParams.of(params).visible).toBe(false)
    expect(await WorkspacePanels.tabControlResult(controller, { ...command, view: "sidebar" })).toEqual({ kind: "todos-opened", panelId: "panel" })
    expect(PanelSidebarParams.of(params)).toMatchObject({ visible: true, activeView: "todos" })
    expect(await WorkspacePanels.tabControlResult(controller, { ...command, sessionId: "other" }))
      .toEqual({ kind: "failed", detail: "The session terminal target has changed" })
    params = { target }
    expect(await WorkspacePanels.tabControlResult(controller, command)).toMatchObject({ kind: "failed" })
    expect(activatePanel).toHaveBeenCalledTimes(2)
  })

  it("opens processes in a local tab, focuses it again without duplicating, excludes it from openTaskKeys, and refuses foreign or remote tabs", async () =>
  {
    let params: Record<string, unknown> = { sessionId: "session" }
    const activatePanel = vi.fn()
    const controller = {
      keyOf: () => "terminal", activatePanel, focusPanelContent: vi.fn(),
      openPanels: () => [{ panelId: "panel", key: "terminal", title: "Session", params }],
      applyPanelParameters: (_id: string, merge: (value: Record<string, unknown>) => Record<string, unknown>) =>
      {
        params = merge(params)
        return true
      },
    } as unknown as TabsController
    const command = { kind: "open-processes", requestId: "one", panelId: "panel", sessionId: "session" } as const
    expect(await WorkspacePanels.tabControlResult(controller, command)).toEqual({ kind: "processes-opened", panelId: "panel" })
    expect(PanelSplitParams.of(params).items).toEqual([PanelSplitParams.processesItemOf("session")])
    expect([...WorkspacePanels.openTaskKeys(controller)]).toEqual([])
    expect(await WorkspacePanels.tabControlResult(controller, command)).toEqual({ kind: "processes-opened", panelId: "panel" })
    expect(PanelSplitParams.of(params).items).toEqual([PanelSplitParams.processesItemOf("session")])
    expect(await WorkspacePanels.tabControlResult(controller, { ...command, sessionId: "other" }))
      .toEqual({ kind: "failed", detail: "The session terminal target has changed" })
    params = { target }
    expect(await WorkspacePanels.tabControlResult(controller, command)).toMatchObject({ kind: "failed" })
    expect(activatePanel).toHaveBeenCalledTimes(2)
  })

  it("opens the qualified workflow in the owning window and refuses a foreign target", async () =>
  {
    let params: Record<string, unknown> = { target }
    const activatePanel = vi.fn()
    const controller = {
      keyOf: () => "terminal", activatePanel, focusPanelContent: vi.fn(),
      applyPanelParameters: (_id: string, merge: (value: Record<string, unknown>) => Record<string, unknown>) =>
      {
        params = merge(params)
        return true
      },
    } as unknown as TabsController
    const command = { kind: "open-workflow", requestId: "one", panelId: "remote", sessionId: "session", target } as const
    expect(await WorkspacePanels.tabControlResult(controller, command)).toEqual({ kind: "workflow-opened", panelId: "remote" })
    expect(PanelSplitParams.of(params).items).toEqual([PanelSplitParams.workflowItemOf("session", target)])
    expect(await WorkspacePanels.tabControlResult(controller, { ...command, target: { ...target, remoteEndpointId: "foreign" } }))
      .toEqual({ kind: "failed", detail: "The session terminal target has changed" })
    expect(activatePanel).toHaveBeenCalledTimes(1)
  })
})

describe("Prompt draft", () =>
{
  async function frame(): Promise<void>
  {
    await new Promise((resolve) => requestAnimationFrame(resolve))
  }

  it("opens the draft beside the local terminal in front with the caret in it, and brings a held draft forward", async () =>
  {
    const c = new WorkspacePanelsTestController()
    expect(WorkspacePanels.openPromptDraft(c.asController())).toBeNull()
    expect(PanelSplitParams.of(c.params)).toMatchObject({ active: "draft:session-one", items: [PanelSplitParams.draftItemOf("session-one")] })
    await frame()
    expect(c.focused).toEqual([c.panelId])

    const file = WorkspacePanelsTest.item("one")
    c.params = PanelSplitParams.merged(c.params, { ...PanelSplitParams.of(c.params), items: [PanelSplitParams.draftItemOf("session-one"), file], active: file.key })
    expect(WorkspacePanels.openPromptDraft(c.asController())).toBeNull()
    expect(PanelSplitParams.of(c.params).active).toBe("draft:session-one")
    expect(PanelSplitParams.of(c.params).items).toHaveLength(2)
    await frame()
    expect(c.focused).toEqual([c.panelId, c.panelId])
  })

  it("refuses without a local terminal in front", () =>
  {
    const c = new WorkspacePanelsTestController()
    c.key = null
    expect(WorkspacePanels.openPromptDraft(c.asController())).toBe("The prompt draft opens beside a local terminal; activate one first.")
    expect(c.writes).toBe(0)
  })

  it("opens the session's own tab and its draft from a menu, or says why it could not", async () =>
  {
    let params: Record<string, unknown> = { sessionId: "session" }
    const focusPanelContent = vi.fn()
    const opened = {
      openPanel: () => Promise.resolve({ kind: "opened", panelId: "panel" }),
      focusPanelContent,
      applyPanelParameters: (_id: string, merge: (value: Record<string, unknown>) => Record<string, unknown>) => { params = merge(params); return true },
    } as unknown as TabsController
    expect(await WorkspacePanels.showPromptDraft(opened, "session", "Session")).toBeNull()
    expect(PanelSplitParams.of(params).active).toBe("draft:session")
    await frame()
    expect(focusPanelContent).toHaveBeenCalledWith("panel")

    const failed = { openPanel: () => Promise.resolve({ kind: "failed", detail: "no room" }) } as unknown as TabsController
    expect(await WorkspacePanels.showPromptDraft(failed, "session", "Session")).toBe("no room")
  })
})

describe("Hiding the prompt draft", () =>
{
  it("hides the todo list the same way, leaving the draft and the tab", () =>
  {
    const c = new WorkspacePanelsTestController()
    const draft = PanelSplitParams.draftItemOf("session-one")
    c.params = PanelSplitParams.merged(c.params, { ...PanelSplitParams.default(), items: [draft, PanelSplitParams.todosItemOf("session-one")], active: "todos:session-one" })
    WorkspacePanels.hideProjectTodos(c.asController())
    WorkspacePanels.hideProjectTodos(c.asController())
    expect(PanelSplitParams.of(c.params)).toMatchObject({ items: [draft], active: draft.key })
    expect(c.hidden).toEqual([])
  })

  it("closes only the draft item, keeps the other items and the tab, and gives the caret to the terminal", async () =>
  {
    const c = new WorkspacePanelsTestController()
    const file = WorkspacePanelsTest.item("one")
    c.params = PanelSplitParams.merged(c.params, { ...PanelSplitParams.default(), items: [file, PanelSplitParams.draftItemOf("session-one")], active: "draft:session-one" })
    WorkspacePanels.hidePromptDraft(c.asController())
    expect(PanelSplitParams.of(c.params)).toMatchObject({ items: [file], active: file.key })
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(c.focused).toEqual([`primary:${c.panelId}`])

    WorkspacePanels.hidePromptDraft(c.asController())
    expect(PanelSplitParams.of(c.params).items).toEqual([file])
    expect(c.hidden).toEqual([])
  })
})
