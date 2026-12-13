import type { TabWindowRouter } from "../shell/tabWindowRouter"
import { ServiceTabRequestsIpc } from "../../../app-orchestrator/app/tabs/serviceTabRequestsIpc"
import { bindService, callerSource } from "../shared/serviceIpcTestHarness"
import type { WebContents } from "electron"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { AppClientUiIpcInvokeMap } from "../../shared/appClientUiIpc"
import type { TabTransferLease, TabTransferPayload, WorkspacePanelPresence } from "../../shared/tabTransfer"
import { TerminalTargetCodec } from "../../shared/terminalTarget"
import type { WorkspaceWindows } from "../shell/workspaceWindows"
import { ServiceTabsIpc } from "./serviceTabsIpc"
import type { TabControlBroker } from "../../../app-orchestrator/app/tabs/tabControlBroker"
import type { TabTransferBroker } from "./tabTransferBroker"
import { WorkspacePanelIndex } from "./workspacePanelIndex"

const ipcMainMock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}))

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) =>
    {
      ipcMainMock.handlers.set(channel, handler)
    },
  },
}))

class FakeWindows
{
  readonly mainSender = { id: 1 } as unknown as WebContents
  readonly holderSender = { id: 2 } as unknown as WebContents
  readonly otherSender = { id: 3 } as unknown as WebContents
  readonly focused: string[] = []
  readonly published: { windowId: string; channel: string; args: unknown[] }[] = []
  readonly rejected = new Set<WebContents>()
  readonly ready: string[] = []
  readonly created: string[] = []

  windowIdOf(sender: WebContents): string | null
  {
    if (sender === this.mainSender) return "main"
    else if (sender === this.holderSender) return "holder"
    else if (sender === this.otherSender) return "other"
    else return null
  }

  roleOf(sender: WebContents): "main" | "holder" | null
  {
    const windowId = this.windowIdOf(sender)
    if (windowId === "main") return "main"
    else if (windowId === "holder" || windowId === "other") return "holder"
    else if (windowId === null) return null
    else throw new Error(`Unknown fake window: ${windowId}`)
  }

  acceptsRenderer(sender: WebContents): boolean
  {
    return this.windowIdOf(sender) !== null && !this.rejected.has(sender)
  }

  acceptsWindow(windowId: string): boolean
  {
    return ["main", "holder", "other", ...this.created].includes(windowId)
  }

  focusOrRecreate(windowId: string): void
  {
    this.focused.push(windowId)
  }

  publishTo(windowId: string, channel: string, ...args: unknown[]): void
  {
    this.published.push({ windowId, channel, args })
  }

  createHolder(): { windowId: string }
  {
    const windowId = `created-${this.created.length + 1}`
    this.created.push(windowId)
    return { windowId }
  }

  whenRendererReady(windowId: string): Promise<void>
  {
    this.ready.push(windowId)
    return Promise.resolve()
  }

  asRegistry(): WorkspaceWindows
  {
    return this as unknown as WorkspaceWindows
  }
}

class FakeBroker
{
  readonly started: { token: string; panel: TabTransferPayload; sourceWindowId: string }[] = []
  readonly prepared: { token: string; targetWindowId: string }[] = []
  readonly committed: { token: string; targetWindowId: string }[] = []
  readonly aborted: { token: string; targetWindowId: string }[] = []
  prepareAnswer: TabTransferLease | null = null

  start(token: string, panel: TabTransferPayload, sourceWindowId: string): void
  {
    this.started.push({ token, panel, sourceWindowId })
  }

  prepare(token: string, targetWindowId: string): Promise<TabTransferLease | null>
  {
    this.prepared.push({ token, targetWindowId })
    return Promise.resolve(this.prepareAnswer)
  }

  commit(token: string, targetWindowId: string): void
  {
    this.committed.push({ token, targetWindowId })
  }

  abort(token: string, targetWindowId: string): void
  {
    this.aborted.push({ token, targetWindowId })
  }

  asBroker(): TabTransferBroker
  {
    return this as unknown as TabTransferBroker
  }
}

class FakeControlBroker
{
  readonly openSessionTask = vi.fn<TabControlBroker["openSessionTask"]>(() => Promise.resolve({ ok: true, value: { kind: "task-opened", panelId: "remote", windowId: "holder" } }))
  readonly openSessionActions = vi.fn<TabControlBroker["openSessionActions"]>(() => Promise.resolve({ ok: true, value: { kind: "workflow-opened", panelId: "remote", windowId: "holder" } }))
  readonly acknowledgements: { windowId: string; ack: unknown }[] = []

