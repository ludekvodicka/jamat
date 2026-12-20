import { act, cleanup, render, waitFor } from "@testing-library/react"
import { createElement, useEffect } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { RemoteConnectionsSnapshot } from "../../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import type { RemoteFileRequest } from "../../../../lib-orchestrator/remoteControl/remoteContentApi.types"
import { FileViewerLimits } from "../../../../lib-orchestrator/fileViewer/fileViewerLimits"
import type { SessionInfo, SessionWorkflowAction, SessionsSnapshot } from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { UnsavedEditsContext, UnsavedEditsRegistry } from "../../fileViewer/unsavedEditsRegistry"
import { SnapshotStore } from "../../ipc/snapshotStore"
import { SessionContentPanel } from "./sessionContentPanel"
import { SessionWorkspaceProviders } from "./sessionWorkspaceProviders"

const target = { kind: "remote", remoteEndpointId: "peer", sessionId: "session" } as const
function info(summary: string): SessionInfo
{
  return { sessionId: "session", actions: { sections: [{ workflowId: "workflow", summary, actions: [{ id: "keep" }] }] } } as SessionInfo
}
function fixture()
{
  let epoch = "one"
  let serial = 1
  let session = info("First")
  let legacy = false
  let status = "connected"
  let optionalOperations: string[] | undefined
  let peerSessions: Array<{ sessionId: string }> = [{ sessionId: "session" }]
  const readView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: { revision: 1, session: structuredClone(session) } } }))
  const pressAction = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: null } }))
  const closeView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: null } }))
  const openView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: { viewId: epoch, epoch, viewerId: epoch, sessionId: "session" } } }))
  const selectSession = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: null } }))
  const openSessionTask = vi.fn(() => Promise.resolve({ ok: true, value: undefined }))
  const openSessionActions = vi.fn(() => Promise.resolve({ ok: true, value: undefined }))
  vi.stubGlobal("appClient", {
    remote: { readView, pressAction, closeView, openView, selectSession },
    tabs: { openSessionTask, openSessionActions },
  })
  const remote = new SnapshotStore<RemoteConnectionsSnapshot>("fixture", {
    read: () => Promise.resolve({ ok: true, value: { revision: serial, inbound: [], outbound: [{ remoteEndpointId: "peer", status, connectionId: epoch,
      workspaceCapabilities: legacy ? [] : ["session-workspace.read", "session-workspace.views", "session-workspace.actions", "session-workspace.files", "session-workspace.tasks"],
      ...(optionalOperations === undefined ? {} : { optionalOperations }),
      sessions: { revision: 1, sessions: peerSessions } as SessionsSnapshot,
    }] } as unknown as RemoteConnectionsSnapshot }), subscribe: () => () => {}, reportError: vi.fn(),
  })
  return { remote, readView, pressAction, closeView, openView, selectSession, openSessionTask, openSessionActions,
    change: () => { epoch = "two"; serial++; session = info("Second"); remote.refresh() },
    legacy: () => { legacy = true; serial++; remote.refresh() },
    setOptionalOperations: (operations: string[] | undefined) => { optionalOperations = operations; serial++; remote.refresh() },
    setPeerSessions: (sessions: Array<{ sessionId: string }>) => { peerSessions = sessions; serial++; remote.refresh() },
    setSession: (next: SessionInfo) => { session = next },
    /** The order the gateway reports a redial in: the new connection id first, `connected` after it. */
    redial: (next: "connecting" | "connected") => { epoch = "two"; status = next; serial++; remote.refresh() },
  }
}

