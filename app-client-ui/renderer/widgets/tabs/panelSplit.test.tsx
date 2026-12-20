import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import type { IDockviewPanelProps } from "dockview"
import { describe, expect, it, vi } from "vitest"

import type { FileViewerDocumentSource } from "../../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import {
  PanelSplitLayout,
  PanelSplitParams,
  PanelSplitStrip,
  usePanelSplit,
  type PanelSplitFileItem,
  type PanelSplitState,
  type PanelSplitTaskItem,
} from "./panelSplit"

describe("app-client-ui/renderer/widgets/tabs/panelSplit", () =>
{
  it("keeps legacy files and eight files alongside four permanent commit scopes, and takes a ninth file", () =>
  {
    const files = Array.from({ length: 8 }, (_, i) => ({ key: `f${i}`, title: `f${i}`, source: sourceFixture(`f${i}`) }))
    const commits = Array.from({ length: 4 }, (_, i) => ({ kind: "commit", key: `c${i}`, title: `c${i}`, vcs: "svn", scopeRoot: `Q:/scope${i}`, draftId: "must-not-persist" }))
    const state = PanelSplitParams.of({ split: { items: [...files, ...commits, { kind: "unknown", key: "bad" }], active: "c0", preview: "c0", history: commits } })
    expect(state.items).toHaveLength(12)
    expect(state.items[0].kind).toBe("file")
    expect(state.items[8]).not.toHaveProperty("draftId")
    expect(state.preview).toBeNull()
    expect(state.history).toEqual([])
    const ninth = PanelSplitParams.opened(state, itemFixture("ninth"))
    if (!ninth.ok) throw new Error(ninth.refusal)
    expect(ninth.state.items.filter((item) => item.kind === "file")).toHaveLength(9)
    const opened = PanelSplitParams.opened(state, { kind: "commit", key: "c4", title: "Fifth", vcs: "git", scopeRoot: "Q:/fifth" })
    if (!opened.ok) throw new Error(opened.refusal)
    expect(opened.state.items).toHaveLength(13)
    expect(opened.state.preview).toBeNull()
    expect(opened.state.history).toEqual([])
  })

  it("keeps line wrapping of a file item and drops any value but true", () =>
  {
    const file = { kind: "file", key: "f", title: "F", source: { kind: "workspace", sessionId: "s1", path: "a.ts" } }
    expect(PanelSplitParams.of({ split: { items: [{ ...file, wrapLines: true }] } }).items[0]).toMatchObject({ wrapLines: true })
    expect(PanelSplitParams.of({ split: { items: [{ ...file, wrapLines: "yes" }] } }).items[0]).not.toHaveProperty("wrapLines")
  })

  it("preserves a shared review identity in saved split params", () =>
  {
    const item = { kind: "commit", key: "review:source", title: "Review", vcs: "svn", scopeRoot: "Q:/scope", reviewId: "source-review" }
    expect(PanelSplitParams.of({ split: { items: [item] } }).items[0]).toEqual(item)
  })

  it("restores a commit selection with a node-only directory and drops one whose depth is unknown", () =>
  {
    const paths = [{ path: "Q:/Group", depth: "empty" }, "Q:/Group/notes.md"]
    const commit = (value: unknown) => ({ kind: "commit", key: "c", title: "c", vcs: "svn", scopeRoot: "Q:/Group", paths: value })
    expect(PanelSplitParams.of({ split: { items: [commit(paths)] } }).items).toMatchObject([{ paths }])
    for (const invalid of [[{ path: "Q:/Group" }], [{ path: "Q:/Group", depth: "files" }], [{ path: "Q:/Group", depth: "empty", extra: 1 }]])
      expect(PanelSplitParams.of({ split: { items: [commit(invalid)] } }).items).toEqual([])
  })

  it("never replaces a commit with a preview and takes a ninth commit", () =>
  {
    let state = PanelSplitParams.default()
    for (let i = 0; i < 8; i++)
    {
      const result = PanelSplitParams.opened(state, { kind: "commit", key: `c${i}`, title: `c${i}`, vcs: "svn", scopeRoot: `Q:/scope${i}` })
      if (!result.ok) throw new Error(result.refusal)
      state = result.state
    }
    expect(PanelSplitParams.opened(state, { kind: "commit", key: "ninth", title: "Ninth", vcs: "svn", scopeRoot: "Q:/ninth" }).ok).toBe(true)
    const first = PanelSplitParams.opened(state, itemFixture("first"))
    if (!first.ok) throw new Error(first.refusal)
    const second = PanelSplitParams.opened(first.state, itemFixture("second"))
    if (!second.ok) throw new Error(second.refusal)
    expect(second.state.items.filter((item) => item.kind === "commit")).toEqual(state.items)
    expect(second.state.preview).toBe("key:second")
  })

  it("shows the commit scope and offers Close without Detach", () =>
  {
    render(<PanelSplitStrip items={[{ kind: "commit", key: "c", title: "Commit SVN", vcs: "svn", scopeRoot: "Q:/app" }]}
      active="c" preview={null} onActivate={vi.fn()} onKeepOpen={vi.fn()} onSetPinned={vi.fn()} onReload={vi.fn()} onCopyPath={vi.fn()}
      onCopyId={vi.fn()} onClose={vi.fn()} onDetach={vi.fn()} />)
    fireEvent.contextMenu(screen.getByTitle("Q:/app"))
    expect(screen.getByRole("menuitem", { name: "Close" })).toBeInTheDocument()
    expect(screen.queryByRole("menuitem", { name: "Detach from split" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Pin" })).toBeNull()
    expect(screen.queryByRole("menuitem", { name: "Reload" })).toBeNull()
    expect(screen.queryByRole("separator")).toBeNull()
  })

  describe("task items", () =>
  {
    function taskFixture(subagentId: string, sessionId = "s1"): PanelSplitTaskItem
    {
      return { kind: "task", key: `task:${sessionId}:subagent:${subagentId}`, title: `Explore: ${subagentId}`, sessionId,
        task: { kind: "subagent", subagentId } }
    }

    function opened(state: PanelSplitState, item: Parameters<typeof PanelSplitParams.opened>[1]): PanelSplitState
    {
      const result = PanelSplitParams.opened(state, item)
      if (!result.ok) throw new Error(result.refusal)
      return result.state
    }

    it("activates the held item when the same task opens again, and takes a ninth task", () =>
    {
      let state = PanelSplitParams.default()
      for (let i = 0; i < 8; i++) state = opened(state, taskFixture(`a${i}`))
      state = opened(state, itemFixture("doc.md"))
      const again = opened(state, taskFixture("a2"))

      expect(again.items).toHaveLength(9)
      expect(again.active).toBe("task:s1:subagent:a2")
      expect(opened(again, taskFixture("ninth")).items).toHaveLength(10)
    })

    it("never puts a task in Back history, never as the preview, and never pins it", () =>
    {
      let state = opened(PanelSplitParams.default(), itemFixture("a.md"))
      state = opened(state, taskFixture("a1"))
      expect(state.preview).toBe("key:a.md")
      state = opened(state, itemFixture("b.md"))

      expect(state.history.map((item) => item.key)).toEqual(["key:a.md"])
      expect(PanelSplitParams.backTargetOf(state)?.key).toBe("key:a.md")
      expect(PanelSplitParams.pinToggled(state, "task:s1:subagent:a1", true)).toBe(state)
      expect(PanelSplitParams.isPinned(state, "task:s1:subagent:a1")).toBe(false)
    })

    it("restores a stored task item and drops only a malformed one", () =>
    {
      const shellFixture: PanelSplitTaskItem = { kind: "task", key: "task:s1:shell:b1", title: "$ ping -n 30 127.0.0.1",
        sessionId: "s1", task: { kind: "shell", shellId: "b1" } }
      const restored = PanelSplitParams.of({ split: { items: [
        taskFixture("good"),
        { ...taskFixture("bad-key"), key: "task:s1:subagent:other" },
        { ...taskFixture("no-id"), task: { kind: "subagent" } },
        { ...taskFixture("shell"), task: { kind: "shell", shellId: "b1" } },
        shellFixture,
        { ...shellFixture, task: { kind: "shell" } },
        { ...taskFixture("unknown"), task: { kind: "monitor", taskId: "m1" } },
        { ...taskFixture("no-session"), sessionId: "" },
        itemFixture("kept.md"),
      ], active: "task:s1:subagent:good" } })

      expect(restored.items).toEqual([taskFixture("good"), shellFixture, { ...itemFixture("kept.md"), baselineHint: undefined }])
      expect(restored.active).toBe("task:s1:subagent:good")
    })

    it("opens and restores a script item with a stable parent and run key", () =>
    {
      const script: PanelSplitTaskItem = { kind: "task", key: "task:s1:script:r1", title: "Setup project",
        sessionId: "s1", task: { kind: "script", runId: "r1" } }
      const state = opened(PanelSplitParams.default(), script)
      expect(state.items).toEqual([script])
      expect(state.active).toBe(script.key)
      const restored = PanelSplitParams.of({ split: { ...state, items: [
        script,
        { ...script, key: "task:s1:script:other" },
        { ...script, task: { kind: "script" } },
        { ...script, task: { kind: "script", runId: "" } },
      ] } })
      expect(restored.items).toEqual([script])
      expect(restored.active).toBe(script.key)
    })

    it("opens and restores an agent task item and drops one without its task id", () =>
    {
      const agentTask: PanelSplitTaskItem = { kind: "task", key: "task:s1:agent-task:t1", title: "Resolve merge feature",
        sessionId: "s1", task: { kind: "agent-task", taskId: "t1" } }
      const state = opened(PanelSplitParams.default(), agentTask)
      expect(state.items).toEqual([agentTask])
      const restored = PanelSplitParams.of(JSON.parse(JSON.stringify({ split: { ...state, items: [
        agentTask,
        { ...agentTask, key: "task:s1:agent-task:other" },
        { ...agentTask, task: { kind: "agent-task" } },
        { ...agentTask, task: { kind: "agent-task", taskId: "" } },
      ] } })))
      expect(restored.items).toEqual([agentTask])
      expect(restored.active).toBe(agentTask.key)
    })

    it("offers Copy id and Close and no Pin for a task", () =>
    {
      const copiedIds: string[] = []
      render(<PanelSplitStrip items={[taskFixture("a1")]} active="task:s1:subagent:a1" preview={null}
        onActivate={vi.fn()} onKeepOpen={vi.fn()} onSetPinned={vi.fn()} onReload={vi.fn()} onCopyPath={vi.fn()}
        onCopyId={(key) => copiedIds.push(key)} onClose={vi.fn()} onDetach={vi.fn()} />)
      fireEvent.contextMenu(screen.getByRole("tab"))
      const menu = screen.getByRole("menu", { name: "Split tab actions" })
      expect(Array.from(menu.querySelectorAll("[role=\"menuitem\"], [role=\"separator\"]")).map((item) =>
        item.getAttribute("role") === "separator" ? "---" : item.textContent)).toEqual(["Copy id", "---", "Close"])
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy id" }))
      expect(copiedIds).toEqual(["task:s1:subagent:a1"])
    })
  })

  describe("workflow items", () =>
  {
    function workflowOpened(state: PanelSplitState, sessionId: string): PanelSplitState
    {
      const result = PanelSplitParams.workflowOpened(state, sessionId)
      if (!result.ok) throw new Error(result.refusal)
      return result.state
    }

    it("keeps one workflow item per tab, only for the tab's session, and activates it again", () =>
    {
      let state = workflowOpened(PanelSplitParams.default(), "s1")
      state = PanelSplitParams.activated({ ...state, items: [...state.items, itemFixture("a.md")] }, "key:a.md")
      state = workflowOpened(state, "s1")
      expect(state.items.filter((item) => item.kind === "workflow")).toEqual([PanelSplitParams.workflowItemOf("s1")])
      expect(state.active).toBe("workflow:s1")
      const other = workflowOpened(state, "s2")
      expect(other.items.filter((item) => item.kind === "workflow")).toEqual([PanelSplitParams.workflowItemOf("s2")])
      expect(PanelSplitParams.opened(state, PanelSplitParams.workflowItemOf("s3"))).toEqual({ ok: false,
        refusal: "The split already holds the workflow of another session." })
      expect(PanelSplitParams.pinToggled(state, "workflow:s1", true)).toBe(state)
    })

    it("restores a stored workflow item, keeps one, and drops an unknown kind or a wrong key", () =>
    {
      const restored = PanelSplitParams.of({ split: { items: [
        { kind: "workflow", key: "workflow:s1", title: "Workflow", sessionId: "s1" },
        { kind: "workflow", key: "workflow:s2", title: "Workflow", sessionId: "s2" },
        { kind: "workflow", key: "workflow:other", title: "Workflow", sessionId: "s3" },
        { kind: "conflicts", key: "conflicts:s1", title: "Conflicts", sessionId: "s1" },
        itemFixture("kept.md"),
      ], active: "workflow:s1" } })

      expect(restored.items).toEqual([PanelSplitParams.workflowItemOf("s1"), { ...itemFixture("kept.md"), baselineHint: undefined }])
      expect(restored.active).toBe("workflow:s1")
    })

    it("refuses to close a workflow item while its workflow is open, and closes it once it is not", () =>
    {
      const item = PanelSplitParams.workflowItemOf("s1")
      expect(PanelSplitParams.closeRefusalOf(item, () => true)).toBe("The workflow stays open while its action runs or waits for you.")
      expect(PanelSplitParams.closeRefusalOf(item, () => false)).toBeNull()
      expect(PanelSplitParams.closeRefusalOf(itemFixture("a.md"), () => true)).toBeNull()

      let open = true
      const params = { split: { items: [item, itemFixture("a.md")], active: item.key } }
      const props = { params, api: { onDidParametersChange: () => ({ dispose() {} }), updateParameters: vi.fn() } } as unknown as IDockviewPanelProps
      const { result } = renderHook(() => usePanelSplit(props, (candidate) => PanelSplitParams.closeRefusalOf(candidate, () => open)))
      let refusal: string | null = null
      act(() => { refusal = result.current.close(item.key) })
      expect(refusal).toBe("The workflow stays open while its action runs or waits for you.")
      expect(result.current.state.items.map((entry) => entry.key)).toEqual([item.key, "key:a.md"])
      open = false
      act(() => { refusal = result.current.close(item.key) })
      expect(refusal).toBeNull()
      expect(result.current.state.items.map((entry) => entry.key)).toEqual(["key:a.md"])
    })

    it("offers only Close for the workflow item", () =>
    {
      render(<PanelSplitStrip items={[PanelSplitParams.workflowItemOf("s1")]} active="workflow:s1" preview={null}
        onActivate={vi.fn()} onKeepOpen={vi.fn()} onSetPinned={vi.fn()} onReload={vi.fn()} onCopyPath={vi.fn()}
        onCopyId={vi.fn()} onClose={vi.fn()} onDetach={vi.fn()} />)
      fireEvent.contextMenu(screen.getByRole("tab"))
      const menu = screen.getByRole("menu", { name: "Split tab actions" })
      expect(Array.from(menu.querySelectorAll("[role=\"menuitem\"]")).map((item) => item.textContent)).toEqual(["Close"])
    })
  })

  describe("todo items", () =>
  {
    it("keeps one todo item per tab and activates it again", () =>
    {
      const item = PanelSplitParams.todosItemOf("s1")
      const first = PanelSplitParams.opened(PanelSplitParams.default(), item)
      if (!first.ok) throw new Error(first.refusal)
      const withFile = PanelSplitParams.opened(first.state, itemFixture("a.md"))
      if (!withFile.ok) throw new Error(withFile.refusal)
      const again = PanelSplitParams.opened(withFile.state, item)

      expect(again).toMatchObject({ ok: true, state: { active: "todos:s1" } })
      expect(PanelSplitParams.opened(first.state, PanelSplitParams.todosItemOf("s2"))).toEqual({ ok: false,
        refusal: "The split already holds the todo list of another session." })
      expect(PanelSplitParams.closeRefusalOf(item, () => true)).toBeNull()
    })

    it("restores a stored todo item and drops a second one, a wrong key or one with a remote target", () =>
    {
      const target = { kind: "remote", remoteEndpointId: "peer", sessionId: "s1" }
      const restored = PanelSplitParams.of({ split: { items: [
        { kind: "todos", key: "todos:s1", title: "Todo", sessionId: "s1" },
        { kind: "todos", key: "todos:s2", title: "Todo", sessionId: "s2" },
        { kind: "todos", key: "todos:other", title: "Todo", sessionId: "s3" },
      ], active: "todos:s1" } })
      const remote = PanelSplitParams.of({ target, split: { items: [{ kind: "todos", key: "todos:s1", title: "Todo", sessionId: "s1", target }] } })

      expect(restored.items).toEqual([PanelSplitParams.todosItemOf("s1")])
      expect(remote.items).toEqual([])
    })

    it("offers only Close for the todo item", () =>
    {
      render(<PanelSplitStrip items={[PanelSplitParams.todosItemOf("s1")]} active="todos:s1" preview={null}
        onActivate={vi.fn()} onKeepOpen={vi.fn()} onSetPinned={vi.fn()} onReload={vi.fn()} onCopyPath={vi.fn()}
        onCopyId={vi.fn()} onClose={vi.fn()} onDetach={vi.fn()} />)
      fireEvent.contextMenu(screen.getByRole("tab"))
      const menu = screen.getByRole("menu", { name: "Split tab actions" })
      expect(Array.from(menu.querySelectorAll("[role=\"menuitem\"]")).map((item) => item.textContent)).toEqual(["Close"])
    })
  })

  describe("processes items", () =>
  {
    it("keeps one processes item per tab, focuses it on a second open, and allows closing", () =>
    {
      const item = PanelSplitParams.processesItemOf("s1")
      const first = PanelSplitParams.opened(PanelSplitParams.default(), item)
      if (!first.ok) throw new Error(first.refusal)
      const withFile = PanelSplitParams.opened(first.state, itemFixture("a.md"))
      if (!withFile.ok) throw new Error(withFile.refusal)
      const again = PanelSplitParams.opened(withFile.state, item)

      expect(again).toMatchObject({ ok: true, state: { active: "processes:s1" } })
      expect(again.ok && again.state.items.filter((entry) => entry.kind === "processes")).toHaveLength(1)
      expect(PanelSplitParams.opened(first.state, PanelSplitParams.processesItemOf("s2"))).toEqual({ ok: false,
        refusal: "The split already holds the processes of another session." })
      expect(PanelSplitParams.closeRefusalOf(item, () => true)).toBeNull()
    })

    it("restores a stored processes item and drops a second one, a wrong key, an unknown kind or a remote target", () =>
    {
      const target = { kind: "remote", remoteEndpointId: "peer", sessionId: "s1" }
      const restored = PanelSplitParams.of({ split: { items: [
        { kind: "processes", key: "processes:s1", title: "Processes", sessionId: "s1" },
        { kind: "processes", key: "processes:s2", title: "Processes", sessionId: "s2" },
        { kind: "processes", key: "processes:other", title: "Processes", sessionId: "s3" },
        { kind: "bogus", key: "bogus:s1", title: "Bogus", sessionId: "s1" },
      ], active: "processes:s1" } })
      const remote = PanelSplitParams.of({ target, split: { items: [{ kind: "processes", key: "processes:s1", title: "Processes", sessionId: "s1", target }] } })

      expect(restored.items).toEqual([PanelSplitParams.processesItemOf("s1")])
      expect(remote.items).toEqual([])
    })

    it("offers only Close for the processes item", () =>
    {
      render(<PanelSplitStrip items={[PanelSplitParams.processesItemOf("s1")]} active="processes:s1" preview={null}
        onActivate={vi.fn()} onKeepOpen={vi.fn()} onSetPinned={vi.fn()} onReload={vi.fn()} onCopyPath={vi.fn()}
        onCopyId={vi.fn()} onClose={vi.fn()} onDetach={vi.fn()} />)
      fireEvent.contextMenu(screen.getByRole("tab"))
      const menu = screen.getByRole("menu", { name: "Split tab actions" })
      expect(Array.from(menu.querySelectorAll("[role=\"menuitem\"]")).map((item) => item.textContent)).toEqual(["Close"])
    })
  })

  describe("draft items", () =>
  {
    it("keeps one draft item per tab, brings it forward on a second open, and allows closing", () =>
    {
      const item = PanelSplitParams.draftItemOf("s1")
      const first = PanelSplitParams.opened(PanelSplitParams.default(), item)
      if (!first.ok) throw new Error(first.refusal)
      const withFile = PanelSplitParams.opened(first.state, itemFixture("a.md"))
      if (!withFile.ok) throw new Error(withFile.refusal)
      const again = PanelSplitParams.opened(withFile.state, item)

      expect(again).toMatchObject({ ok: true, state: { active: "draft:s1" } })
      expect(again.ok && again.state.items.filter((entry) => entry.kind === "draft")).toHaveLength(1)
      expect(PanelSplitParams.opened(first.state, PanelSplitParams.draftItemOf("s2"))).toEqual({ ok: false,
        refusal: "The split already holds the draft of another session." })
      expect(PanelSplitParams.closeRefusalOf(item, () => true)).toBeNull()
      expect(PanelSplitParams.tooltipOf(item)).toBe("Draft of the next prompt")
    })

    it("restores a stored draft item and drops a second one, a wrong key or a remote target", () =>
    {
      const target = { kind: "remote", remoteEndpointId: "peer", sessionId: "s1" }
      const restored = PanelSplitParams.of({ split: { items: [
        { kind: "draft", key: "draft:s1", title: "Draft", sessionId: "s1" },
        { kind: "draft", key: "draft:s2", title: "Draft", sessionId: "s2" },
        { kind: "draft", key: "draft:other", title: "Draft", sessionId: "s3" },
      ], active: "draft:s1" } })
      const remote = PanelSplitParams.of({ target, split: { items: [{ kind: "draft", key: "draft:s1", title: "Draft", sessionId: "s1", target }] } })

      expect(restored.items).toEqual([PanelSplitParams.draftItemOf("s1")])
      expect(restored.active).toBe("draft:s1")
      expect(remote.items).toEqual([])
    })

    it("offers only Close for the draft item", () =>
    {
      render(<PanelSplitStrip items={[PanelSplitParams.draftItemOf("s1")]} active="draft:s1" preview={null}
        onActivate={vi.fn()} onKeepOpen={vi.fn()} onSetPinned={vi.fn()} onReload={vi.fn()} onCopyPath={vi.fn()}
        onCopyId={vi.fn()} onClose={vi.fn()} onDetach={vi.fn()} />)
      fireEvent.contextMenu(screen.getByRole("tab"))
      const menu = screen.getByRole("menu", { name: "Split tab actions" })
      expect(Array.from(menu.querySelectorAll("[role=\"menuitem\"]")).map((item) => item.textContent)).toEqual(["Close"])
    })
  })

  function sourceFixture(path: string): FileViewerDocumentSource
  {
    return { kind: "workspace", sessionId: "s1", path }
  }

  function itemFixture(path: string): PanelSplitFileItem
  {
    return { kind: "file", key: `key:${path}`, title: path, source: sourceFixture(path) }
  }

  /** Only what the hook touches, the same shape the sidebar's own test uses. */
  function propsFixture(params: Record<string, unknown> = {}): {
    props: IDockviewPanelProps
    updates: Record<string, unknown>[]
    setParameters: (next: Record<string, unknown>) => void
  }
  {
    const updates: Record<string, unknown>[] = []
    const listeners: ((params: Record<string, unknown>) => void)[] = []
    const updateParameters = (next: Record<string, unknown>): void =>
    {
      updates.push(next)
      for (const listener of [...listeners]) listener(next)
    }
    const props = {
      api: {
        id: "terminal:{\"sessionId\":\"s1\"}",
        getParameters: () => ({}),
        updateParameters,
        onDidParametersChange: (listener: (next: Record<string, unknown>) => void) =>
        {
          listeners.push(listener)
          return {
            dispose: () =>
            {
              const at = listeners.indexOf(listener)
              if (at >= 0) listeners.splice(at, 1)
            },
          }
        },
      },
      params,
    } as unknown as IDockviewPanelProps
    return {
      props,
      updates,
      setParameters: (next) =>
      {
        for (const listener of [...listeners]) listener(next)
      },
    }
  }

  describe("PanelSplitParams", () =>
  {
    it("opens a tab without a split, and remembers no width it was never given", () =>
    {
      expect(PanelSplitParams.of({})).toEqual({
        ratio: 0.5,
        active: null,
        preview: null,
        items: [],
        history: [],
        forward: [],
        recent: [],
      })
      expect(PanelSplitParams.of(null)).toEqual(PanelSplitParams.default())
      expect(PanelSplitParams.of({ split: "yes" })).toEqual(PanelSplitParams.default())
    })

    it("drops an item it cannot read and keeps the rest of the layout", () =>
    {
      const state = PanelSplitParams.of({
        split: {
          ratio: 0.4,
          active: "key:b.md",
          items: [
            { key: "key:a.md", title: "a.md", source: { kind: "archive", sessionId: "s1", path: "a.md" } },
            itemFixture("b.md"),
            { key: "key:c.md", source: sourceFixture("c.md") },
          ],
        },
      })
      expect(state.items.map((item) => item.key)).toEqual(["key:b.md"])
      expect(state.active).toBe("key:b.md")
      expect(state.ratio).toBe(0.4)
    })

    it("falls back to the first item when the stored active one did not survive", () =>
    {
      const state = PanelSplitParams.of({
        split: { ratio: 0.5, active: "key:gone.md", items: [itemFixture("b.md")] },
      })
      expect(state.active).toBe("key:b.md")
    })

    it("keeps only a valid stored preview key", () =>
    {
      expect(PanelSplitParams.of({
        split: { preview: "key:a.md", items: [itemFixture("a.md")] },
      }).preview).toBe("key:a.md")
      expect(PanelSplitParams.of({
        split: { preview: "key:gone.md", items: [itemFixture("a.md")] },
      }).preview).toBe(null)
    })

    it("restores every stored item and only one workflow, whoever wrote the layout", () =>
    {
      const items = Array.from({ length: 12 }, (_, index) => itemFixture(`f${index}.md`))
      expect(PanelSplitParams.of({ split: { items } }).items).toHaveLength(12)
      const workflows = [PanelSplitParams.workflowItemOf("s1"), PanelSplitParams.workflowItemOf("s2")]
      expect(PanelSplitParams.of({ split: { items: workflows } }).items).toEqual([workflows[0]])
    })

    it("keeps a pinned document and retargets it instead of adding a second tab", () =>
    {
      const opened = PanelSplitParams.opened(PanelSplitParams.default(), itemFixture("a.md"))
      if (!opened.ok) throw new Error("expected the first open to be taken")
      const pinned = PanelSplitParams.keptOpen(opened.state, "key:a.md")
      const withSecond = PanelSplitParams.opened(pinned, itemFixture("b.md"))
      if (!withSecond.ok) throw new Error("expected the second open to be taken")
      const again = PanelSplitParams.opened(withSecond.state, {
        ...itemFixture("a.md"),
        baselineHint: { kind: "git-head", revision: null },
        location: { line: 1571 },
      })
      if (!again.ok) throw new Error("expected the repeat open to be taken")
      expect(again.state.items).toHaveLength(2)
      expect(again.state.active).toBe("key:a.md")
      expect(again.state.preview).toBe("key:b.md")
      expect(again.state.items[0].kind === "file" && again.state.items[0].baselineHint).toEqual({ kind: "git-head", revision: null })
      expect(again.state.items[0].kind === "file" && again.state.items[0].location).toEqual({ line: 1571 })
    })

    it("replaces the previous preview in place", () =>
    {
      const first = PanelSplitParams.opened(PanelSplitParams.default(), itemFixture("a.md"))
      if (!first.ok) throw new Error("expected the first open to be taken")
      const second = PanelSplitParams.opened(first.state, itemFixture("b.md"))
      if (!second.ok) throw new Error("expected the second open to be taken")

      expect(second.state.items).toEqual([itemFixture("b.md")])
      expect(second.state.active).toBe("key:b.md")
      expect(second.state.preview).toBe("key:b.md")
    })

    it("drops an invalid saved location without dropping its split item", () =>
    {
      const state = PanelSplitParams.of({
        split: { items: [{ ...itemFixture("a.md"), location: { line: 0 } }] },
      })

      expect(state.items).toEqual([{ ...itemFixture("a.md"), baselineHint: undefined }])
    })

    it("takes any number of kept files", () =>
    {
      let state = PanelSplitParams.default()
      for (let index = 0; index < 20; index += 1)
      {
        const step = PanelSplitParams.opened(state, itemFixture(`f${index}.md`))
        if (!step.ok) throw new Error(step.refusal)
        state = PanelSplitParams.keptOpen(step.state, `key:f${index}.md`)
      }
      expect(state.items).toHaveLength(20)
    })

    it("replaces a preview behind the item in front on a background open, and keeps the item in front", () =>
    {
      let state: PanelSplitState = { ...PanelSplitParams.default(), items: [itemFixture("read.md")], active: "key:read.md" }
      for (const path of ["one.md", "two.md", "three.md"])
      {
        const step = PanelSplitParams.openedBehind(state, itemFixture(path))
        if (!step.ok) throw new Error(step.refusal)
        state = step.state
      }
      expect(state.items.map((item) => item.key)).toEqual(["key:read.md", "key:three.md"])
      expect(state.active).toBe("key:read.md")
      expect(state.preview).toBe("key:three.md")
    })

    it("keeps the preview the person reads on a background open, and the next one replaces the new preview", () =>
    {
      const first = PanelSplitParams.opened(PanelSplitParams.default(), itemFixture("read.md"))
      if (!first.ok) throw new Error(first.refusal)
      const second = PanelSplitParams.openedBehind(first.state, itemFixture("one.md"))
      if (!second.ok) throw new Error(second.refusal)
      expect(second.state.items.map((item) => item.key)).toEqual(["key:read.md", "key:one.md"])
      expect(second.state.active).toBe("key:read.md")
      expect(second.state.preview).toBe("key:one.md")
      const third = PanelSplitParams.openedBehind(second.state, itemFixture("two.md"))
      if (!third.ok) throw new Error(third.refusal)
      expect(third.state.items.map((item) => item.key)).toEqual(["key:read.md", "key:two.md"])
      expect(third.state.active).toBe("key:read.md")
    })

    it("leaves the preview alone when a background open adds a commit dialog", () =>
    {
      const first = PanelSplitParams.opened(PanelSplitParams.default(), itemFixture("read.md"))
      if (!first.ok) throw new Error(first.refusal)
      const commit = PanelSplitParams.openedBehind(first.state, { kind: "commit", key: "c", title: "C", vcs: "svn", scopeRoot: "Q:/c" })
      if (!commit.ok) throw new Error(commit.refusal)
      expect(commit.state.preview).toBe("key:read.md")
      expect(commit.state.active).toBe("key:read.md")
    })

    it("without an earlier active tab, hands the active tab to its next sibling on close, and to the previous one at the end", () =>
    {
      const items = ["a.md", "b.md", "c.md"].map(itemFixture)
      const middle = PanelSplitParams.closed({ ...PanelSplitParams.default(), items, active: "key:b.md", recent: ["key:b.md"] }, "key:b.md")
      expect(middle.active).toBe("key:c.md")
      const last = PanelSplitParams.closed(middle, "key:c.md")
      expect(last.active).toBe("key:a.md")
    })

    it("returns to the tab that was in front before, not to the neighbour of the closed one", () =>
    {
      const commit = (key: string) => ({ kind: "commit" as const, key, title: key, vcs: "svn" as const, scopeRoot: `Q:/${key}` })
      let state = PanelSplitParams.default()
      for (const key of ["c1", "c2", "c3"])
      {
        const step = PanelSplitParams.opened(state, commit(key))
        if (!step.ok) throw new Error("expected the commit to fit")
        state = step.state
      }
      const file = PanelSplitParams.opened(PanelSplitParams.activated(state, "c1"), itemFixture("changed.ts"))
      if (!file.ok) throw new Error("expected the file to fit")

      const closed = PanelSplitParams.closed(file.state, "key:changed.ts")
      expect(closed.active).toBe("c1")
      expect(PanelSplitParams.closed(closed, "c1").active).toBe("c3")
    })

    it("reads a layout without the activation order as its active tab alone", () =>
    {
      const items = ["a.md", "b.md", "c.md"].map(itemFixture)
      const restored = PanelSplitParams.of({ split: { items, active: "key:b.md" } })
      expect(restored.recent).toEqual(["key:b.md"])
      const stored = { split: { items, active: "key:b.md", recent: ["key:gone.md", "key:a.md", "key:a.md", 7, "key:b.md"] } }
      expect(PanelSplitParams.of(stored).recent).toEqual(["key:a.md", "key:b.md"])
    })

    it("closing an inactive tab leaves the active one where it was", () =>
    {
      const opened = PanelSplitParams.opened(PanelSplitParams.default(), itemFixture("a.md"))
      if (!opened.ok) throw new Error("expected the file to fit")
      const withSecond = PanelSplitParams.opened(
        PanelSplitParams.keptOpen(opened.state, "key:a.md"),
        itemFixture("b.md"),
      )
      if (!withSecond.ok) throw new Error("expected the file to fit")
      const closed = PanelSplitParams.closed(withSecond.state, "key:a.md")
      expect(closed.active).toBe("key:b.md")
      expect(closed.items).toHaveLength(1)
      expect(closed.preview).toBe("key:b.md")
    })

    it("keeps the dragged width after the last tab closes", () =>
    {
      const opened = PanelSplitParams.opened({ ...PanelSplitParams.default(), ratio: 0.7 }, itemFixture("a.md"))
      if (!opened.ok) throw new Error("expected the file to fit")
      const empty = PanelSplitParams.closed(opened.state, "key:a.md")
      expect(empty.items).toHaveLength(0)
      expect(empty.active).toBe(null)
      expect(empty.preview).toBe(null)
      expect(empty.ratio).toBe(0.7)
    })

    it("keeps a preview open only when its own tab is promoted", () =>
    {
      const opened = PanelSplitParams.opened(PanelSplitParams.default(), itemFixture("a.md"))
      if (!opened.ok) throw new Error("expected the file to fit")
      expect(PanelSplitParams.keptOpen(opened.state, "key:gone.md")).toBe(opened.state)
      expect(PanelSplitParams.keptOpen(opened.state, "key:a.md").preview).toBe(null)
    })

    it("ignores a close or an activate naming a tab that is not there", () =>
    {
      const state = PanelSplitParams.default()
      expect(PanelSplitParams.closed(state, "key:gone.md")).toBe(state)
      expect(PanelSplitParams.activated(state, "key:gone.md")).toBe(state)
    })

    it("clamps the ratio and rounds it, so a drag writes one layout rather than noise", () =>
    {
      expect(PanelSplitParams.clampRatio(0.5004)).toBe(0.5)
      expect(PanelSplitParams.clampRatio(0.0)).toBe(0.15)
      expect(PanelSplitParams.clampRatio(1.4)).toBe(0.85)
      expect(PanelSplitParams.clampRatio(Number.NaN)).toBe(0.5)
      // Clamped first, then rounded: a value under the floor is the floor, not a rounded version
      // of a width the pane may not have.
      expect(PanelSplitParams.clampRatio(0.123456)).toBe(0.15)
      expect(PanelSplitParams.clampRatio(0.654321)).toBe(0.654)
    })

    it("merges under its own key and leaves every other parameter alone", () =>
    {
      const merged = PanelSplitParams.merged(
        { sessionId: "s1", sidebar: { visible: true } },
        PanelSplitParams.default(),
      )
      expect(merged.sessionId).toBe("s1")
      expect(merged.sidebar).toEqual({ visible: true })
      expect(merged.split).toEqual(PanelSplitParams.default())
    })
  })

  describe("pins", () =>
  {
    function stateOf(...items: PanelSplitFileItem[]): ReturnType<typeof PanelSplitParams.default>
    {
      return { ...PanelSplitParams.default(), items, active: items[0]?.key ?? null }
    }

    it("pins only files, keeps the pin through a layout round trip and never as the preview", () =>
    {
      const state = { ...stateOf(itemFixture("a.md")), preview: "key:a.md" }
      const pinned = PanelSplitParams.pinToggled(state, "key:a.md", true)
      expect(pinned.items[0]).toMatchObject({ pinned: true })
      expect(pinned.preview).toBeNull()
      expect(PanelSplitParams.of(PanelSplitParams.merged({}, pinned))).toEqual(pinned)
      expect(PanelSplitParams.of({ split: { ...pinned, preview: "key:a.md" } }).preview).toBeNull()
      expect(PanelSplitParams.pinToggled(pinned, "key:a.md", true)).toBe(pinned)
      expect(PanelSplitParams.pinToggled(pinned, "key:a.md", false).items[0]).not.toHaveProperty("pinned")

      const commit = { kind: "commit" as const, key: "c", title: "Commit", vcs: "svn" as const, scopeRoot: "Q:/app" }
      const withCommit = { ...state, items: [commit], active: "c", preview: null }
      expect(PanelSplitParams.pinToggled(withCommit, "c", true)).toBe(withCommit)
    })

    it("keeps the pin when the same file opens again and drops it from a history return", () =>
    {
      const pinned = PanelSplitParams.pinToggled(stateOf(itemFixture("a.md")), "key:a.md", true)
      const reopened = PanelSplitParams.opened(pinned, { ...itemFixture("a.md"), location: { line: 3 } })
      if (!reopened.ok) throw new Error(reopened.refusal)
      expect(PanelSplitParams.isPinned(reopened.state, "key:a.md")).toBe(true)

      const closed = PanelSplitParams.closed({ ...pinned, items: [...pinned.items, itemFixture("b.md")] }, "key:a.md")
      const back = PanelSplitParams.opened(closed, { ...itemFixture("a.md"), pinned: true })
      if (!back.ok) throw new Error(back.refusal)
      expect(PanelSplitParams.isPinned(back.state, "key:a.md")).toBe(false)
    })

    it("puts stored pins back, marks a held one, and respects the file limit", () =>
    {
      const stored = [{ ...itemFixture("a.md"), pinned: true }, { ...itemFixture("b.md"), pinned: true }, { key: "bad" }]
      const empty = PanelSplitParams.withPinned(PanelSplitParams.default(), stored)
      expect(empty.items.map((item) => item.key)).toEqual(["key:a.md", "key:b.md"])
      expect(empty.active).toBe("key:a.md")
      expect(PanelSplitParams.pinnedOf(empty)).toHaveLength(2)

      const held = { ...stateOf(itemFixture("c.md"), itemFixture("b.md")), preview: "key:b.md" }
      const merged = PanelSplitParams.withPinned(held, stored)
      expect(merged.items.map((item) => item.key)).toEqual(["key:c.md", "key:b.md", "key:a.md"])
      expect(merged.active).toBe("key:c.md")
      expect(merged.preview).toBeNull()
      expect(PanelSplitParams.withPinned(merged, stored)).toBe(merged)

      const files = Array.from({ length: 12 }, (_, index) => itemFixture("f" + index))
      expect(PanelSplitParams.withPinned(stateOf(...files), stored).items).toHaveLength(14)
    })
  })

  describe("document history", () =>
  {
    function open(state: ReturnType<typeof PanelSplitParams.default>, path: string)
    {
      const result = PanelSplitParams.opened(state, itemFixture(path))
      if (!result.ok) throw new Error(result.refusal)
      return result.state
    }

    function back(state: ReturnType<typeof PanelSplitParams.default>)
    {
      const result = PanelSplitParams.navigatedBack(state)
      if (!result.ok) throw new Error(result.refusal)
      return result.state
    }

    it("returns through replaced preview documents without adding the return trip", () =>
    {
      const a = open(PanelSplitParams.default(), "a.md")
      const b = open(a, "b.md")
      const c = open(b, "c.md")
      const returned = back(c)

      expect(returned.items.map((item) => item.title)).toEqual(["b.md"])
      expect(returned.preview).toBe("key:b.md")
      expect(returned.history.map((item) => item.title)).toEqual(["a.md"])
      expect(back(returned).items.map((item) => item.title)).toEqual(["a.md"])
      expect(back(returned).history).toEqual([])
      expect(back(a)).toBe(a)
    })

    it("remembers tab activation and reuses a kept destination", () =>
    {
      const a = PanelSplitParams.keptOpen(open(PanelSplitParams.default(), "a.md"), "key:a.md")
      const b = open(a, "b.md")
      const returned = back(b)
      expect(returned.active).toBe("key:a.md")
      expect(returned.items).toHaveLength(2)
      expect(returned.preview).toBe("key:b.md")

      const selected = PanelSplitParams.activated(returned, "key:b.md")
      expect(back(selected).active).toBe("key:a.md")
      expect(PanelSplitParams.activated(selected, "key:b.md").history).toEqual(selected.history)
    })

    it("does not add history when the active document changes its baseline or line", () =>
    {
      const a = open(PanelSplitParams.default(), "a.md")
      const updated = PanelSplitParams.opened(a, {
        ...itemFixture("a.md"),
        baselineHint: { kind: "svn-base", revision: "40" },
        location: { line: 23 },
      })
      if (!updated.ok) throw new Error(updated.refusal)
      expect(updated.state.history).toEqual([])
      expect(back(open(updated.state, "b.md")).items[0]).toEqual(updated.state.items[0])
    })

    it("preserves repeated visits and limits the newest history to fifty entries", () =>
    {
      const a = open(PanelSplitParams.default(), "a.md")
      const revisited = open(open(a, "b.md"), "a.md")
      expect(back(revisited).active).toBe("key:b.md")
      expect(back(back(revisited)).active).toBe("key:a.md")
      let state = a
      for (let index = 0; index < 60; index += 1)
        state = open(state, `f${index}.md`)
      expect(state.history).toHaveLength(50)
      expect(state.history[0].title).toBe("f9.md")
      expect(state.history.at(-1)?.title).toBe("f58.md")
    })

    it("restores history without grant ids and reads old layouts with an empty history", () =>
    {
      const current = open(open(PanelSplitParams.default(), "a.md"), "b.md")
      const restored = PanelSplitParams.of({ split: JSON.parse(JSON.stringify(current)) as unknown })
      expect(back(restored).active).toBe("key:a.md")
      const dirty = PanelSplitParams.of({ split: {
        ...current,
        history: [null, { bad: true }, { ...itemFixture("a.md"), documentId: "grant-a" }],
      } })
      expect(dirty.history).toHaveLength(1)
      expect(JSON.stringify(dirty.history)).not.toContain("grant-a")
      expect(PanelSplitParams.of({ split: { items: current.items } }).history).toEqual([])
      expect(PanelSplitParams.of({ split: {
        items: current.items,
        history: Array.from({ length: 60 }, (_, index) => itemFixture(`f${index}.md`)),
      } }).history.map((item) => item.title))
        .toEqual(Array.from({ length: 50 }, (_, index) => `f${index + 10}.md`))
    })

    it("removes explicitly closed files from history and clears it when the split closes", () =>
    {
      const a = PanelSplitParams.keptOpen(open(PanelSplitParams.default(), "a.md"), "key:a.md")
      const b = open(a, "b.md")
      const c = open(PanelSplitParams.activated(b, "key:a.md"), "c.md")
      const closed = PanelSplitParams.closed(c, "key:a.md")
      expect(closed.history.map((item) => item.title)).toEqual(["b.md"])
      expect(PanelSplitParams.closed(closed, "key:c.md").history).toEqual([])
      const sibling = PanelSplitParams.closed(b, "key:b.md")
      expect(PanelSplitParams.backTargetOf(sibling)).toBe(null)
    })

    it("returns to where the reader was, in place of the line the file was opened at", () =>
    {
      const a = PanelSplitParams.opened(PanelSplitParams.default(), { ...itemFixture("a.md"), location: { line: 23 } })
      if (!a.ok) throw new Error(a.refusal)
      const b = PanelSplitParams.opened(a.state, itemFixture("b.md"), { key: "key:a.md", scrollTop: 640 })
      if (!b.ok) throw new Error(b.refusal)
      expect(b.state.history).toEqual([{ ...itemFixture("a.md"), scrollTop: 640 }])
      const returned = back(PanelSplitParams.of({ split: JSON.parse(JSON.stringify(b.state)) as unknown }))
      expect(returned.items).toEqual([{ ...itemFixture("a.md"), scrollTop: 640 }])
      // A reading of another item, or of the top, keeps no offset.
      const other = PanelSplitParams.opened(b.state, itemFixture("c.md"), { key: "key:a.md", scrollTop: 90 })
      if (!other.ok) throw new Error(other.refusal)
      expect(other.state.history.at(-1)).toEqual(itemFixture("b.md"))
      const top = PanelSplitParams.opened(b.state, itemFixture("c.md"), { key: "key:b.md", scrollTop: undefined })
      if (!top.ok) throw new Error(top.refusal)
      expect(top.state.history.at(-1)).toEqual(itemFixture("b.md"))
      expect(PanelSplitParams.of({ split: { ...b.state, history: [{ ...itemFixture("a.md"), scrollTop: "far" }] } }).history)
        .toEqual([itemFixture("a.md")])
    })

    it("keeps the offset of the file a tab switch leaves, so its tab returns there", () =>
    {
      const a = PanelSplitParams.keptOpen(open(PanelSplitParams.default(), "a.md"), "key:a.md")
      const b = PanelSplitParams.keptOpen(open(a, "b.md"), "key:b.md")
      const atA = PanelSplitParams.activated(b, "key:a.md", { key: "key:b.md", scrollTop: 480 })
      expect(atA.items).toEqual([itemFixture("a.md"), { ...itemFixture("b.md"), scrollTop: 480 }])
      const atB = PanelSplitParams.activated(atA, "key:b.md", { key: "key:a.md", scrollTop: 120 })
      expect(atB.items).toEqual([{ ...itemFixture("a.md"), scrollTop: 120 }, { ...itemFixture("b.md"), scrollTop: 480 }])
      // A click on the tab in front moves nothing, so its reading is not a departure.
      expect(PanelSplitParams.activated(atB, "key:b.md", { key: "key:b.md", scrollTop: 10 }).items).toEqual(atB.items)
    })

    it("updates the active file reading offset in place and preserves it across plain reopens", () =>
    {
      const opened = PanelSplitParams.opened(PanelSplitParams.default(), { ...itemFixture("a.md"), location: { line: 12 } })
      if (!opened.ok) throw new Error(opened.refusal)
      const scrolled = PanelSplitParams.readingUpdated(opened.state, { key: "key:a.md", scrollTop: 640 })
      expect(scrolled.items).toEqual([{ ...itemFixture("a.md"), scrollTop: 640 }])
      expect(PanelSplitParams.readingUpdated(scrolled, { key: "key:a.md", scrollTop: 640 })).toBe(scrolled)
      expect(PanelSplitParams.readingUpdated(scrolled, { key: "key:other.md", scrollTop: 10 })).toBe(scrolled)

      // A plain reopen (e.g. agent open-file) keeps the stored offset; a line target replaces it.
      const reopened = PanelSplitParams.opened(scrolled, itemFixture("a.md"))
      if (!reopened.ok) throw new Error(reopened.refusal)
      expect(reopened.state.items).toEqual([{ ...itemFixture("a.md"), scrollTop: 640 }])
      const targeted = PanelSplitParams.opened(scrolled, { ...itemFixture("a.md"), location: { line: 5 } })
      if (!targeted.ok) throw new Error(targeted.refusal)
      expect(targeted.state.items).toEqual([{ ...itemFixture("a.md"), location: { line: 5 } }])
    })

    it("goes Forward through every step Back took, each file where the reader left it", () =>
    {
      const a = open(PanelSplitParams.default(), "a.md")
      const b = open(a, "b.md")
      const c = open(b, "c.md")
      const atB = PanelSplitParams.navigatedBack(c, { key: "key:c.md", scrollTop: 300 })
      if (!atB.ok) throw new Error(atB.refusal)
      const atA = PanelSplitParams.navigatedBack(atB.state, { key: "key:b.md", scrollTop: 200 })
      if (!atA.ok) throw new Error(atA.refusal)
      expect(atA.state.forward.map((item) => [item.title, item.scrollTop])).toEqual([["c.md", 300], ["b.md", 200]])
      expect(PanelSplitParams.forwardTargetOf(atA.state)?.title).toBe("b.md")

      const again = PanelSplitParams.navigatedForward(PanelSplitParams.of({ split: JSON.parse(JSON.stringify(atA.state)) as unknown }))
      if (!again.ok) throw new Error(again.refusal)
      expect(again.state.items).toEqual([{ ...itemFixture("b.md"), scrollTop: 200 }])
      expect(again.state.history.map((item) => item.title)).toEqual(["a.md"])
      const last = PanelSplitParams.navigatedForward(again.state)
      if (!last.ok) throw new Error(last.refusal)
      expect(last.state.items).toEqual([{ ...itemFixture("c.md"), scrollTop: 300 }])
      expect(last.state.forward).toEqual([])
      expect(PanelSplitParams.navigatedForward(last.state)).toEqual({ ok: true, state: last.state })
    })

    it("clears Forward on a move to another item, and keeps it when the file in front only changes", () =>
    {
      const back = PanelSplitParams.navigatedBack(open(open(PanelSplitParams.default(), "a.md"), "b.md"))
      if (!back.ok) throw new Error(back.refusal)
      expect(back.state.forward).toHaveLength(1)
      const zoomed = PanelSplitParams.opened(back.state, { ...itemFixture("a.md"), zoomPercent: 150 })
      if (!zoomed.ok) throw new Error(zoomed.refusal)
      expect(zoomed.state.forward).toHaveLength(1)
      expect(open(back.state, "c.md").forward).toEqual([])
      const behind = PanelSplitParams.openedBehind(back.state, itemFixture("c.md"))
      if (!behind.ok) throw new Error(behind.refusal)
      expect(behind.state.forward).toHaveLength(1)
      expect(PanelSplitParams.closed(back.state, "key:a.md").forward).toEqual([])
    })

    it("returns to a replaced preview beside eight kept files", () =>
    {
      let state = open(PanelSplitParams.default(), "previous.md")
      for (let index = 0; index < 8; index += 1)
        state = PanelSplitParams.keptOpen(open(state, `f${index}.md`), `key:f${index}.md`)
      for (let index = 0; index < 7; index += 1)
        state = back(state)
      expect(PanelSplitParams.backTargetOf(state)?.title).toBe("previous.md")
      state = back(state)
      expect(state.items).toHaveLength(9)
      expect(state.active).toBe("key:previous.md")
    })
  })

  describe("usePanelSplit", () =>
  {
    it("returns through current parameters without changing another split or losing sidebar state", () =>
    {
      const first = propsFixture({ sidebar: { visible: true } })
      const second = propsFixture()
      const one = renderHook(() => usePanelSplit(first.props))
      const two = renderHook(() => usePanelSplit(second.props))
      act(() =>
      {
        one.result.current.open(itemFixture("a.md"))
        one.result.current.open(itemFixture("b.md"))
        two.result.current.open(itemFixture("other.md"))
      })
      act(() => { one.result.current.back() })
      expect(one.result.current.state.active).toBe("key:a.md")
      expect(two.result.current.state.active).toBe("key:other.md")
      expect(first.updates.at(-1)?.sidebar).toEqual({ visible: true })
      one.unmount()
      two.unmount()
    })

    it("starts from what the panel parameters carried, which is what a restore hands back", () =>
    {
      const { props } = propsFixture({ split: { ratio: 0.3, items: [itemFixture("a.md")] } })
      const { result } = renderHook(() => usePanelSplit(props))
      expect(result.current.state.ratio).toBe(0.3)
      expect(result.current.state.items).toHaveLength(1)
    })

    it("writes through the public api, which is the only path that reaches the layout save", () =>
    {
      const { props, updates } = propsFixture({ sessionId: "s1" })
      const { result } = renderHook(() => usePanelSplit(props))
      act(() => { expect(result.current.open(itemFixture("a.md"))).toBe(null) })
      expect(updates).toHaveLength(1)
      expect(updates[0].sessionId).toBe("s1")
      expect((updates[0].split as { items: unknown[] }).items).toHaveLength(1)
      expect(result.current.state.active).toBe("key:a.md")
    })

    it("replaces a preview opened earlier in the same React batch", () =>
    {
      const { props } = propsFixture({ sessionId: "s1" })
      const { result } = renderHook(() => usePanelSplit(props))

      act(() =>
      {
        expect(result.current.open(itemFixture("a.md"))).toBe(null)
        expect(result.current.open(itemFixture("b.md"))).toBe(null)
      })

      expect(result.current.state.items.map((item) => item.key))
        .toEqual(["key:b.md"])
      expect(result.current.state.preview).toBe("key:b.md")
    })

    it("keeps a promoted file when the next preview opens", () =>
    {
      const { props } = propsFixture({ sessionId: "s1" })
      const { result } = renderHook(() => usePanelSplit(props))

      act(() =>
      {
        expect(result.current.open(itemFixture("a.md"))).toBe(null)
        result.current.keepOpen("key:a.md")
        expect(result.current.open(itemFixture("b.md"))).toBe(null)
      })

      expect(result.current.state.items.map((item) => item.key))
        .toEqual(["key:a.md", "key:b.md"])
      expect(result.current.state.preview).toBe("key:b.md")
    })

    it("hands the refusal back to the caller instead of writing anything", () =>
    {
      const { props, updates } = propsFixture({ split: { items: [PanelSplitParams.workflowItemOf("s1")] } })
      const { result } = renderHook(() => usePanelSplit(props))
      let refusal: string | null = null
      act(() => { refusal = result.current.open(PanelSplitParams.workflowItemOf("s2")) })
      expect(refusal).toContain("another session")
      expect(updates).toHaveLength(0)
    })

    it("replaces a preview behind the item in front when it opens without activating", () =>
    {
      const { props } = propsFixture({ split: { items: [] } })
      const { result } = renderHook(() => usePanelSplit(props))
      act(() =>
      {
        result.current.open(itemFixture("read.md"))
        result.current.open(itemFixture("one.md"), false)
        result.current.open(itemFixture("two.md"), false)
      })
      expect(result.current.state.items.map((item) => item.key)).toEqual(["key:read.md", "key:two.md"])
      expect(result.current.state.active).toBe("key:read.md")
      expect(result.current.state.preview).toBe("key:two.md")
    })

    it("adopts parameters written from outside, and its own write does not put the old back", () =>
    {
      const { props, updates } = propsFixture({ split: { items: [] } })
      const { result, rerender } = renderHook(
        (current: IDockviewPanelProps) => usePanelSplit(current),
        { initialProps: props },
      )
      // What the open-file control arm does: the parameters change under a live panel.
      const outside = {
        ...props,
        params: { split: { ratio: 0.5, active: "key:agent.md", items: [itemFixture("agent.md")] } },
      } as IDockviewPanelProps
      rerender(outside)
      expect(result.current.state.items.map((item) => item.key)).toEqual(["key:agent.md"])
      act(() => { result.current.resize(0.7) })
      expect(result.current.state.items.map((item) => item.key)).toEqual(["key:agent.md"])
      expect(updates.at(-1)).toBeDefined()
      expect((updates.at(-1)?.split as { ratio: number } | undefined)?.ratio).toBe(0.7)
    })

    it("merges an immediate resize into live external parameters", () =>
    {
      const { props, updates, setParameters } = propsFixture({
        serial: 1,
        sidebar: { visible: false, width: 440, activeView: null },
      })
      const { result } = renderHook(() => usePanelSplit(props))
      setParameters({
        sidebar: { visible: true, width: 320, activeView: "fileChanges" },
        split: { ratio: 0.5, active: "key:agent.md", items: [itemFixture("agent.md")] },
      })

      act(() => { result.current.resize(0.7) })

      expect(updates.at(-1)?.sidebar).toEqual({
        visible: true,
        width: 320,
        activeView: "fileChanges",
      })
      expect(updates.at(-1)?.serial).toBe(1)
      expect(PanelSplitParams.of(updates.at(-1))).toMatchObject({
        ratio: 0.7,
        items: [{ key: "key:agent.md" }],
      })
    })

    it("closes a captured item after only the sidebar changes", () =>
    {
      const item = itemFixture("agent.md")
      const initial = {
        sidebar: { visible: false, width: 440, activeView: null },
        split: { ratio: 0.5, active: item.key, items: [item] },
      }
      const { props, setParameters } = propsFixture(initial)
      const { result } = renderHook(() => usePanelSplit(props))
      const capture = result.current.capture(item.key)
      if (capture === null) throw new Error("expected the split item to be captured")

      setParameters({
        ...initial,
        sidebar: { visible: true, width: 320, activeView: "fileChanges" },
      })

      act(() => { expect(result.current.closeCaptured(capture)).toBe(true) })
      expect(result.current.state.items).toEqual([])
    })
  })

  describe("PanelSplitStrip", () =>
  {
    function stripFixture(items = [itemFixture("a.md"), itemFixture("b.md")], marks?: ReadonlyMap<string, string>): {
      activated: string[]
      keptOpen: string[]
      pinned: [string, boolean][]
      reloaded: string[]
      copied: string[]
      closed: string[]
      detached: string[]
    }
    {
      const activated: string[] = []
      const keptOpen: string[] = []
      const pinned: [string, boolean][] = []
      const reloaded: string[] = []
      const copied: string[] = []
      const closed: string[] = []
      const detached: string[] = []
      render(
        <PanelSplitStrip
          items={items}
          active="key:a.md"
          preview="key:a.md"
          {...marks === undefined ? {} : { marks }}
          onActivate={(key) => activated.push(key)}
          onKeepOpen={(key) => keptOpen.push(key)}
          onSetPinned={(key, value) => pinned.push([key, value])}
          onReload={(key) => reloaded.push(key)}
          onCopyPath={(key) => copied.push(key)}
          onCopyId={() => {}}
          onClose={(key) => closed.push(key)}
          onDetach={(key) => detached.push(key)}
        />,
      )
      return { activated, keptOpen, pinned, reloaded, copied, closed, detached }
    }

    it("draws one tab per item and marks the active one", () =>
    {
      stripFixture()
      const tabs = screen.getAllByRole("tab")
      expect(tabs).toHaveLength(2)
      expect(tabs[0].getAttribute("aria-selected")).toBe("true")
      expect(tabs[1].getAttribute("aria-selected")).toBe("false")
      expect(tabs[0].classList.contains("is-preview")).toBe(true)
      expect(tabs[1].classList.contains("is-preview")).toBe(false)
    })

    it("puts a titled ! only on the items that wait for the person", () =>
    {
      stripFixture(undefined, new Map([["key:b.md", "Commit review required"]]))
      const tabs = screen.getAllByRole("tab")
      expect(tabs[0].querySelector(".jamat-panel-split__mark")).toBeNull()
      const mark = tabs[1].querySelector(".jamat-panel-split__mark")
      expect([mark?.textContent, mark?.getAttribute("title")]).toEqual(["!", "Commit review required"])
    })

    it("activates on click", () =>
    {
      const { activated } = stripFixture()
      fireEvent.click(screen.getAllByRole("tab")[1])
      expect(activated).toEqual(["key:b.md"])
    })

    it("keeps the preview open on double click", () =>
    {
      const { keptOpen } = stripFixture()
      fireEvent.doubleClick(screen.getAllByRole("tab")[0])
      expect(keptOpen).toEqual(["key:a.md"])
    })

    it("closes from the cross without activating the tab it is removing", () =>
    {
      const { activated, closed } = stripFixture()
      fireEvent.click(screen.getByLabelText("Close b.md"))
      expect(closed).toEqual(["key:b.md"])
      expect(activated).toEqual([])
    })

    it("offers the file verbs, Pin and Detach, then Close, in blocks split by lines", async () =>
    {
      const { detached, pinned, reloaded, copied } = stripFixture()
      fireEvent.contextMenu(screen.getAllByRole("tab")[1])
      const menu = screen.getByRole("menu", { name: "Split tab actions" })
      expect(Array.from(menu.querySelectorAll("[role=\"menuitem\"], [role=\"separator\"]")).map((item) =>
        item.getAttribute("role") === "separator" ? "---" : item.textContent)).toEqual([
        "Reload",
        "Copy path",
        "---",
        "Pin",
        "Detach from split",
        "---",
        "Close",
      ])
      fireEvent.click(screen.getByRole("menuitem", { name: "Reload" }))
      expect(reloaded).toEqual(["key:b.md"])
      fireEvent.contextMenu(screen.getAllByRole("tab")[1])
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy path" }))
      expect(copied).toEqual(["key:b.md"])
      fireEvent.contextMenu(screen.getAllByRole("tab")[1])
      fireEvent.click(screen.getByRole("menuitem", { name: "Detach from split" }))
      await waitFor(() => expect(detached).toEqual(["key:b.md"]))
      fireEvent.contextMenu(screen.getAllByRole("tab")[1])
      fireEvent.click(screen.getByRole("menuitem", { name: "Pin" }))
      expect(pinned).toEqual([["key:b.md", true]])
    })

    it("marks a pinned tab and offers Unpin for it", () =>
    {
      const { pinned } = stripFixture([itemFixture("a.md"), { ...itemFixture("b.md"), pinned: true }])
      const tabs = screen.getAllByRole("tab")
      expect(tabs[1].classList.contains("is-pinned")).toBe(true)
      expect(tabs[1].querySelector("[aria-label=\"Pinned\"]")).not.toBeNull()
      expect(tabs[0].classList.contains("is-pinned")).toBe(false)
      fireEvent.contextMenu(tabs[1])
      fireEvent.click(screen.getByRole("menuitem", { name: "Unpin" }))
      expect(pinned).toEqual([["key:b.md", false]])
    })

    it("starts detach after the menu has restored its previous focus", async () =>
    {
      const before = document.createElement("button")
      const detached = document.createElement("button")
      document.body.append(before, detached)
      before.focus()
      render(
        <PanelSplitStrip
          items={[itemFixture("a.md")]}
          active="key:a.md"
          preview="key:a.md"
          onActivate={() => {}}
          onKeepOpen={() => {}}
          onSetPinned={() => {}}
          onReload={() => {}}
          onCopyPath={() => {}}
          onCopyId={() => {}}
          onClose={() => {}}
          onDetach={() => detached.focus()}
        />,
      )
      fireEvent.contextMenu(screen.getByRole("tab"))
      screen.getByRole("menuitem", { name: "Detach from split" }).dispatchEvent(new MouseEvent(
        "click",
        { bubbles: true },
      ))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(document.activeElement).toBe(detached)
      before.remove()
      detached.remove()
    })
  })

  describe("PanelSplitLayout", () =>
  {
    it("gives the pane the stored share and leaves the content the rest", () =>
    {
      const { container } = render(
        <PanelSplitLayout ratio={0.35} strip={<div />} pane={<p>document</p>} onResize={() => {}}>
          <p>terminal</p>
        </PanelSplitLayout>,
      )
      const pane = container.querySelector(".jamat-panel-split__pane")
      expect((pane as HTMLElement).style.flexBasis).toBe("35%")
      expect(screen.getByText("terminal")).toBeDefined()
      expect(screen.getByText("document")).toBeDefined()
    })

    it("turns a drag into a clamped ratio, and the pane grows as the pointer moves left", () =>
    {
      const onResize = vi.fn()
      const { container } = render(
        <PanelSplitLayout ratio={0.5} strip={<div />} pane={<p>document</p>} onResize={onResize}>
          <p>terminal</p>
        </PanelSplitLayout>,
      )
      const root = container.querySelector(".jamat-panel-split") as HTMLElement
      root.getBoundingClientRect = () => ({ width: 1000 } as DOMRect)
      const splitter = screen.getByRole("separator", { name: "Resize split" })
      splitter.setPointerCapture = () => {}
      splitter.releasePointerCapture = () => {}
      fireEvent.pointerDown(splitter, { pointerId: 1, clientX: 500 })
      fireEvent.pointerMove(splitter, { pointerId: 1, clientX: 400 })
      expect(onResize).toHaveBeenCalledWith(0.6)
      fireEvent.pointerUp(splitter, { pointerId: 1 })
      fireEvent.pointerMove(splitter, { pointerId: 1, clientX: 100 })
      expect(onResize).toHaveBeenCalledTimes(1)
    })

    it("resizes from the keyboard in both directions", () =>
    {
      const onResize = vi.fn<(ratio: number) => void>()
      render(
        <PanelSplitLayout ratio={0.5} strip={<div />} pane={<p>document</p>} onResize={onResize}>
          <p>terminal</p>
        </PanelSplitLayout>,
      )
      const splitter = screen.getByRole("separator", { name: "Resize split" })
      fireEvent.keyDown(splitter, { key: "ArrowLeft" })
      fireEvent.keyDown(splitter, { key: "ArrowRight" })
      fireEvent.keyDown(splitter, { key: "Enter" })
      expect(onResize.mock.calls.map((call) => call[0])).toEqual([0.52, 0.48])
    })

    it("keeps the content slot mounted while an empty pane hides its splitter", () =>
    {
      const terminal = <p>terminal</p>
      const { container, rerender } = render(
        <PanelSplitLayout ratio={0.5} strip={<div />} pane={null} onResize={() => {}}>
          {terminal}
        </PanelSplitLayout>,
      )
      const before = screen.getByText("terminal")
      expect(container.querySelector(".jamat-panel-split__pane")).toBeNull()

      rerender(
        <PanelSplitLayout ratio={0.5} strip={<div />} pane={<p>document</p>} onResize={() => {}}>
          {terminal}
        </PanelSplitLayout>,
      )

      expect(screen.getByText("terminal")).toBe(before)
      expect(container.querySelector(".jamat-panel-split__pane")).not.toBeNull()
    })

    it("guards PanelSplitStrip switch and close through beforeLeave", async () =>
    {
      const items = [itemFixture("a.md"), itemFixture("b.md")]
      const onActivate = vi.fn()
      const onClose = vi.fn()
      const beforeLeave = vi.fn<(_key: string) => Promise<boolean>>()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)

      render(
        <PanelSplitStrip
          items={items}
          active="key:a.md"
          preview={null}
          onActivate={onActivate}
          onKeepOpen={vi.fn()}
          onSetPinned={vi.fn()}
          onReload={vi.fn()}
          onCopyPath={vi.fn()}
          onCopyId={vi.fn()}
          onClose={onClose}
          onDetach={vi.fn()}
          beforeLeave={beforeLeave}
        />,
      )

      fireEvent.click(screen.getByRole("tab", { name: /b\.md/ }))
      await act(async () => { await Promise.resolve() })
      expect(beforeLeave).toHaveBeenCalledWith("key:a.md")
      expect(onActivate).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole("tab", { name: /b\.md/ }))
      await act(async () => { await Promise.resolve() })
      expect(onActivate).toHaveBeenCalledWith("key:b.md")

      fireEvent.click(screen.getByRole("button", { name: "Close a.md" }))
      await act(async () => { await Promise.resolve() })
      expect(onClose).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole("button", { name: "Close a.md" }))
      await act(async () => { await Promise.resolve() })
      expect(onClose).toHaveBeenCalledWith("key:a.md")
    })
  })
})

it("restores only target-matching split items, treating legacy items as local", () =>
{
  const local = PanelSplitParams.workflowItemOf("same")
  const target = { kind: "remote", remoteEndpointId: "peer-a", sessionId: "same" } as const
  const remote = PanelSplitParams.workflowItemOf("same", target)
  const split = { items: [local, remote], active: remote.key, history: [] }
  expect(PanelSplitParams.of({ sessionId: "same", split }).items).toEqual([local])
  expect(PanelSplitParams.of({ target, split }).items).toEqual([remote])
  expect(PanelSplitParams.of({ target: { ...target, remoteEndpointId: "peer-b" }, split }).items).toEqual([])
})