  acknowledge(windowId: string, ack: unknown): void
  {
    this.acknowledgements.push({ windowId, ack })
  }

  asBroker(): TabControlBroker
  {
    return this as unknown as TabControlBroker
  }
}

describe("app-client-ui/app/tabs/serviceTabsIpc", () =>
{
  /*
   * Every one of these mutates the index first and announces second, so a throw from the
   * announcement leaves the two sides disagreeing with nothing to reconcile them. The claim is the
   * worst: the renderer is told its claim failed and drops the panel while the index still names the
   * window as owner, so that session can never be claimed again.
   */
  it("answers the renderer even when the presence announcement throws", async () =>
  {
    presenceFails = true

    const claimed = await invoke(windows.mainSender, "tabs:claim-panel", panel("probe:1"))

    expect(claimed).toMatchObject({ ok: true, value: { kind: "granted" } })
    expect(presenceChanges).toBe(1)
  })

  let windows: FakeWindows
  let index: WorkspacePanelIndex
  let broker: FakeBroker
  let controlBroker: FakeControlBroker
  let presenceChanges: number
  let presenceFails: boolean
  let ipc: ServiceTabsIpc

  function panel(panelId: string, sessionId: string | null = null): WorkspacePanelPresence
  {
    return {
      panelId,
      key: sessionId === null ? "probe" : "terminal",
      title: panelId,
      params: sessionId === null ? {} : { sessionId },
      sessionId,
    }
  }

  beforeEach(() =>
  {
    ipcMainMock.handlers.clear()
    windows = new FakeWindows()
    index = new WorkspacePanelIndex()
    broker = new FakeBroker()
    controlBroker = new FakeControlBroker()
    presenceChanges = 0
    presenceFails = false
    ipc = bindService(new ServiceTabsIpc(
      windows.asRegistry(),
      index,
      broker.asBroker(),
      controlBroker as unknown as TabWindowRouter,
      () =>
      {
        presenceChanges += 1
        if (presenceFails)
          throw new Error("presence publish failed")
      },
    ))
    ipc.initialize()
    bindService(new ServiceTabRequestsIpc(controlBroker.asBroker(), caller => windows.acceptsRenderer(callerSource(caller)) ? windows.windowIdOf(callerSource(caller)) : null)).initialize()
  })

  afterEach(() => vi.restoreAllMocks())

  it("admits task navigation only from a registered renderer and validates target and task tags", async () =>
  {
    const target = { kind: "remote", remoteEndpointId: "peer", sessionId: "same" } as const
    const task = { kind: "script", runId: "run" } as const
    expect(await invoke(windows.mainSender, "tabs:open-session-task", target, task, "Source script")).toEqual({ ok: true, value: undefined })
    expect(controlBroker.openSessionTask).toHaveBeenCalledExactlyOnceWith(target, task, "Source script")
    expect(await invoke(windows.mainSender, "tabs:open-session-task", target, { kind: "unknown", runId: "run" }, "Source script")).toMatchObject({ ok: false })
    windows.rejected.add(windows.holderSender)
    expect(await invoke(windows.holderSender, "tabs:open-session-task", target, task, "Source script")).toMatchObject({ ok: false })
    expect(controlBroker.openSessionTask).toHaveBeenCalledTimes(1)
  })

  it("validates agent-task references on tabs:open-session-task and rejects malformed payloads", async () =>
  {
    const target = { kind: "remote", remoteEndpointId: "peer", sessionId: "same" } as const
    expect(await invoke(windows.mainSender, "tabs:open-session-task", target, { kind: "agent-task", taskId: "t1" }, "Conflict merger"))
      .toEqual({ ok: true, value: undefined })
    expect(controlBroker.openSessionTask).toHaveBeenLastCalledWith(target, { kind: "agent-task", taskId: "t1" }, "Conflict merger")

    const maxId = "x".repeat(256)
    expect(await invoke(windows.mainSender, "tabs:open-session-task", { kind: "local", sessionId: "same" }, { kind: "agent-task", taskId: maxId }, "Task"))
      .toEqual({ ok: true, value: undefined })
    expect(controlBroker.openSessionTask).toHaveBeenCalledTimes(2)

    for (const bad of [
      { kind: "agent-task" },
      { kind: "agent-task", taskId: "" },
      { kind: "agent-task", taskId: "x".repeat(257) },
      { kind: "agent-task", taskId: "t1", extra: true },
      { kind: "agent-task", taskId: 42 },
    ])
      expect(await invoke(windows.mainSender, "tabs:open-session-task", target, bad, "Conflict merger")).toMatchObject({ ok: false })
    expect(controlBroker.openSessionTask).toHaveBeenCalledTimes(2)
  })

  function invoke(
    sender: WebContents,
    channel: keyof AppClientUiIpcInvokeMap,
    ...args: unknown[]
  ): Promise<unknown>
  {
 return Promise.resolve().then(() =>
 {
    const handler = ipcMainMock.handlers.get(channel)
    if (!handler) throw new Error(`No handler for ${channel}`)
    return handler({ sender }, ...args)
  })
}

  it("registers every channel it declares", () =>
  {
    expect([...ipcMainMock.handlers.keys()].sort())
      .toEqual(Object.keys({ ...ServiceTabsIpc.channelsConst, ...ServiceTabRequestsIpc.channelsConst }).sort())
  })

  it("routes Session actions only from an admitted workspace sender", async () =>
  {
    const target = { kind: "remote", remoteEndpointId: "peer", sessionId: "session" } as const
    expect(await invoke(windows.mainSender, "tabs:open-session-actions", target)).toEqual({ ok: true, value: undefined })
    expect(controlBroker.openSessionActions).toHaveBeenCalledWith(target)
    windows.rejected.add(windows.holderSender)
    expect(await invoke(windows.holderSender, "tabs:open-session-actions", target)).toMatchObject({ ok: false })
    expect(controlBroker.openSessionActions).toHaveBeenCalledTimes(1)
  })

  it("routes a tab control acknowledgement with the renderer identity", async () =>
  {
    const ack = {
      requestId: "request-1",
      result: { kind: "opened" as const, panelId: "terminal:session-1" },
    }
    expect(await invoke(windows.holderSender, "tabs:control-ack", ack))
      .toEqual({ ok: true, value: undefined })
    expect(controlBroker.acknowledgements).toEqual([{ windowId: "holder", ack }])
  })

  it("grants a new claim and focuses the owner of a duplicate", async () =>
  {
    expect(await invoke(windows.mainSender, "tabs:claim-panel", panel("probe:1")))
      .toEqual({ ok: true, value: { kind: "granted" } })

    expect(await invoke(windows.holderSender, "tabs:claim-panel", panel("probe:1")))
      .toEqual({
        ok: true,
        value: { kind: "owned", windowId: "main", panelId: "probe:1" },
      })
    expect(windows.focused).toEqual(["main"])
    expect(windows.published).toEqual([
      {
        windowId: "main",
        channel: "tabs:activate-panel",
        args: ["probe:1", {}, "probe:1"],
      },
    ])
  })

  it("focuses an existing terminal without replacing its renderer-owned split parameters", async () =>
  {
    const target = { kind: "local" as const, sessionId: "session-1" }
    const terminal: WorkspacePanelPresence = {
      panelId: "terminal:session-1",
      key: "terminal",
      title: "Session 001",
      params: TerminalTargetCodec.params(target),
      sessionId: "session-1",
    }
    expect(await invoke(windows.holderSender, "tabs:claim-panel", terminal))
      .toMatchObject({ ok: true, value: { kind: "granted" } })

    expect(await invoke(windows.mainSender, "tabs:claim-panel", terminal))
      .toMatchObject({
        ok: true,
        value: { kind: "owned", windowId: "holder", panelId: "terminal:session-1" },
      })
    expect(windows.published).toEqual([{
      windowId: "holder",
      channel: "tabs:activate-panel",
      args: ["terminal:session-1"],
    }])
  })

  it("returns a real refusal for an unknown or closing renderer", async () =>
  {
    const unknown = { id: 99 } as unknown as WebContents
    expect(await invoke(unknown, "tabs:claim-panel", panel("probe:1")))
      .toEqual({ ok: true, value: { kind: "refused", detail: "Unknown workspace renderer" } })
    windows.rejected.add(windows.holderSender)
    expect(await invoke(windows.holderSender, "tabs:claim-panel", panel("probe:2")))
      .toEqual({
        ok: true,
        value: { kind: "refused", detail: "The workspace window is closing" },
      })
    expect(index.entries()).toEqual([])
  })

  it("reconciles in arrival order and rejects every panel from a closing renderer", async () =>
  {
    expect(await invoke(windows.mainSender, "tabs:reconcile-panels", [panel("probe:1")]))
      .toEqual({
        ok: true,
        value: { acceptedPanelIds: ["probe:1"], rejectedPanelIds: [] },
      })
    expect(await invoke(windows.holderSender, "tabs:reconcile-panels", [
      panel("probe:1"),
      panel("probe:2"),
    ])).toEqual({
      ok: true,
      value: { acceptedPanelIds: ["probe:2"], rejectedPanelIds: ["probe:1"] },
    })

    windows.rejected.add(windows.otherSender)
    expect(await invoke(windows.otherSender, "tabs:reconcile-panels", [panel("probe:3")]))
      .toEqual({
        ok: true,
        value: { acceptedPanelIds: [], rejectedPanelIds: ["probe:3"] },
      })
  })

  it("releases during teardown and publishes changes to active presence", async () =>
  {
    await invoke(windows.holderSender, "tabs:claim-panel", panel("probe:1"))
    windows.rejected.add(windows.holderSender)
    expect(await invoke(windows.holderSender, "tabs:set-active-panel", "probe:1"))
      .toEqual({ ok: true, value: undefined })
    expect(await invoke(windows.holderSender, "tabs:release-panel", "probe:1"))
      .toEqual({ ok: true, value: undefined })

    expect(index.entries()).toEqual([])
    expect(presenceChanges).toBe(3)
  })

  it("routes close and restart events to the panel owners", async () =>
  {
    index.claimOpen("main", panel("regular", "session-1"))
    index.claimOpen("holder", panel("other", "session-2"))

    await invoke(windows.mainSender, "tabs:close-terminal-panel", "session-1")
    await invoke(windows.mainSender, "tabs:close-terminal-panel", "session-2")
    await invoke(windows.mainSender, "tabs:publish-terminal-restarted", "session-1")

    expect(windows.published).toEqual([
      { windowId: "main", channel: "tabs:close-panel", args: ["regular"] },
      { windowId: "holder", channel: "tabs:close-panel", args: ["other"] },
      { windowId: "main", channel: "tabs:terminal-restarted", args: ["session-1"] },
    ])
  })

  // A session that removed itself after its worktree ended: no renderer asked, so main closes it.
  it("closes the panels of a target for main itself", () =>
  {
    index.claimOpen("holder", panel("ended", "session-3"))

    ipc.closeTerminalPanels("session-3")

    expect(windows.published).toEqual([{ windowId: "holder", channel: "tabs:close-panel", args: ["ended"] }])
  })

  describe("a collapsed script run", () =>
  {
    const toParent = { target: { kind: "local" as const, sessionId: "parent-1" }, title: "Work - 014" }

    // An install that went into its parent's history: the window drawing it draws the parent there instead.
    it("hands the panels of a collapsed run to its parent", () =>
    {
      index.claimOpen("holder", panel("install", "run-1"))
      index.claimOpen("main", panel("agent", "parent-1"))

      ipc.scriptRunCollapsed("run-1", toParent)

      expect(windows.published).toEqual([{
        windowId: "holder",
        channel: "tabs:hand-off-panel",
        args: ["install", { sessionId: "parent-1" }, "Work - 014"],
      }])
    })

    it("closes the panels of a collapsed run that goes to nobody", () =>
    {
      index.claimOpen("holder", panel("resolver", "run-1"))

      ipc.scriptRunCollapsed("run-1", null)

      expect(windows.published).toEqual([{ windowId: "holder", channel: "tabs:close-panel", args: ["resolver"] }])
    })

    it("publishes no hand-off when no window draws the run", () =>
    {
      index.claimOpen("main", panel("agent", "parent-1"))

      ipc.scriptRunCollapsed("run-1", toParent)

      expect(windows.published).toEqual([])
    })

    // A stale Scripts menu, or a click between the collapse and the next snapshot.
    it("refuses a later claim of the run while its parent has no tab", async () =>
    {
      ipc.scriptRunCollapsed("run-1", toParent)

      expect(await invoke(windows.mainSender, "tabs:claim-panel", panel("install", "run-1")))
        .toMatchObject({ ok: true, value: { kind: "refused" } })
      expect(index.ownerOf("install")).toBeNull()
    })

    it("answers a later claim of the run with the tab its parent has, without raising it on a hand-off", async () =>
    {
      index.claimOpen("holder", panel("agent", "parent-1"))
      ipc.scriptRunCollapsed("run-1", toParent)

      expect(await invoke(windows.mainSender, "tabs:claim-panel", panel("install", "run-1")))
        .toMatchObject({ ok: true, value: { kind: "owned", windowId: "holder", panelId: "agent" } })
      expect(windows.focused).toEqual(["holder"])
      expect(windows.published).toEqual([{ windowId: "holder", channel: "tabs:activate-panel", args: ["agent"] }])

      expect(await invoke(windows.mainSender, "tabs:claim-panel", panel("install", "run-1"), false))
        .toMatchObject({ ok: true, value: { kind: "owned" } })
      expect(windows.focused).toEqual(["holder"])
      expect(index.ownerOf("install")).toBeNull()
    })

    it("refuses a run that closed instead of going to its parent", async () =>
    {
      index.claimOpen("holder", panel("agent", "parent-1"))
      ipc.scriptRunCollapsed("run-1", null)

      expect(await invoke(windows.mainSender, "tabs:claim-panel", panel("resolver", "run-1")))
        .toMatchObject({ ok: true, value: { kind: "refused" } })
    })

    // A restored window whose layout still holds the tab of a run that collapsed while it was gone.
    it("rejects the run tab of a restored layout and keeps the rest", async () =>
    {
      ipc.scriptRunCollapsed("run-1", toParent)

      expect(await invoke(windows.mainSender, "tabs:reconcile-panels", [panel("install", "run-1"), panel("agent", "parent-1")]))
        .toEqual({ ok: true, value: { acceptedPanelIds: ["agent"], rejectedPanelIds: ["install"] } })
      expect(index.ownerOf("install")).toBeNull()
    })

    // Dragged into another window while the hand-off went to the window it left.
    it("hands off a run tab that arrives by transfer after the collapse", async () =>
    {
      index.claimOpen("main", panel("install", "run-1"))
      ipc.scriptRunCollapsed("run-1", toParent)
      windows.published.length = 0
      index.transfer("main", "holder", panel("install", "run-1"))

      await invoke(windows.holderSender, "tabs:transfer-commit", "token-1")

      expect(windows.published).toEqual([{
        windowId: "holder",
        channel: "tabs:hand-off-panel",
        args: ["install", { sessionId: "parent-1" }, "Work - 014"],
      }])
    })

    it("remembers only the newest collapsed runs", async () =>
    {
      for (let n = 0; n <= 64; n += 1)
        ipc.scriptRunCollapsed(`run-${n}`, null)

      expect(await invoke(windows.mainSender, "tabs:claim-panel", panel("oldest", "run-0")))
        .toMatchObject({ ok: true, value: { kind: "granted" } })
      expect(await invoke(windows.mainSender, "tabs:claim-panel", panel("newest", "run-1")))
        .toMatchObject({ ok: true, value: { kind: "refused" } })
    })
  })

  it("routes a remote target only to the window that owns that endpoint session", async () =>
  {
    const target = { kind: "remote" as const, remoteEndpointId: "endpoint-a", sessionId: "session-1" }
    const panelId = "terminal:remote-a"
    index.claimOpen("holder", {
      panelId,
      key: "terminal",
      title: "Remote session",
      params: TerminalTargetCodec.params(target),
      sessionId: null,
    })
    const targetKey = TerminalTargetCodec.key(target)

    await invoke(windows.mainSender, "tabs:close-terminal-panel", targetKey)
    await invoke(windows.mainSender, "tabs:publish-terminal-restarted", targetKey)

    expect(windows.published).toEqual([
      { windowId: "holder", channel: "tabs:close-panel", args: [panelId] },
      { windowId: "holder", channel: "tabs:terminal-restarted", args: [targetKey] },
    ])
  })

  it("allows only main to read global sessions or route a close", async () =>
  {
    index.claimOpen("holder", panel("drawn", "session-1"))

    expect(await invoke(windows.mainSender, "tabs:open-session-ids"))
      .toEqual({ ok: true, value: ["session-1"] })
    for (const channel of [
      "tabs:open-session-ids",
      "tabs:close-terminal-panel",
    ] as const)
      expect(await invoke(windows.holderSender, channel, "session-1"))
        .toEqual({ ok: false, error: "This tabs operation is main-only" })
  })

  // `session.restart` is a `windowScope: 'any'` command with an accelerator, so a holder runs it
  // like any other window. Refusing the announcement after the restart already happened left
  // every panel of that session attached to a runtime that had just been replaced.
  it("lets a holder announce a restart of a session it draws", async () =>
  {
    index.claimOpen("holder", panel("drawn", "session-1"))

    expect(await invoke(windows.holderSender, "tabs:publish-terminal-restarted", "session-1"))
      .toEqual({ ok: true, value: undefined })
    expect(windows.published).toContainEqual({
      windowId: "holder",
      channel: "tabs:terminal-restarted",
      args: ["session-1"],
    })
  })

  it("routes drag registration and the three transfer phases through the sender window", async () =>
  {
    const payload = panel("probe:1")
    broker.prepareAnswer = { token: "token-1", panel: payload }

    await invoke(windows.mainSender, "tabs:drag-started", "token-1", payload)
    expect(await invoke(windows.holderSender, "tabs:transfer-prepare", "token-1"))
      .toEqual({ ok: true, value: broker.prepareAnswer })
    await invoke(windows.holderSender, "tabs:transfer-commit", "token-1")
    await invoke(windows.holderSender, "tabs:transfer-abort", "token-2")

    expect(broker.started).toEqual([
      { token: "token-1", panel: payload, sourceWindowId: "main" },
    ])
    expect(broker.prepared).toEqual([{ token: "token-1", targetWindowId: "holder" }])
    expect(broker.committed).toEqual([{ token: "token-1", targetWindowId: "holder" }])
    expect(broker.aborted).toEqual([{ token: "token-2", targetWindowId: "holder" }])
    expect(presenceChanges).toBe(1)
  })

  it("does not fail commit after the broker mutated ownership when presence publishing fails", async () =>
  {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    presenceFails = true

    expect(await invoke(windows.holderSender, "tabs:transfer-commit", "token-1"))
      .toEqual({ ok: true, value: undefined })
    expect(broker.committed).toEqual([{ token: "token-1", targetWindowId: "holder" }])
    expect(presenceChanges).toBe(1)
  })

  it("rejects a transfer from an unknown, closing or welcome source", async () =>
  {
    const unknown = { id: 99 } as unknown as WebContents
    expect(await invoke(unknown, "tabs:drag-started", "token", panel("probe:1")))
      .toEqual({ ok: false, error: "Unknown workspace renderer" })
    windows.rejected.add(windows.mainSender)
    expect(await invoke(windows.mainSender, "tabs:drag-started", "token", panel("probe:1")))
      .toEqual({ ok: false, error: "The workspace window is closing: main" })
    windows.rejected.delete(windows.mainSender)
    expect(await invoke(windows.mainSender, "tabs:drag-started", "token", {
      ...panel("welcome:{}"),
      key: "welcome",
    })).toEqual({ ok: false, error: "The welcome panel cannot be transferred" })
    expect(broker.started).toEqual([])
  })

  it("moves a panel to a new holder only after its renderer is ready", async () =>
  {
    const payload = panel("probe:1")

    expect(await invoke(windows.mainSender, "tabs:move-panel", payload, { kind: "newWindow" }))
      .toEqual({ ok: true, value: undefined })

    expect(windows.created).toEqual(["created-1"])
    expect(windows.ready).toEqual(["created-1"])
    expect(broker.started).toHaveLength(1)
    expect(broker.started[0]).toMatchObject({ panel: payload, sourceWindowId: "main" })
    expect(windows.published).toEqual([
      { windowId: "created-1", channel: "tabs:transfer-in", args: [broker.started[0]?.token] },
    ])
  })

  it("does not create a holder for welcome and ignores a self-targeted move", async () =>
  {
    await invoke(windows.mainSender, "tabs:move-panel", {
      ...panel("welcome:{}"),
      key: "welcome",
    }, { kind: "newWindow" })
    await invoke(windows.mainSender, "tabs:move-panel", panel("probe:1"), {
      kind: "window",
      windowId: "main",
    })

    expect(windows.created).toEqual([])
    expect(broker.started).toEqual([])
    expect(windows.focused).toEqual(["main"])
  })
})