describe("remote workspace composition", () =>
{
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })
  it.each(["timeout", "unavailable", "forbidden"] as const)("retains %s when opening a review view fails", async (code) =>
  {
    const f = fixture(), stop = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    f.remote.current().snapshot!.outbound[0].workspaceCapabilities = ["session-workspace.views", "session-workspace.reviews", "session-workspace.changes"]
    const requestReviews = vi.fn()
    Object.assign(window.appClient.remote, { openView: vi.fn(() => Promise.resolve({ ok: true, value: { ok: false, error: { code, detail: "Opening failed" } } })), requestReviews })
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    try
    {
      const answer = await workspace.reviews!.versioning.openDraft("session", "svn", "Q:/source")
      expect(answer).toMatchObject({ ok: false })
      if (code === "forbidden") expect(answer).not.toHaveProperty("channelLost")
      else expect(answer).toMatchObject({ channelLost: { accepted: false } })
      expect(requestReviews).not.toHaveBeenCalled()
    }
    finally { workspace.dispose(); stop() }
  })
  it("preserves displayed action identity across equal rereads and refreshes a new epoch at the same source revision", async () =>
  {
    const f = fixture()
    const stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    const stopWorkspace = workspace.start()
    const stop = workspace.sessions!.start()
    await waitFor(() => expect(workspace.sessions!.current().snapshot?.sessions[0]?.actions?.sections[0].summary).toBe("First"))
    const first = workspace.sessions!.current().snapshot!
    const action = first.sessions[0].actions!.sections[0].actions[0]
    workspace.sessions!.refresh()
    await waitFor(() => expect(f.readView).toHaveBeenCalledTimes(2))
    expect(workspace.sessions!.current().snapshot).toBe(first)
    expect(await workspace.actions(vi.fn(), () => null).press(action, {})).toEqual({ kind: "done" })
    expect(f.pressAction).toHaveBeenCalledWith("peer", "one", expect.objectContaining({ revision: 1, workflowId: "workflow", actionId: "keep" }), expect.any(String))
    f.change()
    await waitFor(() => expect(workspace.sessions!.current().snapshot?.sessions[0]?.actions?.sections[0].summary).toBe("Second"))
    expect(workspace.sessions!.current().snapshot!.revision).toBeGreaterThan(first.revision)
    expect(f.openView).toHaveBeenCalledTimes(2)
    stop(); stopWorkspace(); stopRemote()
    await waitFor(() => expect(f.closeView).toHaveBeenCalledWith("peer", "two"))
  })
  // A file pane remounts on contentRevision; one reloaded while the new connection was not yet
  // `connected` read "Remote session is offline" and stayed there after the connection came up.
  it("reloads the workspace content when a redialed connection becomes connected, not when it is named", async () =>
  {
    const f = fixture()
    const stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    const stopWorkspace = workspace.start()
    const before = workspace.contentRevision()
    f.redial("connecting")
    await waitFor(() => expect(f.remote.current().snapshot!.outbound[0].status).toBe("connecting"))
    const offline = workspace.contentRevision()
    expect(offline).toBe(before + 1)
    f.redial("connected")
    await waitFor(() => expect(workspace.contentRevision()).toBe(offline + 1))
    stopWorkspace(); stopRemote()
  })
  it("refuses unsupported workspace features without calling a local owner or opening a view", async () =>
  {
    const f = fixture()
    const stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    f.legacy()
    await waitFor(() => expect(f.remote.current().snapshot!.revision).toBe(2))
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    expect(workspace.status()).toContain("does not support Session actions")
    expect(workspace.files).toBeNull()
    expect(workspace.tasks).toBeNull()
    expect(workspace.reviews).toBeNull()
    expect(await workspace.actions(vi.fn(), () => null).press({ id: "keep" } as SessionWorkflowAction, {})).toMatchObject({ kind: "refused" })
    expect(f.openView).not.toHaveBeenCalled()
    stopRemote()
  })

  it("reacquires file-only views on reconnect and holds them when action polling stops", async () =>
  {
    const f = fixture()
    const stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const mediaResource = vi.fn(() => Promise.resolve({ ok: true, value: { ok: false, code: "not-found", detail: "fixture" } }))
    Object.assign(window.appClient.remote, { mediaResource })
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    const stopWorkspace = workspace.start()
    await workspace.files!.viewer.mediaResource("document")
    expect(workspace.files!.viewer.toggleTask).toBeUndefined()
    expect(f.openView).toHaveBeenCalledTimes(1)
    f.change()
    await waitFor(() => expect(workspace.contentRevision()).toBeGreaterThan(0))
    await workspace.files!.viewer.mediaResource("document")
    expect(f.openView).toHaveBeenCalledTimes(2)
    const stopActions = workspace.sessions!.start()
    await waitFor(() => expect(f.readView).toHaveBeenCalled())
    const before = f.closeView.mock.calls.length
    stopActions()
    expect(f.closeView.mock.calls.length).toBe(before)
    stopWorkspace()
    await waitFor(() => expect(f.closeView).toHaveBeenCalledWith("peer", "two"))
    stopRemote()
  })
  it("isolates equal task IDs and retires held callbacks on reconnect and dispose", async () =>
  {
    const f = fixture(), stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const requestTasks = vi.fn((_endpoint: string, viewId: string, request: unknown) =>
    {
      const value = { sessionId: "session", request, result: { ok: true, value: { state: "succeeded", source: "log", lines: [viewId], terminal: null } } }
      const bytes = new TextEncoder().encode(JSON.stringify(value))
      return Promise.resolve({ ok: true, value: { ok: true, value: { transferId: "same", version: "same", offset: 0, totalBytes: bytes.length,
        base64: btoa(String.fromCharCode(...bytes)) } } })
    })
    Object.assign(window.appClient.remote, { requestTasks })
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote), stop = workspace.start(), old = workspace.tasks!
    expect(await old.scriptOutput({ sessionId: "session", runId: "same-run" })).toMatchObject({ ok: true, value: { ok: true, value: { lines: ["one"] } } })
    f.change()
    await waitFor(() => expect(workspace.contentRevision()).toBe(1))
    const calls = requestTasks.mock.calls.length
    expect(await old.scriptOutput({ sessionId: "session", runId: "same-run" })).toMatchObject({ ok: false })
    expect(requestTasks).toHaveBeenCalledTimes(calls)
    const fresh = workspace.tasks!
    expect(await fresh.scriptOutput({ sessionId: "session", runId: "same-run" })).toMatchObject({ ok: true, value: { ok: true, value: { lines: ["two"] } } })
    expect(await fresh.scriptOutput({ sessionId: "foreign", runId: "same-run" })).toMatchObject({ ok: false })
    stop()
    expect(await fresh.scriptOutput({ sessionId: "session", runId: "same-run" })).toMatchObject({ ok: false })
    expect(requestTasks).toHaveBeenCalledTimes(2)
    stopRemote()
  })

  it("gates agentTasks on agentTasks.read, keeps the same ports across equal operations, and rebuilds on change", async () =>
  {
    const f = fixture(), stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    try
    {
      expect(workspace.agentTasks).toBeNull()

      f.setOptionalOperations(["agentTasks.read"])
      await waitFor(() => expect(f.remote.current().snapshot!.revision).toBe(2))
      const first = workspace.agentTasks
      expect(first).not.toBeNull()
      expect(first!.cancel).toBeUndefined()

      f.setOptionalOperations(["agentTasks.read"])
      await waitFor(() => expect(f.remote.current().snapshot!.revision).toBe(3))
      expect(workspace.agentTasks).toBe(first)

      f.setOptionalOperations(["agentTasks.read", "agentTasks.cancel"])
      await waitFor(() => expect(f.remote.current().snapshot!.revision).toBe(4))
      const rebuilt = workspace.agentTasks
      expect(rebuilt).not.toBeNull()
      expect(rebuilt).not.toBe(first)
      expect(rebuilt!.cancel).toBeDefined()

      f.setOptionalOperations([])
      await waitFor(() => expect(f.remote.current().snapshot!.revision).toBe(5))
      expect(workspace.agentTasks).toBeNull()
    }
    finally { workspace.dispose(); stopRemote() }
  })

  it("routes remote agent steps and open-merger to openSessionTask unless runId is a peer session or agentTasks is null", async () =>
  {
    const f = fixture()
    const mergerTaskAction = { id: "open-merger", runId: "task-1" } as SessionWorkflowAction
    const mergerSessionAction = { id: "open-merger", runId: "peer-session" } as SessionWorkflowAction
    f.setSession({ sessionId: "session", actions: { sections: [{ workflowId: "workflow", summary: "Merging", actions: [mergerTaskAction, mergerSessionAction] }] } } as SessionInfo)
    f.setPeerSessions([{ sessionId: "session" }, { sessionId: "peer-session" }])
    f.setOptionalOperations(["agentTasks.read"])
    const stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    const stopWorkspace = workspace.start()
    const stopSessions = workspace.sessions!.start()
    await waitFor(() => expect(workspace.sessions!.current().snapshot?.sessions[0]?.actions?.sections[0].actions).toHaveLength(2))
    const actions = workspace.sessions!.current().snapshot!.sessions[0].actions!.sections[0].actions
    const report = vi.fn()
    const ports = workspace.actions(report, () => null)
    try
    {
      // Agent task id not in peer sessions routes to openSessionTask.
      ports.openStep({ kind: "agent", runId: "task-1" }, "Conflict merger")
      await waitFor(() => expect(report).toHaveBeenCalledWith(null))
      expect(f.openSessionTask).toHaveBeenCalledWith(target, { kind: "agent-task", taskId: "task-1" }, "Conflict merger")
      expect(await ports.press(actions[0], {})).toEqual({ kind: "done" })
      expect(f.openSessionTask).toHaveBeenLastCalledWith(target, { kind: "agent-task", taskId: "task-1" }, "Merger")
      expect(f.selectSession).not.toHaveBeenCalled()
      expect(f.openSessionActions).not.toHaveBeenCalled()

      // A runId already present in peer sessions falls back to selectSession + openSessionActions.
      f.openSessionTask.mockClear()
      report.mockClear()
      ports.openStep({ kind: "agent", runId: "peer-session" }, "Conflict merger")
      await waitFor(() => expect(report).toHaveBeenCalledWith(null))
      expect(f.selectSession).toHaveBeenCalledWith("peer", "peer-session")
      expect(f.openSessionActions).toHaveBeenCalledWith({ ...target, sessionId: "peer-session" })
      expect(await ports.press(actions[1], {})).toEqual({ kind: "done" })
      expect(f.openSessionTask).not.toHaveBeenCalled()

      // Without agentTasks.read, task ids also fall back to selectSession + openSessionActions.
      f.selectSession.mockClear()
      f.openSessionActions.mockClear()
      report.mockClear()
      f.setOptionalOperations([])
      await waitFor(() => expect(workspace.agentTasks).toBeNull())
      ports.openStep({ kind: "agent", runId: "task-1" }, "Conflict merger")
      await waitFor(() => expect(report).toHaveBeenCalledWith(null))
      expect(f.selectSession).toHaveBeenCalledWith("peer", "task-1")
      expect(f.openSessionActions).toHaveBeenCalledWith({ ...target, sessionId: "task-1" })
      expect(await ports.press(actions[0], {})).toEqual({ kind: "done" })
      expect(f.selectSession).toHaveBeenCalledTimes(2)
      expect(f.openSessionActions).toHaveBeenCalledTimes(2)
      expect(f.openSessionTask).not.toHaveBeenCalled()
    }
    finally { stopSessions(); stopWorkspace(); stopRemote() }
  })

})


it("opens a shared source review from the remote sidebar without the local commit bridge", async () =>
{
  const f = fixture()
  const stop = f.remote.start()
  await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
  f.remote.current().snapshot!.outbound[0].workspaceCapabilities = [...f.remote.current().snapshot!.outbound[0].workspaceCapabilities!,
    "session-workspace.commands", "session-workspace.reviews", "session-workspace.changes"]
  const requestReviews = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: { transferId: "transfer", version: "v", offset: 0, eof: true,
    totalBytes: 1, base64: Buffer.from(JSON.stringify({ ok: true, value: { draftId: "review", scopeRoot: "Q:/source", title: "Commit SVN" }, messageApplied: false })).toString("base64") } } }))
  const bytes = Buffer.from(JSON.stringify({ ok: true, value: { draftId: "review", scopeRoot: "Q:/source", title: "Commit SVN" }, messageApplied: false }))
  requestReviews.mockResolvedValue({ ok: true, value: { ok: true, value: { transferId: "transfer", version: "v", offset: 0, eof: true, totalBytes: bytes.length, base64: bytes.toString("base64") } } })
  const local = vi.fn()
  Object.assign(window.appClient, { versioning: { openCommitTab: local } })
  Object.assign(window.appClient.remote, { requestReviews })
  const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
  expect(await workspace.openCommit("svn", ".")).toBeNull()
  expect(requestReviews).toHaveBeenCalledWith("peer", "one", { kind: "create", vcs: "svn", openId: expect.any(String) as unknown })
  expect(local).not.toHaveBeenCalled()
  workspace.dispose(); stop()
})

describe("remote file editing capability and reconnect survival (U7, V11, V22)", () =>
{
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  function paged(value: unknown)
  {
    const bytes = Buffer.from(JSON.stringify(value))
    return Promise.resolve({ ok: true, value: { ok: true, value: { transferId: "t", version: "p", offset: 0, totalBytes: bytes.length, base64: bytes.toString("base64") } } })
  }

  it("gates viewer.save dynamically on session-workspace.edit and provides the disabled reason without it", async () =>
  {
    const f = fixture(), stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    try
    {
      // Default fixture lacks session-workspace.edit.
      expect(workspace.files).not.toBeNull()
      expect(workspace.files!.viewer.save).toBeUndefined()
      expect(workspace.files!.viewer.saveDisabledReason).toBe("The source PC does not support editing")
      expect(workspace.files!.viewer.saveLimitBytes).toBe(FileViewerLimits.remoteSaveBytes)

      // Adding session-workspace.edit exposes save dynamically and clears saveDisabledReason.
      f.remote.current().snapshot!.outbound[0].workspaceCapabilities = [
        ...f.remote.current().snapshot!.outbound[0].workspaceCapabilities!,
        "session-workspace.edit",
      ]
      expect(workspace.files!.viewer.save).toBeTypeOf("function")
      expect(workspace.files!.viewer.saveDisabledReason).toBeUndefined()
      expect(workspace.files!.viewer.saveLimitBytes).toBe(FileViewerLimits.remoteSaveBytes)
    }
    finally { workspace.dispose(); stopRemote() }
  })

  it("re-restores the document source on the fresh view after reconnect while sending the original baseVersion (V22)", async () =>
  {
    const f = fixture(), stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const capabilities = [
      ...f.remote.current().snapshot!.outbound[0].workspaceCapabilities!,
      "session-workspace.edit",
    ] as NonNullable<RemoteConnectionsSnapshot["outbound"][number]["workspaceCapabilities"]>
    f.remote.current().snapshot!.outbound[0].workspaceCapabilities = capabilities
    const source = { kind: "workspace" as const, sessionId: "session", path: "C:/repo/note.md" }
    let restoredCount = 0
    const requestFiles = vi.fn((_endpoint: string, viewId: string, request: RemoteFileRequest) =>
    {
      if (request.kind === "restore")
      {
        restoredCount += 1
        return paged({
          ok: true,
          value: {
            documentId: `doc-${viewId}-${restoredCount}`,
            documentKey: "k-note",
            source,
            path: source.path,
            name: "note.md",
            size: 12,
            contentVersion: viewId === "one" ? "v1" : "v2-disk",
            kind: { kind: "markdown", flavor: "markdown" },
            modes: ["rendered", "raw"],
          },
        })
      }
      if (request.kind === "save")
      {
        if (request.baseVersion === "v1")
          return paged({ ok: false, code: "conflict", currentVersion: "v2-disk", detail: "The file changed on disk" })
        return paged({ ok: true, value: { contentVersion: "v3", size: request.text.length } })
      }
      return paged(null)
    })
    Object.assign(window.appClient.remote, { requestFiles, readFilePage: vi.fn() })
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    const stopWorkspace = workspace.start()
    try
    {
      const heldFiles = workspace.files!
      const opened = await heldFiles.viewer.restore(source, true)
      expect(opened.ok && opened.value.ok).toBe(true)
      const originalDocId = opened.ok && opened.value.ok ? opened.value.value.documentId : ""

      // Disconnect: held save returns offline error without losing state.
      f.redial("connecting")
      await waitFor(() => expect(f.remote.current().snapshot!.outbound[0].status).toBe("connecting"))
      f.remote.current().snapshot!.outbound[0].workspaceCapabilities = capabilities
      const offline = await heldFiles.viewer.save!({ documentId: originalDocId, baseVersion: "v1", text: "edited offline" })
      expect(offline.ok).toBe(false)
      if (!offline.ok) expect(offline.error).toContain("offline")

      // Reconnect on epoch "two": held save re-restores on view "two" and sends original baseVersion "v1" (D5 conflict!).
      f.redial("connected")
      await waitFor(() => expect(f.remote.current().snapshot!.outbound[0].status).toBe("connected"))
      f.remote.current().snapshot!.outbound[0].workspaceCapabilities = capabilities
      const afterReconnect = await heldFiles.viewer.save!({ documentId: originalDocId, baseVersion: "v1", text: "edited offline" })
      expect(afterReconnect).toEqual({ ok: true, value: { ok: false, code: "conflict", currentVersion: "v2-disk", detail: "The file changed on disk" } })
      expect(requestFiles).toHaveBeenCalledWith("peer", "two", { kind: "restore", source, supportsDiff: true })
      expect(requestFiles).toHaveBeenCalledWith("peer", "two", {
        kind: "save",
        documentId: "doc-two-2",
        baseVersion: "v1",
        text: "edited offline",
      })

      // Overwrite sends currentVersion "v2-disk" reusing the rebound documentId without another restore.
      const callsBeforeOverwrite = requestFiles.mock.calls.length
      const overwritten = await heldFiles.viewer.save!({ documentId: originalDocId, baseVersion: "v2-disk", text: "edited offline" })
      expect(overwritten).toEqual({ ok: true, value: { ok: true, value: { contentVersion: "v3", size: "edited offline".length } } })
      expect(requestFiles).toHaveBeenCalledTimes(callsBeforeOverwrite + 1)
      expect(requestFiles).toHaveBeenLastCalledWith("peer", "two", {
        kind: "save",
        documentId: "doc-two-2",
        baseVersion: "v2-disk",
        text: "edited offline",
      })
    }
    finally { stopWorkspace(); stopRemote() }
  })

  it("suppresses SessionContentPanel remount while dirty across disconnect/reconnect and catches up when clean (V22)", async () =>
  {
    const f = fixture(), stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const registry = new UnsavedEditsRegistry()
    let mounts = 0
    function Probe()
    {
      useEffect(() => { mounts += 1 }, [])
      return createElement("span", null, "editor")
    }
    const view = render(
      createElement(
        UnsavedEditsContext.Provider,
        { value: registry },
        createElement(SessionContentPanel, {
          panelId: "panel-1",
          params: { sessionId: "session", target },
          remote: f.remote,
          children: () => createElement(Probe),
        }),
      ),
    )
    try
    {
      await waitFor(() => expect(mounts).toBe(1))
      let unregister!: () => void
      act(() =>
      {
        unregister = registry.register("panel-1:doc", {
          panelId: "panel-1",
          documentKey: "doc",
          title: "note.md",
          save: () => Promise.resolve(true),
        })
      })

      // Disconnect and reconnect while dirty: child stays mounted with mount count = 1.
      f.redial("connecting")
      await waitFor(() => expect(f.remote.current().snapshot!.outbound[0].status).toBe("connecting"))
      f.redial("connected")
      await waitFor(() => expect(f.remote.current().snapshot!.outbound[0].status).toBe("connected"))
      expect(mounts).toBe(1)

      // Once clean, SessionContentPanel catches up to the fresh revision and remounts cleanly.
      act(() => { unregister() })
      await waitFor(() => expect(mounts).toBe(2))
    }
    finally { view.unmount(); stopRemote() }
  })

  it("matches pressed actions taken from section.card and preserves error.code on remote readView failure (V11)", async () =>
  {
    const f = fixture()
    const cardPress = { id: "finish-again" as const, label: "Run checks again", primary: true }
    f.setSession({
      sessionId: "session",
      actions: {
        sections: [{
          kind: "finish",
          workflowId: "workflow",
          title: "Finish",
          badge: "Checks failed",
          summary: "First",
          open: true,
          rounds: [],
          actions: [],
          card: {
            state: "checks-failed",
            who: "you",
            title: "Checks failed",
            happened: "lint failed",
            why: "checks must pass",
            primary: cardPress,
            alternatives: [],
            more: [],
            chip: { who: "you", state: "checks failed", primary: "Run checks again" },
          },
        }],
      },
    } as unknown as SessionInfo)
    const stopRemote = f.remote.start()
    await waitFor(() => expect(f.remote.current().snapshot).not.toBeNull())
    const workspace = SessionWorkspaceProviders.forTarget(target, f.remote)
    const stopWorkspace = workspace.start()
    const stop = workspace.sessions!.start()
    await waitFor(() => expect(workspace.sessions!.current().snapshot?.sessions[0]?.actions?.sections[0]?.card?.state).toBe("checks-failed"))
    const liveCardPress = workspace.sessions!.current().snapshot!.sessions[0].actions!.sections[0].card!.primary!
    expect(await workspace.actions(vi.fn(), () => null).press(liveCardPress, {})).toEqual({ kind: "done" })
    expect(f.pressAction).toHaveBeenCalledWith("peer", "one", expect.objectContaining({ workflowId: "workflow", actionId: "finish-again" }), expect.any(String))

    f.readView.mockResolvedValue({ ok: true, value: { ok: false, error: { code: "forbidden", detail: "Access denied" } } } as never)
    workspace.sessions!.refresh()
    await waitFor(() => expect(workspace.sessions!.current().error).toContain("forbidden: Access denied"), { timeout: 6000 })
    stop(); stopWorkspace(); stopRemote()
  })
})
