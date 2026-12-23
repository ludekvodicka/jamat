import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { FileChangeEntry, FileChangesWorkingTreeSnapshot } from "../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"
import type { VersioningCommitDraftDto } from "../../shared/versioningCommit"
import type { CommitPanePorts } from "./commitPanePorts"
import type { CommitActionsPort } from "./commitActionsList"
import type { CommitActionsView } from "../../../lib-orchestrator/versioning/commitActions"
import { CommitPane } from "./commitPane"
import { CommitTargetsList } from "./commitTargetsList"

class CommitPaneTest
{
  static entry(path: string, status: FileChangeEntry["status"] = "modified", nodeKind: FileChangeEntry["nodeKind"] = "file"): FileChangeEntry
  {
    return { fileId: path, path: `Q:/app/${path}`, displayPath: path, nodeKind, status,
      location: "workspace", previousPath: null, previousDisplayPath: null, modifiedAt: 1, sources: ["vcs"], gitState: null }
  }

  static fixture(vcs: VersioningCommitDraftDto["vcs"] = "svn")
  {
    let draft: VersioningCommitDraftDto = { draftId: "draft", sessionId: "session", vcs, source: vcs, scopeRoot: "Q:/app",
      scopeTooltip: "Q:/app", message: "Proposed message", proposedByAgent: true, editedByPerson: false, phase: { kind: "editing" }, revision: 1 }
    const snapshot: FileChangesWorkingTreeSnapshot = { snapshotId: "snapshot", sessionId: "session", createdAt: 1,
      source: { requested: vcs, selected: vcs, available: [vcs], fallbackReason: null }, defaultBaseline: { kind: vcs === "svn" ? "svn-base" : "git-head", revision: null, label: "BASE", baselineId: "base", createdAt: null },
      entries: [CommitPaneTest.entry("a.txt"), CommitPaneTest.entry("b.txt"), CommitPaneTest.entry("conflict.txt", "conflicted"), CommitPaneTest.entry("shared/external.txt")],
      externalRoots: [{ path: "Q:/app/shared", displayPath: "shared", fileIds: ["shared/external.txt"] }], warnings: [] }
    const subscribers = new Set<() => void>()
    const emit = (): void => { for (const subscriber of subscribers) subscriber() }
    const ports: CommitPanePorts = {
      versioning: {
        openTortoise: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const } })),
        revertCommitFile: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, reverted: true } })),
        getSettings: vi.fn(() => Promise.resolve({ ok: true as const, value: { mode: "checkpoints" as const, diffTool: { kind: "internal" as const } } })),
        saveSettings: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const } })),
        externalDiff: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const } })),
        openDraft: vi.fn<CommitPanePorts["versioning"]["openDraft"]>(() => Promise.resolve({ ok: true, value: { ok: true, value: { draftId: "draft", scopeRoot: "Q:/app", title: "Commit SVN" }, messageApplied: false } })),
        readCommit: vi.fn<CommitPanePorts["versioning"]["readCommit"]>(() => Promise.resolve({ ok: true, value: structuredClone(draft) })),
        commitFiles: vi.fn<CommitPanePorts["versioning"]["commitFiles"]>(() => Promise.resolve({ ok: true, value: { ok: true, value: snapshot } })),
        setCommitMessage: vi.fn<CommitPanePorts["versioning"]["setCommitMessage"]>((_id, message) => { draft = { ...draft, message, editedByPerson: true, revision: draft.revision + 1 }; emit(); return Promise.resolve({ ok: true, value: true }) }),
        runCommit: vi.fn<CommitPanePorts["versioning"]["runCommit"]>(() => { draft = { ...draft, revision: draft.revision + 1, phase: { kind: "done", revision: "r4", output: "Committed revision 4.", finishedAt: 2 } }; emit(); return Promise.resolve({ ok: true, value: { ok: true, revision: "r4" } }) }),
        closeCommit: vi.fn<CommitPanePorts["versioning"]["closeCommit"]>(() => Promise.resolve({ ok: true, value: undefined })),
      },
      openFile: vi.fn<CommitPanePorts["openFile"]>(() => Promise.resolve({ ok: true, value: { ok: true, value: { documentId: "document", documentKey: "a", path: "Q:/app/a.txt", name: "a.txt",
        source: { kind: "workspace", sessionId: "session", path: "Q:/app/a.txt" }, size: 1, contentVersion: "v1", kind: { kind: "text", language: "plaintext" }, modes: ["raw", "diff"] } } })),
      releaseFile: vi.fn<CommitPanePorts["releaseFile"]>(() => Promise.resolve({ ok: true, value: undefined })),
      subscribe: (fn) => { subscribers.add(fn); return () => { subscribers.delete(fn) } },
      reportError: vi.fn(),
    }
    return { ports, snapshot, getDraft: () => draft, setDraft: (value: VersioningCommitDraftDto) => { draft = value; emit() }, item: { kind: "commit" as const, key: `${vcs}-app`, title: `Commit ${vcs.toUpperCase()}`, vcs, scopeRoot: "Q:/app" } }
  }
}

afterEach(async () => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear(); await act(async () => { await Promise.resolve() }) })

describe("app-client-ui/renderer/versioning/commitPane", () =>
{
  describe("commit actions", () =>
  {
    function withActions(f: ReturnType<typeof CommitPaneTest.fixture>, view: CommitActionsView)
    {
      let current = structuredClone(view)
      const check = vi.fn((_session: string, _root: string, id: string, checked: boolean) =>
      {
        current = { ...current, proposal: current.proposal.map((row) => row.id === id ? { ...row, checked } : row) }
        return Promise.resolve({ ok: true as const, value: { checked } })
      })
      const checkChoice = vi.fn((_session: string, _root: string, id: string, choiceId: string, checked: boolean) =>
      {
        current = { ...current, proposal: current.proposal.map((row) => row.id !== id ? row
          : { ...row, choices: row.choices?.map((choice) => choice.id === choiceId ? { ...choice, checked } : choice) }) }
        return Promise.resolve({ ok: true as const, value: { checked } })
      })
      const retry = vi.fn(() => Promise.resolve({ ok: true as const, value: { started: true } }))
      const port: CommitActionsPort = { read: vi.fn(() => Promise.resolve({ ok: true as const, value: structuredClone(current) })), check, checkChoice, retry }
      f.ports.commitActions = port
      return { check, checkChoice, retry, set: (next: CommitActionsView) => { current = structuredClone(next) } }
    }
    const done = { kind: "done" as const, revision: "42", output: "Committed revision 42.", finishedAt: 1 }

    it("lists the proposal's action checked under the message and stores an uncheck", async () =>
    {
      const f = CommitPaneTest.fixture()
      const a = withActions(f, { proposal: [{ id: "close-1", kind: "ticket.close", title: "Close applications/Jamat#42 in the tracker", checked: true }], runs: [] })
      render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
      const row = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Close applications/Jamat#42 in the tracker" })
      expect(row.checked).toBe(true)
      fireEvent.click(row)
      await waitFor(() => expect(a.check).toHaveBeenCalledWith("session", "Q:/app", "close-1", false))
      await waitFor(() => expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Close applications/Jamat#42 in the tracker" }).checked).toBe(false))
    })

    it("lists an action's choices under it and stores an unchecked choice", async () =>
    {
      const f = CommitPaneTest.fixture()
      const a = withActions(f, { proposal: [{ id: "apply-1", kind: "afterCommit.command", title: "Apply items", checked: true,
        choices: [{ id: "U1", label: "U1", checked: true }, { id: "U2", label: "U2", checked: false }] }], runs: [] })
      render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
      const first = await screen.findByRole<HTMLInputElement>("checkbox", { name: "U1" })
      expect([first.checked, screen.getByRole<HTMLInputElement>("checkbox", { name: "U2" }).checked]).toEqual([true, false])
      fireEvent.click(first)
      await waitFor(() => expect(a.checkChoice).toHaveBeenCalledWith("session", "Q:/app", "apply-1", "U1", false))
      await waitFor(() => expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "U1" }).checked).toBe(false))
    })

    it("counts the checked choices, checks them all or none, and locks them while the action is off", async () =>
    {
      const f = CommitPaneTest.fixture()
      const ids = ["U1", "U2", "U3", "U4", "U5", "U6"]
      const a = withActions(f, { proposal: [{ id: "apply-1", kind: "afterCommit.command", title: "Apply items", checked: true,
        choices: ids.map((id) => ({ id, label: id, checked: id !== "U5" })) }], runs: [] })
      render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
      expect(await screen.findByText("5 / 6")).toBeTruthy()
      fireEvent.click(screen.getByRole("button", { name: "All" }))
      await waitFor(() => expect(screen.getByText("6 / 6")).toBeTruthy())
      expect(a.checkChoice.mock.calls).toEqual([["session", "Q:/app", "apply-1", "U5", true]])
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "All" }).disabled).toBe(true)
      fireEvent.click(screen.getByRole("button", { name: "None" }))
      await waitFor(() => expect(screen.getByText("0 / 6")).toBeTruthy())
      expect(a.checkChoice).toHaveBeenCalledTimes(7)
      fireEvent.click(screen.getByRole("checkbox", { name: "Apply items" }))
      await waitFor(() => expect(screen.getByText("off")).toBeTruthy())
      expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "U1" }).disabled).toBe(true)
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "All" }).disabled).toBe(true)
    })

    it("offers no All or None for fewer than six choices", async () =>
    {
      const f = CommitPaneTest.fixture()
      withActions(f, { proposal: [{ id: "apply-1", kind: "afterCommit.command", title: "Apply items", checked: true,
        choices: [{ id: "U1", label: "U1", checked: true }] }], runs: [] })
      render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
      expect(await screen.findByText("1 / 1")).toBeTruthy()
      expect(screen.queryByRole("button", { name: "All" })).toBeNull()
    })

    it("stays open after a commit while an action failed, offers Retry, and closes once every action is done", async () =>
    {
      const f = CommitPaneTest.fixture()
      const close = vi.fn()
      const run = (state: "failed" | "done") => ({ runId: "run-1", root: "Q:/app", revisions: ["42"], at: 1,
        actions: [{ id: "close-1", kind: "ticket.close", title: "Close #42", state, ...(state === "failed" ? { detail: "tracker down" } : {}) }] })
      const a = withActions(f, { proposal: [], runs: [run("failed")] })
      f.setDraft({ ...f.getDraft(), revision: 5, phase: done, published: [{ scopeRoot: "Q:/app", revision: "42", paths: ["Q:/app/a.txt"] }] })
      render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
      expect(await screen.findByText("failed")).toBeTruthy()
      expect(screen.getByText("tracker down")).toBeTruthy()
      fireEvent.click(screen.getByRole("button", { name: "Retry" }))
      await waitFor(() => expect(a.retry).toHaveBeenCalledWith("run-1", "close-1"))
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
      expect(close).not.toHaveBeenCalled()
      a.set({ proposal: [], runs: [run("done")] })
      f.setDraft({ ...f.getDraft(), revision: 6 })
      await waitFor(() => expect(close).toHaveBeenCalled())
    })

    it("shows the actions of a Tortoise commit as skipped with Run", async () =>
    {
      const f = CommitPaneTest.fixture()
      const a = withActions(f, { proposal: [], runs: [{ runId: "run-2", root: "Q:/app", revisions: [], at: Date.now() + 1_000,
        actions: [{ id: "close-1", kind: "ticket.close", title: "Close #42", state: "skipped", detail: "commit not proven" }] }] })
      f.setDraft({ ...f.getDraft(), externalReview: "closed" })
      render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
      expect(await screen.findByText("skipped")).toBeTruthy()
      expect(screen.getByText("commit not proven")).toBeTruthy()
      fireEvent.click(screen.getByRole("button", { name: "Run" }))
      await waitFor(() => expect(a.retry).toHaveBeenCalledWith("run-2", "close-1"))
    })
  })

  it("binds the initial file-list revision before a fast message edit and single approval", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "epoch" })
    f.ports.subscribe = () => () => {}
    vi.mocked(f.ports.versioning.commitFiles).mockImplementation(() =>
    {
      if (f.getDraft().selection === undefined)
        f.setDraft({ ...f.getDraft(), revision: f.getDraft().revision + 1,
          selection: { snapshotId: f.snapshot.snapshotId, paths: f.snapshot.entries.map((entry) => entry.path) } })
      return Promise.resolve({ ok: true as const, value: { ok: true as const, value: f.snapshot } })
    })
    const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>((request) =>
    {
      const current = f.getDraft()
      if (request.expectedRevision !== current.revision)
        return Promise.resolve({ ok: true, value: { ok: false, code: "stale", detail: "Stale initial selection", current } })
      const value = { ...current, revision: current.revision + 1, message: request.message ?? current.message }
      f.setDraft(value)
      return Promise.resolve({ ok: true, value: { ok: true, value } })
    })
    const decide = vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, revision: "42" } }))
    Object.assign(f.ports.versioning, { editCommit: edit, decideCommit: decide })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const message = await screen.findByRole("textbox", { name: "Commit message" })
    await waitFor(() => expect(message).not.toBeDisabled())
    fireEvent.change(message, { target: { value: "[app] Reviewed change" } })
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(decide).toHaveBeenCalledOnce())
    expect(edit.mock.calls[0][0].expectedRevision).toBe(2)
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ message: "[app] Reviewed change", expectedRevision: 4 }))
    expect(screen.queryByText("Stale initial selection")).toBeNull()
  })

  it("does not subscribe or read while hidden and refreshes once when shown", async () =>
  {
    const f = CommitPaneTest.fixture()
    let subscribed = 0
    const baseSubscribe = f.ports.subscribe
    f.ports.subscribe = vi.fn((fn: () => void | Promise<void>) =>
    {
      subscribed += 1
      const unsub = baseSubscribe(fn)
      return () => { subscribed -= 1; unsub() }
    })
    const view = render(<CommitPane sessionId="session" item={f.item} ports={f.ports} visible={false} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await act(async () => { await Promise.resolve() })
    expect(subscribed).toBe(0)
    expect(f.ports.versioning.readCommit).not.toHaveBeenCalled()
    expect(f.ports.versioning.commitFiles).not.toHaveBeenCalled()
    view.rerender(<CommitPane sessionId="session" item={f.item} ports={f.ports} visible onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(1))
    expect(subscribed).toBe(1)
    expect(await screen.findByText("a.txt")).toBeTruthy()
    const readsBeforeHide = vi.mocked(f.ports.versioning.readCommit).mock.calls.length
    view.rerender(<CommitPane sessionId="session" item={f.item} ports={f.ports} visible={false} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    expect(subscribed).toBe(0)
    f.setDraft({ ...f.getDraft(), revision: f.getDraft().revision + 1 })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 120)) })
    expect(f.ports.versioning.readCommit).toHaveBeenCalledTimes(readsBeforeHide)
    view.rerender(<CommitPane sessionId="session" item={f.item} ports={f.ports} visible onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(f.ports.versioning.readCommit).toHaveBeenCalledTimes(readsBeforeHide + 1))
    expect(subscribed).toBe(1)
  })
  it("shows omitted selected paths and keeps the result open even when successful commits normally close", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    f.setDraft({ ...f.getDraft(), phase: { kind: "done", revision: "42", output: "Committed revision 42.", finishedAt: 1 },
      published: [{ scopeRoot: "Q:/app", revision: "42", paths: ["Q:/app/a.txt"], omittedPaths: ["Q:/app/b.txt"] }] })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const warning = await screen.findByRole("alert")
    expect(warning.textContent).toContain("SVN published revision 42")
    expect(warning.textContent).toContain("Q:/app/b.txt")
    expect(close).not.toHaveBeenCalled()
    expect(screen.queryByRole("button", { name: "Commit files" })).toBeNull()
  })

  it("leaves setup files unchecked, shows their origin and lets the person include them", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.snapshot.entries[0].origin = "setup"
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const setup = await screen.findByRole("checkbox", { name: "Include a.txt" })
    await waitFor(() => expect((screen.getByRole<HTMLInputElement>("checkbox", { name: "Include b.txt" })).checked).toBe(true))
    expect((setup as HTMLInputElement).checked).toBe(false)
    expect(screen.getByText("(setup)")).toBeTruthy()
    fireEvent.click(setup)
    expect((setup as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledWith(expect.objectContaining({ fileIds: expect.arrayContaining(["a.txt"]) as unknown })))
  })

  it("saves restored buffer text with restored-draft provenance before Finish can approve it", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "source-epoch", messageSource: "agent-proposal" })
    localStorage.setItem(`commit-unsent:${JSON.stringify(["local", "session", f.item.key])}`, "Restored message")
    const edit = vi.fn((request: { message?: string; messageSource?: ReturnType<typeof f.getDraft>["messageSource"] }) =>
    {
      const next = { ...f.getDraft(), revision: f.getDraft().revision + 1, message: request.message ?? f.getDraft().message, messageSource: request.messageSource ?? f.getDraft().messageSource }
      f.setDraft(next)
      return Promise.resolve({ ok: true as const, value: { ok: true as const, value: next } })
    })
    Object.assign(f.ports.versioning, { editCommit: edit })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} reviewOnly onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    expect(await screen.findByText("Restored from earlier draft")).toBeTruthy()
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Use my text" }))))
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ message: "Restored message", messageSource: "restored-draft" }))
    expect(f.getDraft().messageSource).toBe("restored-draft")
    expect(screen.getByText("Restored from earlier draft")).toBeTruthy()
  })

  it("retains unsent conflicting human text and offers source comparison and explicit reload", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "source-epoch" })
    Object.assign(f.ports.versioning, { editCommit: vi.fn(() =>
    {
      const current = { ...f.getDraft(), revision: 2, message: "Other viewer message" }
      f.setDraft(current)
      return Promise.resolve({ ok: true, value: { ok: false, code: "stale", detail: "Review changed", current } })
    }) })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const message = await screen.findByRole("textbox", { name: "Commit message" })
    fireEvent.change(message, { target: { value: "My unsent text" } })
    await screen.findByText("Compare source message")
    expect(message).toHaveValue("My unsent text")
    expect(screen.getByText("Other viewer message")).toBeInTheDocument()
    expect(screen.getByText("Review changed")).toBeInTheDocument()
    expect(screen.queryByText("The source reconnected. Compare your unsent text with the restored review.")).toBeNull()
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Reload shared edits" }))
    await waitFor(() => expect(message).toHaveValue("Other viewer message"))
  })

  it("ignores an older snapshot for subsequent edits but accepts a new source epoch", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "old", revision: 7, message: "Current source message" })
    const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>((change) => Promise.resolve({ ok: true, value: { ok: true,
      value: { ...f.getDraft(), epoch: change.epoch, revision: change.expectedRevision + 1, message: change.message ?? f.getDraft().message } } }))
    Object.assign(f.ports.versioning, { editCommit: edit })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const message = await screen.findByRole("textbox", { name: "Commit message" })
    await act(async () =>
    {
      f.setDraft({ ...f.getDraft(), revision: 2, message: "Older snapshot" })
      await new Promise((resolve) => setTimeout(resolve, 150))
    })
    expect(message).toHaveValue("Current source message")
    fireEvent.change(message, { target: { value: "Edited after the old snapshot" } })
    await waitFor(() => expect(edit).toHaveBeenCalledWith(expect.objectContaining({ epoch: "old", expectedRevision: 7 })))
    await act(async () =>
    {
      f.setDraft({ ...f.getDraft(), epoch: "new", revision: 1, message: "Restored source message" })
      await new Promise((resolve) => setTimeout(resolve, 150))
    })
    await waitFor(() => expect(message).toHaveValue("Restored source message"))
  })

  it("uses the shared path selection after a refresh without checking newly discovered files", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "epoch", selection: { snapshotId: "prior", paths: ["Q:/app/a.txt"] } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByLabelText("Include a.txt")).toBeChecked())
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    f.snapshot.entries = [...f.snapshot.entries, CommitPaneTest.entry("new.txt")]
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(screen.getByLabelText("Include new.txt")).not.toBeChecked())
  })

  it("reopens equal IDs through replacement endpoint ports without carrying the prior endpoint text", async () =>
  {
    const a = CommitPaneTest.fixture(), b = CommitPaneTest.fixture()
    a.ports.identity = "endpoint-a"
    b.ports.identity = "endpoint-b"
    a.setDraft({ ...a.getDraft(), revision: 7 })
    const item = { ...a.item, reviewId: "source-review" }
    const props = { sessionId: "session", item, onClose: vi.fn(), onOpenChanged: () => null, onOpenSeparately: vi.fn() }
    const mounted = render(<CommitPane {...props} ports={a.ports} />)
    const message = await screen.findByRole("textbox")
    fireEvent.change(message, { target: { value: "Only endpoint A" } })
    mounted.rerender(<CommitPane {...props} ports={b.ports} />)
    await waitFor(() => expect(b.ports.versioning.openDraft).toHaveBeenCalledWith("session", "svn", "Q:/app", undefined, "source-review", undefined))
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("Proposed message"))
    expect(b.ports.versioning.setCommitMessage).not.toHaveBeenCalled()
  })

  it("reopens the same review on a new port generation and retains unsent text", async () =>
  {
    const a = CommitPaneTest.fixture(), b = CommitPaneTest.fixture()
    a.ports.identity = b.ports.identity = "endpoint"
    a.ports.generation = 1
    b.ports.generation = 2
    a.setDraft({ ...a.getDraft(), epoch: "old" })
    b.setDraft({ ...b.getDraft(), epoch: "new" })
    Object.assign(a.ports.versioning, { editCommit: vi.fn(() => Promise.resolve({ ok: false, error: "Disconnected" })) })
    const props = { sessionId: "session", item: { ...a.item, reviewId: "review" }, onClose: vi.fn(), onOpenChanged: () => null, onOpenSeparately: vi.fn() }
    const mounted = render(<CommitPane {...props} ports={a.ports} />)
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "Unsent human text" } })
    await screen.findByText("Compare source message")
    mounted.rerender(<div>Disconnected, review capability unavailable</div>)
    expect(screen.queryByRole("textbox")).toBeNull()
    mounted.rerender(<CommitPane {...props} ports={b.ports} />)
    await waitFor(() => expect(b.ports.versioning.openDraft).toHaveBeenCalledTimes(1))
    await screen.findByText("Compare source message")
    expect(screen.getByRole("textbox")).toHaveValue("Unsent human text")
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
  })

  it("keeps a typed character when personal storage fails and reports the failure", async () =>
  {
    const f = CommitPaneTest.fixture()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const message = await screen.findByRole("textbox")
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Quota exceeded") })
    fireEvent.change(message, { target: { value: "Retained keystroke" } })
    expect(message).toHaveValue("Retained keystroke")
    await screen.findByText(/could not be saved locally/)
  })

  it("remembers activation across a restored pane while admitting a fresh semantic open", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.ports.projectReview = vi.fn(() => { return Promise.resolve() })
    const props = { sessionId: "session", ports: f.ports, onClose: vi.fn(), onOpenChanged: () => null, onOpenSeparately: vi.fn() }
    const mounted = render(<CommitPane {...props} item={{ ...f.item, reviewId: "review", openId: "open-one" }} />)
    await waitFor(() => expect(f.ports.projectReview).toHaveBeenCalledTimes(1))
    mounted.rerender(<div>Controller restarted</div>)
    mounted.rerender(<CommitPane {...props} item={{ ...f.item, reviewId: "review", openId: "open-one" }} />)
    await screen.findByRole("textbox")
    expect(f.ports.projectReview).toHaveBeenCalledTimes(1)
    mounted.rerender(<CommitPane {...props} item={{ ...f.item, reviewId: "review", openId: "open-two" }} />)
    await waitFor(() => expect(f.ports.projectReview).toHaveBeenCalledTimes(2))
  })

  it.each(["cancel", "revert", "external-review", "external-diff"] as const)("sends an explicit trusted %s with the displayed source revision", async (kind) =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "source", externalDiffAvailable: true })
    const decide = vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, revision: "" } }))
    f.ports.confirmRevert = vi.fn(() => Promise.resolve(true))
    Object.assign(f.ports.versioning, { decideCommit: decide,
      editCommit: vi.fn(() =>
      {
        const value = { ...f.getDraft(), revision: f.getDraft().revision + 1 }
        f.setDraft(value)
        return Promise.resolve({ ok: true, value: { ok: true, value } })
      }) })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    if (kind === "cancel") fireEvent.click(screen.getByRole("button", { name: "Cancel review" }))
    else if (kind === "revert") fireEvent.click(screen.getByRole("button", { name: "Revert selected (2)…" }))
    else if (kind === "external-review") fireEvent.click(screen.getByRole("button", { name: "Open in Tortoise" }))
    else if (kind === "external-diff")
    {
      fireEvent.contextMenu(screen.getByText("a.txt"))
      fireEvent.click(await screen.findByRole("menuitem", { name: "Show external diff" }))
    }
    else throw new Error(`Unknown action: ${String(kind satisfies never)}`)
    await waitFor(() => expect(decide).toHaveBeenCalledTimes(1))
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ kind, draftId: "draft", epoch: "source", expectedRevision: f.getDraft().revision, operationId: expect.any(String) as unknown }))
    if (kind === "revert")
    {
      expect(f.ports.confirmRevert).toHaveBeenCalledWith(["Q:/app/a.txt", "Q:/app/b.txt"], "svn")
      expect(decide).toHaveBeenCalledWith(expect.objectContaining({ fileIds: ["a.txt", "b.txt"], confirmed: true }))
    }
    expect(f.ports.versioning.openTortoise).not.toHaveBeenCalled()
    expect(f.ports.versioning.revertCommitFile).not.toHaveBeenCalled()
    expect(f.ports.versioning.externalDiff).not.toHaveBeenCalled()
  })

  it("uses source diff availability even when the viewer configured another tool", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), externalDiffAvailable: false })
    vi.mocked(f.ports.versioning.getSettings).mockResolvedValue({ ok: true, value: { mode: "checkpoints", diffTool: { kind: "external", command: "local-tool", argumentTemplate: "$1 $2" } } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    fireEvent.contextMenu(await screen.findByText("a.txt"))
    expect(screen.queryByRole("menuitem", { name: "Show external diff" })).toBeNull()
  })

  it("writes svn letters for an SVN list: R for a replaced file, and names where a moved file came from", async () =>
  {
    const f = CommitPaneTest.fixture("svn")
    f.snapshot.entries = [CommitPaneTest.entry("src/added.txt", "replaced"),
      { ...CommitPaneTest.entry("src/move-dst.txt", "added"), previousPath: "Q:/app/src/move-src.txt", previousDisplayPath: "src/move-src.txt" }]
    f.snapshot.externalRoots = []
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const replaced = (await screen.findByText("src/added.txt")).closest("[role=\"row\"]") as HTMLElement
    expect(within(replaced).getByLabelText("replaced").textContent).toBe("R")
    const moved = screen.getByText("src/move-dst.txt").closest("[role=\"row\"]") as HTMLElement
    expect(within(moved).getByLabelText("added").textContent).toBe("A")
    expect(moved.textContent).toContain("(moved from src/move-src.txt)")
  })

  it("includes both literal paths of a Git rename in the workflow selection", async () =>
  {
    const f = CommitPaneTest.fixture("git")
    f.snapshot.entries = [{ ...CommitPaneTest.entry("renamed[1].txt", "renamed"),
      previousPath: "Q:/app/old.txt", previousDisplayPath: "old.txt" }]
    const report = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} reviewOnly onDraftState={report}
      onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
      checked: ["Q:/app/renamed[1].txt", "Q:/app/old.txt"],
    })))
  })
  it("embeds a host footer, reports selected paths and message, and leaves keys and closing to the host", async () =>
  {
    const f = CommitPaneTest.fixture()
    const report = vi.fn()
    const close = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} reviewOnly onDraftState={report}
      footer={(state) => <button disabled={!state.canCommit}>Commit &amp; merge</button>}
      onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    expect(screen.queryByRole("button", { name: "Commit files" })).toBeNull()
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    fireEvent.change(screen.getByRole("textbox", { name: "Commit message" }), { target: { value: "Land selected work" } })
    await waitFor(() => expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
      checked: ["Q:/app/a.txt", "Q:/app/shared/external.txt"], message: "Land selected work", phase: { kind: "editing" },
    })))
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" })
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    await act(async () => { await f.ports.versioning.runCommit({ draftId: "draft", snapshotId: "snapshot", fileIds: ["a.txt"], message: "Land" }) })
    await waitFor(() => expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ phase: expect.objectContaining({ kind: "done" }) as unknown })))
    expect(close).not.toHaveBeenCalled()
  })
  it("starts a single commit message open to read and collapses it to a one-line preview on toggle", async () =>
  {
    const prefilled = CommitPaneTest.fixture()
    const view = render(<CommitPane sessionId="session" item={prefilled.item} ports={prefilled.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const details = view.container.querySelector<HTMLDetailsElement>(".commit-message-details")!
    expect(details.open).toBe(true)
    expect(view.container.querySelector(".commit-editor-message")).toHaveClass("commit-editor-message--auto")
    expect(screen.getByRole("separator")).toBeInTheDocument()
    details.open = false
    fireEvent(details, new Event("toggle"))
    expect(screen.queryByRole("separator")).toBeNull()
    expect(view.container.querySelector(".commit-message-preview")).toHaveTextContent("Proposed message")
    details.open = true
    fireEvent(details, new Event("toggle"))
    expect(screen.getByRole("separator")).toBeInTheDocument()
  })

  it("remembers the resized split for another commit and a remounted pane", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), message: "", proposedByAgent: false })
    let commitSplitRatio = 0.6
    vi.mocked(f.ports.versioning.getSettings).mockImplementation(() => Promise.resolve({ ok: true, value: { mode: "checkpoints", diffTool: { kind: "internal" }, commitSplitRatio } }))
    vi.mocked(f.ports.versioning.saveSettings).mockImplementation((value, field) =>
    {
      expect(field).toBe("commitSplitRatio")
      commitSplitRatio = value.commitSplitRatio!
      return Promise.resolve({ ok: true, value: { ok: true } })
    })
    const first = render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "60"))
    fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowDown" })
    await waitFor(() => expect(commitSplitRatio).toBeCloseTo(0.55))
    first.unmount()
    await act(async () => { await Promise.resolve() })
    render(<CommitPane sessionId="another-session" item={{ ...f.item, key: "another", vcs: "git" }} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("separator")).toHaveAttribute("aria-valuenow", "55"))
  })

  it("keeps a user resize when the initial settings read arrives late and reports a save failure", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), message: "", proposedByAgent: false })
    let finish!: (value: Awaited<ReturnType<CommitPanePorts["versioning"]["getSettings"]>>) => void
    vi.mocked(f.ports.versioning.getSettings).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    vi.mocked(f.ports.versioning.saveSettings).mockResolvedValue({ ok: true, value: { ok: false, code: "config-latched", detail: "Cannot save layout" } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const separator = await screen.findByRole("separator")
    fireEvent.keyDown(separator, { key: "ArrowDown" })
    await act(() => Promise.resolve(finish({ ok: true, value: { mode: "checkpoints", diffTool: { kind: "internal" }, commitSplitRatio: 0.3 } })))
    expect(separator).toHaveAttribute("aria-valuenow", "70")
    expect(f.ports.reportError).toHaveBeenCalledWith("Cannot save layout")
  })

  it("closes an agent-cancelled review without reopening or running a commit", async () =>
  {
    const f = CommitPaneTest.fixture()
    const read = f.ports.versioning.readCommit
    vi.mocked(read).mockImplementation(() => Promise.resolve({ ok: true, value: { draftId: "cancelled", sessionId: "session", vcs: "svn",
      scopeRoot: "Q:/app", scopeTooltip: "Q:/app", source: "svn", message: "Keep this", editedByPerson: true,
      proposedByAgent: true, phase: { kind: "cancelled" }, revision: 2 } }))
    const onClose = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={onClose} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(f.ports.versioning.openDraft).toHaveBeenCalledOnce()
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
  })
  /**
   * r345: a review of one folder's `svn:ignore` started with every change below it checked, and
   * Commit files published 123 paths of other sessions' unfinished work. Main names the rows to
   * check; the other work below a node-only folder stays in view, unchecked.
   */
  it("shows the other work of a named review unchecked and commits only the row main checked", async () =>
  {
    const f = CommitPaneTest.fixture()
    const node = { ...CommitPaneTest.entry("", "modified", "directory"), fileId: "node", path: "Q:/app", displayPath: "" }
    const snapshot = { ...f.snapshot, entries: [node, ...f.snapshot.entries] }
    const paths = [{ path: "Q:/app", depth: "empty" as const }]
    vi.mocked(f.ports.versioning.readCommit).mockImplementation(() => Promise.resolve({ ok: true, value: { draftId: "draft", sessionId: "session",
      vcs: "svn", source: "svn", scopeRoot: "Q:/app", scopeTooltip: "Q:/app\n  . (this folder only)", paths, message: "Ignore data",
      proposedByAgent: true, editedByPerson: false, phase: { kind: "editing" }, revision: 1 } }))
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: snapshot, checkedPaths: ["Q:/app"] } })
    render(<CommitPane sessionId="session" item={{ ...f.item, paths }} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByLabelText("Include .")).toBeChecked())
    for (const other of ["a.txt", "b.txt", "shared/external.txt"])
    {
      expect(screen.getByText(other)).toBeVisible()
      expect(screen.getByLabelText(`Include ${other}`)).not.toBeChecked()
    }
    expect(screen.getByRole("status")).toHaveTextContent("1 selected")
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledOnce())
    expect(vi.mocked(f.ports.versioning.runCommit).mock.calls[0][0]).toMatchObject({ fileIds: ["node"] })
  })

  describe("a review that lists its checked rows first", () =>
  {
    function narrowed()
    {
      const f = CommitPaneTest.fixture()
      const node = { ...CommitPaneTest.entry("", "modified", "directory"), fileId: "node", path: "Q:/app", displayPath: "" }
      const paths = [{ path: "Q:/app", depth: "empty" as const }]
      vi.mocked(f.ports.versioning.readCommit).mockImplementation(() => Promise.resolve({ ok: true, value: { draftId: "draft", sessionId: "session",
        vcs: "svn", source: "svn", scopeRoot: "Q:/app", scopeTooltip: "Q:/app\n  . (this folder only)", paths, message: "Ignore data",
        proposedByAgent: true, editedByPerson: false, phase: { kind: "editing" }, revision: 1 } }))
      let finish: (answer: Awaited<ReturnType<CommitPanePorts["versioning"]["commitFiles"]>>) => void = () => {}
      vi.mocked(f.ports.versioning.commitFiles).mockImplementation((_draftId, part) => part === "checked"
        ? Promise.resolve({ ok: true, value: { ok: true, value: { ...f.snapshot, snapshotId: "checked", entries: [node], externalRoots: [] }, checkedPaths: ["Q:/app"], rest: true } })
        : new Promise((resolve) => { finish = resolve }))
      render(<CommitPane sessionId="session" item={{ ...f.item, paths }} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
      return { f, node, finish: (answer: Awaited<ReturnType<CommitPanePorts["versioning"]["commitFiles"]>>) => finish(answer) }
    }

    it("commits the checked rows while the other changes are still being read", async () =>
    {
      const { f } = narrowed()
      await waitFor(() => expect(screen.getByLabelText("Include .")).toBeChecked())
      await waitFor(() => expect(f.ports.versioning.commitFiles).toHaveBeenCalledWith("draft"))
      expect(screen.getByRole("status")).toHaveTextContent("1 selected; reading the other changes...")
      expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled()
      fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
      await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledOnce())
      expect(vi.mocked(f.ports.versioning.runCommit).mock.calls[0][0]).toMatchObject({ snapshotId: "checked", fileIds: ["node"] })
    })

    it("adds the other changes unchecked when the full read arrives", async () =>
    {
      const { f, node, finish } = narrowed()
      await waitFor(() => expect(f.ports.versioning.commitFiles).toHaveBeenCalledWith("draft"))
      await act(async () => { finish({ ok: true, value: { ok: true, value: { ...f.snapshot, snapshotId: "full", entries: [node, ...f.snapshot.entries] }, checkedPaths: ["Q:/app"] } }) })
      await waitFor(() => expect(screen.getByText("a.txt")).toBeVisible())
      expect(screen.getByLabelText("Include .")).toBeChecked()
      expect(screen.getByLabelText("Include a.txt")).not.toBeChecked()
      expect(screen.getByRole("status")).toHaveTextContent(/^1 selected$/)
    })

    it("keeps the checked rows and says why when the full read is refused", async () =>
    {
      const { f, finish } = narrowed()
      await waitFor(() => expect(f.ports.versioning.commitFiles).toHaveBeenCalledWith("draft"))
      await act(async () => { finish({ ok: true, value: { ok: false, code: "invalid-context", detail: "The commit list exceeds 5000 entries; open a smaller directory" } }) })
      expect(await screen.findByText(/^Listing the other changes failed: .*The commit list exceeds 5000 entries/)).toBeVisible()
      expect(screen.getByLabelText("Include .")).toBeChecked()
      expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled()
      expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(2)
    })
  })

  it("checks nothing in a named review whose list arrived without the rows main checks", async () =>
  {
    const f = CommitPaneTest.fixture()
    const paths = ["Q:/app/a.txt"]
    vi.mocked(f.ports.versioning.readCommit).mockImplementation(() => Promise.resolve({ ok: true, value: { draftId: "draft", sessionId: "session",
      vcs: "svn", source: "svn", scopeRoot: "Q:/app", scopeTooltip: "Q:/app", paths, message: "One file",
      proposedByAgent: true, editedByPerson: false, phase: { kind: "editing" }, revision: 1 } }))
    render(<CommitPane sessionId="session" item={{ ...f.item, paths }} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    expect(screen.getByLabelText("Include a.txt")).not.toBeChecked()
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
  })

  it("refreshes an expired commit snapshot and opens the same path with fresh tokens while preserving the selection", async () =>
  {
    const f = CommitPaneTest.fixture()
    const open = vi.fn(() => null)
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={open} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    const fresh = { ...f.snapshot, snapshotId: "fresh", entries: f.snapshot.entries.map((entry) => ({ ...entry, fileId: `fresh-${entry.fileId}` })),
      defaultBaseline: { ...f.snapshot.defaultBaseline!, baselineId: "fresh-base" } }
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: fresh } })
    vi.mocked(f.ports.openFile).mockResolvedValueOnce({ ok: true, value: { ok: false, code: "snapshot-expired", detail: "Expired" } })
    fireEvent.doubleClick(screen.getByText("a.txt"))
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ snapshot: fresh, fileId: "fresh-a.txt" })))
    expect(f.ports.openFile).toHaveBeenNthCalledWith(1, "snapshot", "a.txt")
    expect(f.ports.openFile).toHaveBeenNthCalledWith(2, "fresh", "fresh-a.txt")
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    expect(screen.getByRole("textbox")).toHaveValue("Proposed message")
    expect(screen.getByRole("status")).not.toHaveTextContent("snapshot-expired")
    expect(f.ports.releaseFile).toHaveBeenCalledWith("document")
  })

  it("stops after one snapshot renewal and reports a file that disappeared", async () =>
  {
    const f = CommitPaneTest.fixture()
    const open = vi.fn(() => null)
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={open} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: { ...f.snapshot, snapshotId: "fresh", entries: [] } } })
    vi.mocked(f.ports.openFile).mockResolvedValue({ ok: true, value: { ok: false, code: "snapshot-expired", detail: "Expired" } })
    fireEvent.doubleClick(screen.getByText("a.txt"))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("no longer in the refreshed changes"))
    expect(f.ports.openFile).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
  })

  it.each(["snapshot-expired", "access-denied"] as const)("bounds snapshot recovery and leaves %s refusals visible", async (code) =>
  {
    const f = CommitPaneTest.fixture()
    const open = vi.fn(() => null)
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={open} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const reads = vi.mocked(f.ports.versioning.commitFiles).mock.calls.length
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: { ...f.snapshot, snapshotId: "fresh" } } })
    vi.mocked(f.ports.openFile).mockResolvedValue({ ok: true, value: { ok: false, code, detail: "Still unavailable" } })
    fireEvent.doubleClick(screen.getByText("a.txt"))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Still unavailable"))
    expect(f.ports.openFile).toHaveBeenCalledTimes(code === "snapshot-expired" ? 2 : 1)
    expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads + (code === "snapshot-expired" ? 1 : 0))
    expect(open).not.toHaveBeenCalled()
  })

  it("resizes the file list and message together without changing the draft or file selection", async () =>
  {
    const f = CommitPaneTest.fixture()
    const view = render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    const details = view.container.querySelector<HTMLDetailsElement>(".commit-message-details")!
    details.open = true
    fireEvent(details, new Event("toggle"))
    const splitter = screen.getByRole("separator", { name: "Resize file list and commit message" })
    const editor = view.container.querySelector<HTMLElement>(".commit-editor")!
    vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 408))
    vi.spyOn(splitter, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 600, 8))

    fireEvent.pointerDown(splitter, { pointerId: 1, clientY: 104 })
    fireEvent.pointerMove(splitter, { pointerId: 2, clientY: 204 })
    expect(splitter).toHaveAttribute("aria-valuenow", "75")
    fireEvent.pointerMove(splitter, { pointerId: 1, clientY: 204 })
    expect(splitter).toHaveAttribute("aria-valuenow", "50")
    expect(view.container.querySelector(".commit-editor-files")).toHaveStyle({ flexGrow: 0.5 })
    expect(view.container.querySelector(".commit-editor-message")).toHaveStyle({ flexGrow: 0.5 })
    fireEvent.pointerMove(splitter, { pointerId: 1, clientY: 164 })
    expect(splitter).toHaveAttribute("aria-valuenow", "60")
    expect(f.ports.versioning.saveSettings).not.toHaveBeenCalled()
    fireEvent.pointerUp(splitter, { pointerId: 1 })
    expect(f.ports.versioning.saveSettings).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ commitSplitRatio: 0.6 }), "commitSplitRatio")
    fireEvent.pointerMove(splitter, { pointerId: 1, clientY: 400 })
    expect(splitter).toHaveAttribute("aria-valuenow", "60")
    expect(screen.getByRole("textbox")).toHaveValue("Proposed message")
    expect(screen.getByLabelText("Include a.txt")).toBeChecked()
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
  })

  it.each(["pointerCancel", "lostPointerCapture"] as const)("ends resizing on %s and keeps both sections within bounds", async (ending) =>
  {
    const f = CommitPaneTest.fixture()
    const view = render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const details = view.container.querySelector<HTMLDetailsElement>(".commit-message-details")!
    details.open = true
    fireEvent(details, new Event("toggle"))
    const splitter = screen.getByRole("separator")
    vi.spyOn(view.container.querySelector<HTMLElement>(".commit-editor")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 408))
    vi.spyOn(splitter, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 600, 8))
    fireEvent.pointerDown(splitter, { pointerId: 1, clientY: 104 })
    fireEvent.pointerMove(splitter, { pointerId: 1, clientY: 1000 })
    expect(splitter).toHaveAttribute("aria-valuenow", "15")
    fireEvent.pointerMove(splitter, { pointerId: 1, clientY: -1000 })
    expect(splitter).toHaveAttribute("aria-valuenow", "85")
    fireEvent[ending](splitter, { pointerId: 1 })
    fireEvent.pointerMove(splitter, { pointerId: 1, clientY: 304 })
    expect(splitter).toHaveAttribute("aria-valuenow", "85")
    fireEvent.keyDown(splitter, { key: "ArrowDown" })
    expect(splitter).toHaveAttribute("aria-valuenow", "80")
    fireEvent.keyDown(splitter, { key: "ArrowUp" })
    fireEvent.keyDown(splitter, { key: "ArrowUp" })
    expect(splitter).toHaveAttribute("aria-valuenow", "85")
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
  })

  it("shows progress immediately during preflight and removes it after a refusal", async () =>
  {
    const f = CommitPaneTest.fixture()
    let finish!: (value: Awaited<ReturnType<CommitPanePorts["versioning"]["runCommit"]>>) => void
    vi.mocked(f.ports.versioning.runCommit).mockImplementation(() => new Promise((resolve) => { finish = resolve }))
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    expect(screen.getByRole("progressbar", { name: "Checking selected files..." })).not.toHaveAttribute("value")
    expect(screen.getByRole("button", { name: "Close view" })).toBeDisabled()
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalled())
    await act(() => Promise.resolve(finish({ ok: true, value: { ok: false, code: "stale", detail: "Review changed files" } })))
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
    expect(screen.getByRole("status")).toHaveTextContent("Review changed files")
    expect(screen.getByRole("button", { name: "Close view" })).toBeEnabled()
  })

  it("commits on Enter, keeps Shift+Enter for message lines and ignores repeats and composition", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const message = screen.getByRole("textbox")
    fireEvent.keyDown(message, { key: "Enter", shiftKey: true })
    fireEvent.keyDown(message, { key: "Enter", repeat: true })
    fireEvent.keyDown(message, { key: "Enter", isComposing: true })
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
    fireEvent.keyDown(message, { key: "Enter" })
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
  })

  it("keeps a successful commit open when automatic closing is disabled", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    vi.mocked(f.ports.versioning.getSettings).mockResolvedValue({ ok: true, value: {
      mode: "checkpoints", diffTool: { kind: "internal" }, closeCommitOnSuccess: false,
    } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Committed"))
    await waitFor(() => expect(f.ports.versioning.getSettings).toHaveBeenCalled())
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Close view" }))
    expect(close).toHaveBeenCalledOnce()
  })

  it("keeps the result visible if reading the automatic closing setting fails", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    vi.mocked(f.ports.versioning.getSettings).mockResolvedValue({ ok: false, error: "Settings unavailable" })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Settings unavailable"))
    expect(screen.getByRole("status")).toHaveTextContent("Committed r4")
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Close view" })).toBeEnabled()
  })

  it("switches a visible committed pane to a fresh review on the same item key and clears stale status notes", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    const drafts = new Map<string, VersioningCommitDraftDto>([
      ["draft-1", { ...f.getDraft(), draftId: "draft-1", message: "First commit" }],
      ["draft-2", { ...f.getDraft(), draftId: "draft-2", message: "Second commit" }],
    ])
    vi.mocked(f.ports.versioning.getSettings).mockResolvedValue({ ok: false, error: "Settings unavailable" })
    vi.mocked(f.ports.versioning.openDraft).mockImplementation((_sessionId, _vcs, _scope, _paths, reviewId) =>
      Promise.resolve({ ok: true, value: { ok: true, value: { draftId: reviewId ?? "draft-1", scopeRoot: "Q:/app", title: "Commit SVN" }, messageApplied: false } }))
    vi.mocked(f.ports.versioning.readCommit).mockImplementation((id) =>
      Promise.resolve({ ok: true, value: drafts.has(id) ? structuredClone(drafts.get(id)!) : null }))
    vi.mocked(f.ports.versioning.runCommit).mockImplementation(({ draftId }) =>
    {
      const held = drafts.get(draftId)!
      drafts.set(draftId, { ...held, revision: held.revision + 1, phase: { kind: "done", revision: "r4", output: "Committed revision 4.", finishedAt: 2 } })
      f.setDraft(drafts.get(draftId)!)
      return Promise.resolve({ ok: true, value: { ok: true, revision: "r4" } })
    })
    const view = render(<CommitPane sessionId="session" item={{ ...f.item, reviewId: "draft-1" }} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Settings unavailable"))
    expect(screen.queryByRole("button", { name: "Commit files" })).toBeNull()

    view.rerender(<CommitPane sessionId="session" item={{ ...f.item, reviewId: "draft-2" }} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("Second commit"))
    expect(screen.getByRole("status")).not.toHaveTextContent("Settings unavailable")
    expect(screen.getByRole("status")).not.toHaveTextContent("Committed r4")
    expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled()
    expect(close).not.toHaveBeenCalled()
  })

  it("Escape closes without committing and Enter obeys the disabled Commit files state", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByText("Select none"))
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" })
    expect(close).toHaveBeenCalledOnce()
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
  })

  it("the heading checkbox checks every eligible file when some are unchecked and clears them when all are checked", async () =>
  {
    const f = CommitPaneTest.fixture()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const all = screen.getByLabelText<HTMLInputElement>("Include all")
    expect(all).toBeChecked()
    fireEvent.click(screen.getByLabelText("Include a.txt"))
    expect(all).not.toBeChecked()
    expect(all.indeterminate).toBe(true)
    fireEvent.click(all)
    expect(all).toBeChecked()
    expect(all.indeterminate).toBe(false)
    for (const path of ["a.txt", "b.txt", "shared/external.txt"]) expect(screen.getByLabelText(`Include ${path}`)).toBeChecked()
    expect(screen.getByLabelText("Include conflict.txt")).not.toBeChecked()
    fireEvent.click(all)
    for (const path of ["a.txt", "b.txt", "shared/external.txt"]) expect(screen.getByLabelText(`Include ${path}`)).not.toBeChecked()
    expect(all.indeterminate).toBe(false)
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
  })

  it("includes directory property changes in the main and external selections", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.snapshot.entries = [CommitPaneTest.entry("src", "modified", "directory"), CommitPaneTest.entry("src/a.txt"),
      CommitPaneTest.entry("new", "untracked", "directory"), CommitPaneTest.entry("added", "added", "directory"),
      CommitPaneTest.entry("deleted", "deleted", "directory"), CommitPaneTest.entry("missing", "missing", "directory"),
      CommitPaneTest.entry("shared/app", "modified", "directory"), CommitPaneTest.entry("shared/app/hub", "modified", "directory"),
      CommitPaneTest.entry("shared/app/hub/app.ts"), CommitPaneTest.entry("shared/app/new", "untracked", "directory"),
      CommitPaneTest.entry("shared/app/deleted", "deleted", "directory")]
    f.snapshot.externalRoots = [{ path: "Q:/app/shared/app", displayPath: "shared/app",
      fileIds: f.snapshot.entries.filter((entry) => entry.displayPath.startsWith("shared/app")).map((entry) => entry.fileId) }]
    const separately = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={separately} />)
    await screen.findByLabelText("Include src/a.txt")
    for (const path of ["src", "shared/app", "shared/app/hub"])
      expect(screen.getByLabelText(`Include ${path}`)).toBeChecked()
    for (const path of ["src/a.txt", "new", "added", "deleted", "missing"])
      expect(screen.getByLabelText(`Include ${path}`)).toBeChecked()
    for (const path of ["shared/app/hub/app.ts", "shared/app/new", "shared/app/deleted"])
      expect(screen.getByLabelText(`Include ${path}`)).toBeChecked()
    expect(screen.getAllByText("11 selected")).toHaveLength(2)
    fireEvent.click(screen.getByRole("button", { name: "Commit separately" }))
    expect(separately).toHaveBeenCalledWith("Q:/app/shared/app")
    fireEvent.click(screen.getByRole("button", { name: "Select none" }))
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Select all" }))
    expect(screen.getAllByText("11 selected")).toHaveLength(2)
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledWith(expect.objectContaining({
      fileIds: f.snapshot.entries.map((entry) => entry.fileId),
      includeExternals: true,
    })))
  })

  it("commits a property-only selection without selecting modified children", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.snapshot.entries = [CommitPaneTest.entry("shared", "modified", "directory"), CommitPaneTest.entry("shared/file.txt")]
    f.snapshot.externalRoots = []
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include shared")
    expect(screen.getByLabelText("Commits directory properties only; select its files individually")).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText("Include shared/file.txt"))
    expect(screen.getByLabelText("Include shared")).toBeChecked()
    expect(screen.getAllByText("1 selected")).toHaveLength(2)
    expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled()
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledWith(expect.objectContaining({ fileIds: ["shared"] })))
  })

  it("shows the BASE and working values of property changes, of directories and the scope itself too", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.snapshot.entries = [
      { ...CommitPaneTest.entry("src", "modified", "directory"), properties: { changes: [
        { name: "svn:externals", before: null, after: "^/lib lib" },
        { name: "svn:ignore", before: "x\r\ny\r\n", after: "x\r\nz\r\n" },
      ], detail: null } },
      { ...CommitPaneTest.entry("src/limit.txt"), properties: { changes: [{ name: "jamat:test", before: "base", after: null }], detail: null } },
      CommitPaneTest.entry("src/plain.txt"),
    ]
    f.snapshot.externalRoots = []
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include src")
    expect(screen.getAllByLabelText("Properties changed")).toHaveLength(2)

    fireEvent.contextMenu(screen.getByText("src/plain.txt"))
    expect(screen.getByRole("menuitem", { name: "Show property changes" })).toBeDisabled()
    fireEvent.keyDown(document.activeElement!, { key: "Escape" })
    fireEvent.contextMenu(screen.getByText("src/"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Show property changes" }))
    const panel = screen.getByRole("region", { name: "Property changes of src/" })
    expect(within(panel).getAllByRole("row").map((row) => row.textContent)).toEqual([
      "PropertyChangeBASEWorking copy",
      "svn:externalsadded(none)^/lib lib",
      "svn:ignorechangedx\r\ny\r\nx\r\nz\r\n",
    ])
    fireEvent.click(within(panel).getByRole("button", { name: "Close property changes" }))
    expect(screen.queryByRole("region", { name: "Property changes of src/" })).toBeNull()

    fireEvent.doubleClick(screen.getByText("src/"))
    expect(screen.getByRole("region", { name: "Property changes of src/" })).toBeInTheDocument()
    fireEvent.contextMenu(screen.getByText("src/limit.txt"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Show property changes" }))
    expect(within(screen.getByRole("region", { name: "Property changes of src/limit.txt" })).getByRole("row", { name: /jamat:test/ }))
      .toHaveTextContent("jamat:testremovedbase(none)")
    expect(f.ports.openFile).not.toHaveBeenCalled()
  })

  it("selects rows independently of commit checkboxes and opens the selected file from its menu", async () =>
  {
    const f = CommitPaneTest.fixture()
    const open = vi.fn(() => null)
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={open} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const a = screen.getByRole("row", { name: /^Include a\.txt/ })
    const b = screen.getByRole("row", { name: /^Include b\.txt/ })
    fireEvent.click(within(a).getByText("a.txt"))
    expect(a).toHaveAttribute("aria-selected", "true")
    expect(screen.getByLabelText("Include a.txt")).toBeChecked()
    expect(f.ports.openFile).not.toHaveBeenCalled()
    fireEvent.keyDown(a, { key: "ArrowDown" })
    expect(b).toHaveFocus()
    fireEvent.contextMenu(a, { clientX: 20, clientY: 30 })
    expect(a).toHaveAttribute("aria-selected", "true")
    expect(b).toHaveAttribute("aria-selected", "false")
    fireEvent.click(screen.getByRole("menuitem", { name: "Show diff" }))
    await waitFor(() => expect(f.ports.openFile).toHaveBeenCalledWith("snapshot", "a.txt"))
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
    expect(screen.getByLabelText("Include b.txt")).toBeChecked()
  })

  it("groups file actions on the right and reloads after Tortoise closes without running a Jamat commit", async () =>
  {
    const f = CommitPaneTest.fixture()
    let close!: () => void
    vi.mocked(f.ports.versioning.openTortoise).mockImplementation(() => new Promise((resolve) => { close = () => resolve({ ok: true, value: { ok: true } }) }))
    const view = render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    expect(within(view.container.querySelector<HTMLElement>(".commit-actions-left")!).getAllByRole("button").map((button) => button.textContent))
      .toEqual(["Commit files", "Close view"])
    expect(within(view.container.querySelector<HTMLElement>(".commit-actions-right")!).getAllByRole("button").map((button) => button.textContent))
      .toEqual(["Reload", "Revert selected (2)…", "Open in Tortoise"])
    const reads = vi.mocked(f.ports.versioning.commitFiles).mock.calls.length
    fireEvent.click(screen.getByRole("button", { name: "Open in Tortoise" }))
    expect(f.ports.versioning.openTortoise).toHaveBeenCalledExactlyOnceWith("draft", "Proposed message")
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Revert selected (2)…" })).toBeDisabled()
    expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads)
    await act(() => { close(); return Promise.resolve() })
    await waitFor(() => expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads + 1))
    expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled()
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
  })

  it.each(["svn", "git"] as const)("closes the %s pane after Tortoise closes and its refreshed list is empty", async (vcs) =>
  {
    const f = CommitPaneTest.fixture(vcs)
    const close = vi.fn()
    let finishTortoise!: () => void
    let finishRead!: (answer: Awaited<ReturnType<CommitPanePorts["versioning"]["commitFiles"]>>) => void
    vi.mocked(f.ports.versioning.openTortoise).mockImplementation(() => new Promise((resolve) =>
    {
      finishTortoise = () => resolve({ ok: true, value: { ok: true } })
    }))
    const view = render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    vi.mocked(f.ports.versioning.commitFiles).mockImplementation(() => new Promise((resolve) => { finishRead = resolve }))
    fireEvent.click(screen.getByRole("button", { name: "Open in Tortoise" }))
    expect(close).not.toHaveBeenCalled()
    await act(() => { finishTortoise(); return Promise.resolve() })
    expect(close).not.toHaveBeenCalled()
    await act(() =>
    {
 finishRead({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "empty", entries: [],
    } } }); return Promise.resolve()
})
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
    view.unmount()
    await waitFor(() => expect(f.ports.versioning.closeCommit).toHaveBeenCalledExactlyOnceWith("draft"))
  })

  it("keeps remaining external changes and closes after Reload removes the last visible row", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "external-only", entries: [CommitPaneTest.entry("shared/external.txt")],
    } } })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(screen.queryByLabelText("Include a.txt")).toBeNull())
    expect(screen.getByRole("button", { name: "Commit separately" })).toBeEnabled()
    expect(close).not.toHaveBeenCalled()
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "properties-only", entries: [CommitPaneTest.entry("shared", "modified", "directory")],
    } } })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await screen.findByLabelText("Include shared")
    expect(screen.getByLabelText("Include shared")).not.toBeChecked()
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
    fireEvent.click(screen.getByLabelText("Include shared"))
    expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled()
    expect(close).not.toHaveBeenCalled()
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "empty", entries: [],
    } } })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
  })

  it("does not close an initially empty list or treat a failed read as an empty refresh", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, entries: [],
    } } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Reload" })).toBeEnabled())
    expect(close).not.toHaveBeenCalled()
    expect(screen.getByRole("status")).toHaveTextContent("Nothing to commit: this scope has no changes")
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: f.snapshot } })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await screen.findByLabelText("Include a.txt")
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: false, error: "Cannot read the working copy" })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Cannot read the working copy"))
    expect(close).not.toHaveBeenCalled()
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "empty", entries: [],
    } } })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
  })

  it("cancels an empty review when the person closes it, so its waiting agent goes on", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "source" })
    const decide = vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, revision: "" } }))
    Object.assign(f.ports.versioning, { decideCommit: decide })
    const close = vi.fn()
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: { ...f.snapshot, entries: [] } } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Nothing to commit: this scope has no changes"))
    fireEvent.click(screen.getByRole("button", { name: "Close view" }))
    await waitFor(() => expect(close).toHaveBeenCalled())
    expect(decide).toHaveBeenCalledWith(expect.objectContaining({ kind: "cancel", draftId: "draft", epoch: "source" }))
    expect(f.ports.reportError).not.toHaveBeenCalled()
  })

  it("cancels a review that Reload emptied before it closes the pane", async () =>
  {
    const f = CommitPaneTest.fixture()
    const cancel = vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, value: {} } }))
    Object.assign(f.ports.versioning, { cancelCommit: cancel })
    const close = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: { ...f.snapshot, snapshotId: "empty", entries: [] } } })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(close).toHaveBeenCalled())
    expect(cancel).toHaveBeenCalledWith("draft")
  })

  it("does not call a list that its read could not complete empty", async () =>
  {
    const f = CommitPaneTest.fixture()
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, entries: [], warnings: ["SVN BASE: svn: E155007: not a working copy"],
    } } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByText("SVN BASE: svn: E155007: not a working copy")
    expect(screen.getByRole("status")).not.toHaveTextContent("Nothing to commit")
  })

  it("keeps operation errors visible even if their automatic refresh has no visible rows", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    vi.mocked(f.ports.versioning.runCommit).mockResolvedValue({ ok: true, value: {
      ok: false, code: "vcs-failed", detail: "SVN update failed", reloadRequired: true,
    } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "empty", entries: [],
    } } })
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.queryByLabelText("Include a.txt")).toBeNull())
    expect(screen.getByRole("status")).toHaveTextContent("SVN update failed")
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(close).toHaveBeenCalledOnce())
  })

  it("reverts only the context row and reloads after confirmation, keeping other checkboxes", async () =>
  {
    const f = CommitPaneTest.fixture()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "refreshed", entries: f.snapshot.entries.filter((entry) => entry.fileId !== "a.txt"),
    } } })
    fireEvent.contextMenu(screen.getByText("a.txt"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Revert…" }))
    await waitFor(() => expect(f.ports.versioning.revertCommitFile).toHaveBeenCalledWith({ draftId: "draft", snapshotId: "snapshot", fileIds: ["a.txt"] }))
    await waitFor(() => expect(screen.queryByLabelText("Include a.txt")).toBeNull())
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
    vi.mocked(f.ports.versioning.revertCommitFile).mockResolvedValue({ ok: true, value: { ok: true, reverted: false } })
    const reads = vi.mocked(f.ports.versioning.commitFiles).mock.calls.length
    fireEvent.contextMenu(screen.getByText("b.txt"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Revert…" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Reload" })).toBeEnabled())
    expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads)
  })

  it("reverts checked supported files from the footer and keeps the edited message", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.snapshot.entries = [...f.snapshot.entries, CommitPaneTest.entry("new.txt", "added"), CommitPaneTest.entry("folder", "modified", "directory"), CommitPaneTest.entry("keep.txt")]
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include keep.txt")
    fireEvent.click(screen.getByLabelText("Include keep.txt"))
    fireEvent.change(screen.getByRole("textbox", { name: "Commit message" }), { target: { value: "Keep this message" } })
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "refreshed", entries: f.snapshot.entries.filter((entry) => !["a.txt", "b.txt"].includes(entry.fileId)),
    } } })
    fireEvent.click(screen.getByRole("button", { name: "Revert selected (2)…" }))
    await waitFor(() => expect(f.ports.versioning.revertCommitFile).toHaveBeenCalledExactlyOnceWith({ draftId: "draft", snapshotId: "snapshot", fileIds: ["a.txt", "b.txt"] }))
    await waitFor(() => expect(screen.queryByLabelText("Include a.txt")).toBeNull())
    expect(screen.getByLabelText("Include keep.txt")).not.toBeChecked()
    expect(screen.getByLabelText("Include new.txt")).toBeChecked()
    expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveValue("Keep this message")
    expect(screen.getByRole("button", { name: "Revert selected (0)…" })).toBeDisabled()
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
  })

  it("reloads after a partial revert failure and reports its progress", async () =>
  {
    const f = CommitPaneTest.fixture()
    vi.mocked(f.ports.versioning.revertCommitFile).mockResolvedValue({ ok: true, value: { ok: false, code: "vcs-failed", detail: "Reverted 1 of 2 files. b.txt: File is locked" } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const reads = vi.mocked(f.ports.versioning.commitFiles).mock.calls.length
    fireEvent.click(screen.getByRole("button", { name: "Revert selected (2)…" }))
    await waitFor(() => expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads + 1))
    expect(screen.getByRole("status")).toHaveTextContent("Reverted 1 of 2 files.")
  })

  it("disables revert for conflicts and external rows and diff while a write is running", () =>
  {
    const f = CommitPaneTest.fixture()
    const { rerender } = render(<CommitTargetsList snapshot={f.snapshot} checked={new Set()} disabled={false}
      onChange={vi.fn()} onOpen={vi.fn()} onMenuOpen={vi.fn()} onOpenExternal={vi.fn()} onRevert={vi.fn()} onOpenSeparately={vi.fn()} />)
    for (const name of ["conflict.txt", "shared/external.txt"])
    {
      fireEvent.contextMenu(screen.getByText(name))
      expect(screen.getByRole("menuitem", { name: "Revert…" })).toBeDisabled()
      expect(screen.getByRole("menuitem", { name: "Show external diff" })).toBeEnabled()
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
    }
    rerender(<CommitTargetsList snapshot={f.snapshot} checked={new Set()} disabled
      onChange={vi.fn()} onOpen={vi.fn()} onMenuOpen={vi.fn()} onOpenExternal={vi.fn()} onRevert={vi.fn()} onOpenSeparately={vi.fn()} />)
    fireEvent.contextMenu(screen.getByText("a.txt"))
    expect(screen.getByRole("menuitem", { name: "Show diff" })).toBeDisabled()
    expect(screen.getByRole("menuitem", { name: "Show external diff" })).toBeDisabled()
    expect(screen.getByRole("menuitem", { name: "Revert…" })).toBeDisabled()
  })

  it("uses the external viewer without allocating a split item and reports its refusal", async () =>
  {
    const f = CommitPaneTest.fixture()
    vi.mocked(f.ports.versioning.getSettings).mockResolvedValue({ ok: true, value: { mode: "checkpoints", diffTool: { kind: "external", command: "tool", argumentTemplate: "\"$1\" \"$2\"" } } })
    vi.mocked(f.ports.versioning.externalDiff).mockResolvedValue({ ok: true, value: { ok: false, detail: "Tool is missing" } })
    const open = vi.fn(() => null)
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={open} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.contextMenu(screen.getByText("a.txt"))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Show external diff" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Tool is missing"))
    expect(f.ports.versioning.externalDiff).toHaveBeenCalledWith({ snapshotId: "snapshot", fileId: "a.txt", baselineId: "base" })
    expect(f.ports.openFile).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it("refreshes external availability on each menu opening and keeps double-click and Show diff internal", async () =>
  {
    const f = CommitPaneTest.fixture()
    const open = vi.fn(() => null)
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={open} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.contextMenu(screen.getByText("a.txt"))
    await waitFor(() => expect(f.ports.versioning.getSettings).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole("menuitem", { name: "Show external diff" })).toBeNull()
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" })
    vi.mocked(f.ports.versioning.getSettings).mockResolvedValue({ ok: true, value: { mode: "checkpoints", diffTool: { kind: "external", command: "tool", argumentTemplate: "$1 $2" } } })
    fireEvent.keyDown(screen.getByRole("row", { name: /^Include a\.txt/ }), { key: "F10", shiftKey: true })
    expect(await screen.findByRole("menuitem", { name: "Show external diff" })).toBeEnabled()
    fireEvent.click(screen.getByRole("menuitem", { name: "Show diff" }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(1))
    fireEvent.doubleClick(screen.getByText("a.txt"))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    expect(f.ports.versioning.externalDiff).not.toHaveBeenCalled()
    vi.mocked(f.ports.versioning.getSettings).mockResolvedValue({ ok: true, value: { mode: "checkpoints", diffTool: { kind: "internal" } } })
    fireEvent.contextMenu(screen.getByText("a.txt"))
    await waitFor(() => expect(f.ports.versioning.getSettings).toHaveBeenCalledTimes(4))
    expect(screen.queryByRole("menuitem", { name: "Show external diff" })).toBeNull()
  })
  it("keeps conflicts unchecked and commits checked main and external files with the edited message", async () =>
  {
    const f = CommitPaneTest.fixture()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByLabelText("Include a.txt")).toBeChecked())
    expect(screen.getByLabelText("Include conflict.txt")).toBeDisabled()
    expect(screen.getByLabelText("Include shared/external.txt")).toBeChecked()
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    fireEvent.change(screen.getByRole("textbox", { name: "Commit message" }), { target: { value: "Human message\n\nDetails" } })
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledWith({ draftId: "draft", snapshotId: "snapshot",
      fileIds: ["a.txt", "shared/external.txt"], message: "Human message\n\nDetails", includeExternals: true }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Committed revision 4."))
    expect(screen.getByRole("button", { name: "Close view" })).toBeEnabled()
    expect(screen.queryByRole("button", { name: "Commit files" })).toBeNull()
  })

  it("removes an external from the shared selection when choosing a separate message tab", async () =>
  {
    const f = CommitPaneTest.fixture()
    const separate = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={separate} />)
    await screen.findByLabelText("Include shared/external.txt")
    fireEvent.click(screen.getByRole("button", { name: "Commit separately" }))
    expect(separate).toHaveBeenCalledExactlyOnceWith("Q:/app/shared")
    expect(screen.getByLabelText("Include shared/external.txt")).not.toBeChecked()
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledExactlyOnceWith({
      draftId: "draft", snapshotId: "snapshot", fileIds: ["a.txt", "b.txt"], message: "Proposed message", includeExternals: true,
    }))
  })

  it("opens external files by double-click, Show diff and the configured external viewer from the main pane", async () =>
  {
    const f = CommitPaneTest.fixture()
    const open = vi.fn(() => null)
    vi.mocked(f.ports.versioning.getSettings).mockResolvedValue({ ok: true, value: {
      mode: "checkpoints", diffTool: { kind: "external", command: "tool", argumentTemplate: "$1 $2" },
    } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={open} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include shared/external.txt")
    fireEvent.doubleClick(screen.getByText("shared/external.txt"))
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ fileId: "shared/external.txt" })))
    expect(f.ports.openFile).toHaveBeenCalledWith("snapshot", "shared/external.txt")
    fireEvent.contextMenu(screen.getByText("shared/external.txt"))
    fireEvent.click(screen.getByRole("menuitem", { name: "Show diff" }))
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2))
    fireEvent.contextMenu(screen.getByText("shared/external.txt"))
    fireEvent.click(await screen.findByRole("menuitem", { name: "Show external diff" }))
    await waitFor(() => expect(f.ports.versioning.externalDiff).toHaveBeenCalledExactlyOnceWith({
      snapshotId: "snapshot", fileId: "shared/external.txt", baselineId: "base",
    }))
    expect(f.ports.versioning.runCommit).not.toHaveBeenCalled()
  })

  it("refreshes a partially committed batch without retrying and retains the message and remaining choices", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    const detail = "Committed: shared 42. Main scope failed. Review the remaining files."
    vi.mocked(f.ports.versioning.runCommit).mockResolvedValue({ ok: true, value: {
      ok: false, code: "vcs-failed", detail, reloadRequired: true,
    } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    fireEvent.click(screen.getByLabelText("Include a.txt"))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Shared message" } })
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "remaining", entries: f.snapshot.entries.filter((entry) => entry.fileId !== "shared/external.txt"),
    } } })
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.queryByLabelText("Include shared/external.txt")).toBeNull())
    expect(screen.getByLabelText("Include a.txt")).not.toBeChecked()
    expect(screen.getByLabelText("Include b.txt")).toBeChecked()
    expect(screen.getByRole("textbox")).toHaveValue("Shared message")
    expect(screen.getByRole("status")).toHaveTextContent(detail)
    expect(f.ports.versioning.runCommit).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenNthCalledWith(2, {
      draftId: "draft", snapshotId: "remaining", fileIds: ["b.txt"], message: "Shared message", includeExternals: true,
    }))
  })

  it("shows the diff cap refusal and releases the temporary document grant", async () =>
  {
    const f = CommitPaneTest.fixture()
    const open = vi.fn(() => "The split already holds 8 files. Close one before opening another.")
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={open} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.doubleClick(screen.getByText("a.txt"))
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ fileId: "a.txt" })))
    expect(screen.getByRole("status")).toHaveTextContent("The split already holds 8 files.")
    expect(f.ports.releaseFile).toHaveBeenCalledWith("document")
  })

  it("offers Reload after a stale refusal and keeps selection by path across fresh IDs", async () =>
  {
    const f = CommitPaneTest.fixture()
    vi.mocked(f.ports.versioning.runCommit).mockResolvedValue({ ok: true, value: { ok: false, code: "stale", detail: "a.txt changed since you looked; reload the list" } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("stale:"))
    const refreshed = { ...f.snapshot, snapshotId: "snapshot2", entries: f.snapshot.entries.map((entry) => ({ ...entry, fileId: `${entry.fileId}-2` })),
      externalRoots: [{ ...f.snapshot.externalRoots[0], fileIds: ["shared/external.txt-2"] }] }
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: refreshed } })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Reload" })).toBeEnabled())
    expect(screen.getByLabelText("Include a.txt")).toBeChecked()
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    fireEvent.click(screen.getByRole("button", { name: "Select none" }))
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
  })

  it.each(["svn", "git"] as const)("reloads an invalid %s list and waits for an explicit retry with the refreshed selection", async (vcs) =>
  {
    const f = CommitPaneTest.fixture(vcs)
    const close = vi.fn()
    vi.mocked(f.ports.versioning.runCommit).mockResolvedValueOnce({ ok: true,
      value: { ok: false, code: "invalid-target", detail: "The file list does not belong to this dialog; reload it", reloadRequired: true } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this review message" } })
    const reads = vi.mocked(f.ports.versioning.commitFiles).mock.calls.length
    let finish!: (value: Awaited<ReturnType<CommitPanePorts["versioning"]["commitFiles"]>>) => void
    vi.mocked(f.ports.versioning.commitFiles).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Reloading the file list..."))
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" })
    expect(f.ports.versioning.runCommit).toHaveBeenCalledTimes(1)
    const refreshed = { ...f.snapshot, snapshotId: "refreshed",
      entries: [...f.snapshot.entries.map((entry) => ({ ...entry, fileId: `${entry.fileId}-2` })), CommitPaneTest.entry("new.txt", "untracked")],
      externalRoots: [{ ...f.snapshot.externalRoots[0], fileIds: ["shared/external.txt-2"] }] }
    await act(() => { finish({ ok: true, value: { ok: true, value: refreshed } }); return Promise.resolve() })
    expect(screen.getByRole("status")).toHaveTextContent("File list reloaded. Review the files and selection, then click Commit files again.")
    expect(screen.getByRole("textbox")).toHaveValue("Keep this review message")
    expect(screen.getByLabelText("Include a.txt")).toBeChecked()
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    expect(screen.getByLabelText("Include new.txt")).not.toBeChecked()
    expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads + 1)
    expect(f.ports.versioning.runCommit).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText("Include new.txt"))
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: refreshed } })
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads + 2))
    expect(screen.getByLabelText("Include new.txt")).toBeChecked()
    fireEvent.click(screen.getByLabelText("Include new.txt"))
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenNthCalledWith(2, {
      draftId: "draft", snapshotId: "refreshed", fileIds: ["a.txt-2", "shared/external.txt-2"], message: "Keep this review message",
      ...(vcs === "svn" ? { includeExternals: true } : {}),
    }))
  })

  it("reports a failed automatic reload and blocks committing the old list until a reload succeeds", async () =>
  {
    const f = CommitPaneTest.fixture()
    vi.mocked(f.ports.versioning.runCommit).mockResolvedValueOnce({ ok: true,
      value: { ok: false, code: "invalid-target", detail: "Reload the list", reloadRequired: true } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValueOnce({ ok: false, error: "Cannot read the working copy" })
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Cannot read the working copy"))
    expect(screen.getByRole("status")).not.toHaveTextContent("File list reloaded")
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
    expect(f.ports.versioning.runCommit).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", { name: "Reload" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    expect(f.ports.versioning.runCommit).toHaveBeenCalledTimes(1)
  })

  it("keeps conflict backup files unchecked after SVN recovery without any prior checkbox edit", async () =>
  {
    const f = CommitPaneTest.fixture()
    const detail = "SVN update left conflicts in a.txt"
    vi.mocked(f.ports.versioning.runCommit).mockResolvedValueOnce({ ok: true,
      value: { ok: false, code: "vcs-failed", detail, reloadRequired: true } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    const backups = ["a.txt.mine", "a.txt.r901", "a.txt.r902"]
    const refreshed = { ...f.snapshot, snapshotId: "after-update",
      entries: [...f.snapshot.entries.map((entry) => ({ ...entry, fileId: `${entry.fileId}-2`,
        status: entry.fileId === "a.txt" ? "conflicted" as const : entry.status })),
      ...backups.map((path) => CommitPaneTest.entry(path, "untracked"))],
      externalRoots: [{ ...f.snapshot.externalRoots[0], fileIds: ["shared/external.txt-2"] }] }
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: refreshed } })
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.getByLabelText("Include a.txt")).toBeDisabled())
    for (const path of backups) expect(screen.getByLabelText(`Include ${path}`)).not.toBeChecked()
    expect(screen.getByLabelText("Include b.txt")).toBeChecked()
    expect(screen.getByLabelText("Include shared/external.txt")).toBeChecked()
    expect(screen.getByRole("status")).toHaveTextContent(detail)
    expect(f.ports.versioning.runCommit).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenNthCalledWith(2, {
      draftId: "draft", snapshotId: "after-update", fileIds: ["b.txt-2", "shared/external.txt-2"],
      message: "Proposed message", includeExternals: true,
    }))
  })

  it("does not reload after an unrelated invalid target refusal", async () =>
  {
    const f = CommitPaneTest.fixture()
    vi.mocked(f.ports.versioning.runCommit).mockResolvedValue({ ok: true,
      value: { ok: false, code: "invalid-target", detail: "Too many commit targets" } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit files" })).toBeEnabled())
    const reads = vi.mocked(f.ports.versioning.commitFiles).mock.calls.length
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Too many commit targets"))
    expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads)
  })

  it("reloads after SVN recovery, reports its result and preserves the message and unchecked paths", async () =>
  {
    const f = CommitPaneTest.fixture()
    const close = vi.fn()
    const detail = "SVN update left conflicts in app/file.ts. Original commit error: E155011"
    vi.mocked(f.ports.versioning.runCommit).mockResolvedValue({ ok: true, value: { ok: false, code: "vcs-failed", detail, reloadRequired: true } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={close} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep my message" } })
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("Keep my message"))
    const reads = vi.mocked(f.ports.versioning.commitFiles).mock.calls.length
    vi.mocked(f.ports.versioning.commitFiles).mockResolvedValue({ ok: true, value: { ok: true, value: {
      ...f.snapshot, snapshotId: "new", entries: f.snapshot.entries.map((entry) => ({ ...entry, fileId: `${entry.fileId}-2` })),
    } } })
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.commitFiles).toHaveBeenCalledTimes(reads + 1))
    expect(screen.getByRole("status")).toHaveTextContent(detail)
    expect(screen.getByRole("textbox")).toHaveValue("Keep my message")
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    expect(f.ports.versioning.runCommit).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
  })

  it("shows update progress and keeps commit and cancellation disabled while updating", async () =>
  {
    const f = CommitPaneTest.fixture()
    const current = await f.ports.versioning.readCommit("draft")
    if (!current.ok || current.value === null) throw new Error("No fixture draft")
    vi.mocked(f.ports.versioning.readCommit).mockResolvedValue({ ok: true, value: { ...current.value,
      phase: { kind: "running", startedAt: 1, detail: "SVN is out of date. Updating this commit scope..." } } })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Updating this commit scope"))
    expect(screen.getByRole("button", { name: "Commit files" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Close view" })).toBeDisabled()
  })

  it("shares a lease across StrictMode remount and two panes, closing it only after the last pane", async () =>
  {
    const f = CommitPaneTest.fixture()
    const pane = <StrictMode><CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} /></StrictMode>
    const first = render(pane)
    const second = render(pane)
    await waitFor(() => expect(screen.getAllByRole("textbox")).toHaveLength(2))
    expect(f.ports.versioning.openDraft).toHaveBeenCalledTimes(1)
    first.unmount()
    await act(async () => { await Promise.resolve() })
    expect(f.ports.versioning.closeCommit).not.toHaveBeenCalled()
    second.unmount()
    await waitFor(() => expect(f.ports.versioning.closeCommit).toHaveBeenCalledWith("draft"))
  })

  it.each(["added", "untracked"] as const)("keeps required %s ancestors checked and counted in the flat list", (status) =>
  {
    const f = CommitPaneTest.fixture()
    const snapshot = { ...f.snapshot, externalRoots: [], entries: [CommitPaneTest.entry("new", status, "directory"), CommitPaneTest.entry("new/nested", status, "directory"), CommitPaneTest.entry("new/nested/a.txt", status)] }
    render(<CommitTargetsList snapshot={snapshot} checked={new Set(["new/nested/a.txt"])} disabled={false} onChange={vi.fn()} onOpen={vi.fn()} onMenuOpen={vi.fn()} onOpenExternal={null} onRevert={vi.fn()} onOpenSeparately={vi.fn()} />)
    expect(screen.getByLabelText("Include new")).toBeChecked()
    expect(screen.getByLabelText("Include new")).toBeDisabled()
    expect(screen.getByLabelText("Include new/nested")).toBeChecked()
    expect(screen.getByLabelText("Include new/nested")).toBeDisabled()
    expect(screen.getByText("3 selected")).toBeInTheDocument()
  })

  /**
   * A copy publishes its whole subtree from the copyfrom source, so these rows exist to be READ.
   * Offering a checkbox that SVN would ignore is the one thing the pane must not do.
   */
  it("draws what a copied directory carries and locks those rows to it", () =>
  {
    const f = CommitPaneTest.fixture()
    const snapshot = { ...f.snapshot, externalRoots: [], entries: [
      CommitPaneTest.entry("react", "added", "directory"),
      CommitPaneTest.entry("react/axClientOnly.tsx", "copied"),
      CommitPaneTest.entry("react/axReactTypes.ts", "copied"),
    ] }
    const onChange = vi.fn()
    render(<CommitTargetsList snapshot={snapshot} checked={new Set(["react"])} disabled={false} onChange={onChange} onOpen={vi.fn()} onMenuOpen={vi.fn()} onOpenExternal={null} onRevert={vi.fn()} onOpenSeparately={vi.fn()} />)
    for (const name of ["Include react/axClientOnly.tsx", "Include react/axReactTypes.ts"])
    {
      expect(screen.getByLabelText(name)).toBeChecked()
      expect(screen.getByLabelText(name)).toBeDisabled()
    }
    // One target, not three: the directory is what gets committed.
    expect(screen.getByText("1 selected")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Select all" }))
    expect(onChange).toHaveBeenCalledWith(new Set(["react"]))
  })

  it("draws a directory copied whole with too many items as one checkable row with its count", () =>
  {
    const f = CommitPaneTest.fixture()
    const snapshot = { ...f.snapshot, externalRoots: [], entries: [
      { ...CommitPaneTest.entry("xObsolete/Atlantic18", "added", "directory"), carriedItems: 5_807 },
    ] }
    render(<CommitTargetsList snapshot={snapshot} checked={new Set(["xObsolete/Atlantic18"])} disabled={false} onChange={vi.fn()} onOpen={vi.fn()} onMenuOpen={vi.fn()} onOpenExternal={null} onRevert={vi.fn()} onOpenSeparately={vi.fn()} />)
    expect(screen.getByLabelText("Include xObsolete/Atlantic18")).toBeChecked()
    expect(screen.getByLabelText("Include xObsolete/Atlantic18")).toBeEnabled()
    expect(screen.getByText("(5807 items)")).toBeInTheDocument()
    expect(screen.getByLabelText("Copied whole: its 5807 items commit with this directory and are not listed")).toBeInTheDocument()
    expect(screen.getByText("1 selected")).toBeInTheDocument()
  })

  it("unchecks a copied directory and its carried rows together", () =>
  {
    const f = CommitPaneTest.fixture()
    const snapshot = { ...f.snapshot, externalRoots: [], entries: [
      CommitPaneTest.entry("react", "added", "directory"),
      CommitPaneTest.entry("react/axClientOnly.tsx", "copied"),
    ] }
    render(<CommitTargetsList snapshot={snapshot} checked={new Set()} disabled={false} onChange={vi.fn()} onOpen={vi.fn()} onMenuOpen={vi.fn()} onOpenExternal={null} onRevert={vi.fn()} onOpenSeparately={vi.fn()} />)
    expect(screen.getByLabelText("Include react")).not.toBeChecked()
    expect(screen.getByLabelText("Include react/axClientOnly.tsx")).not.toBeChecked()
    expect(screen.getByText("0 selected")).toBeInTheDocument()
  })

  it("lists directories among files in path order, each directory directly above its contents", () =>
  {
    const f = CommitPaneTest.fixture()
    const snapshot = { ...f.snapshot, externalRoots: [], entries: [
      CommitPaneTest.entry("b.txt"),
      CommitPaneTest.entry("app/foo.ts", "untracked"),
      CommitPaneTest.entry("app/foo/x.ts", "untracked"),
      CommitPaneTest.entry(".aidocs/plan.md", "untracked"),
      CommitPaneTest.entry("app/foo", "untracked", "directory"),
      CommitPaneTest.entry("app/bar.ts"),
    ] }
    render(<CommitTargetsList snapshot={snapshot} checked={new Set()} disabled={false} onChange={vi.fn()} onOpen={vi.fn()} onMenuOpen={vi.fn()} onOpenExternal={null} onRevert={vi.fn()} onOpenSeparately={vi.fn()} />)
    expect(screen.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label")).filter((label) => label !== "Include all")).toEqual([
      "Include .aidocs/plan.md", "Include app/bar.ts", "Include app/foo", "Include app/foo/x.ts", "Include app/foo.ts", "Include b.txt"])
  })

  /**
   * A runtime directory stops being versioned through `svn delete --keep-local`, which leaves its
   * files on disk. They return as untracked rows inside the deleted one, and adding any of them
   * replaces the directory instead of deleting it. Checked by default, that was one click away.
   */
  it("leaves what a deleted directory keeps on disk out of the commit and out of Select all", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.snapshot.externalRoots = []
    f.snapshot.entries = [
      CommitPaneTest.entry("data", "deleted", "directory"),
      CommitPaneTest.entry("data/records", "untracked", "directory"),
      CommitPaneTest.entry("data/records/run.json", "untracked"),
    ]
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include data/records")
    for (const name of ["Include data/records", "Include data/records/run.json"])
    {
      expect(screen.getByLabelText(name)).not.toBeChecked()
      expect(screen.getByLabelText(name)).toBeDisabled()
    }
    expect(screen.getByLabelText("Include data")).toBeChecked()
    expect(screen.getByText("1 selected", { selector: ".commit-selection span" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Select all" }))
    expect(screen.getByText("1 selected", { selector: ".commit-selection span" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledWith(expect.objectContaining({ fileIds: ["data"] })))
  })

  it("opens a new child diff and excludes an unchecked sibling from the commit request", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.snapshot.externalRoots = []
    f.snapshot.entries = [CommitPaneTest.entry("new", "untracked", "directory"), CommitPaneTest.entry("new/chosen.txt", "untracked"), CommitPaneTest.entry("new/unchecked.txt", "untracked")]
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include new/unchecked.txt")
    fireEvent.click(screen.getByLabelText("Include new/unchecked.txt"))
    expect(screen.getByText("2 selected", { selector: ".commit-selection span" })).toBeInTheDocument()
    fireEvent.doubleClick(screen.getByText("new/chosen.txt"))
    await waitFor(() => expect(f.ports.openFile).toHaveBeenCalledWith("snapshot", "new/chosen.txt"))
    fireEvent.click(screen.getByRole("button", { name: "Commit files" }))
    await waitFor(() => expect(f.ports.versioning.runCommit).toHaveBeenCalledWith(expect.objectContaining({ fileIds: ["new", "new/chosen.txt"] })))
  })

  it("virtualizes large file lists of 2,500 entries to a bounded window of DOM rows", () =>
  {
    const entries = Array.from({ length: 2_500 }, (_, index) => CommitPaneTest.entry(`src/file-${String(index).padStart(4, "0")}.ts`))
    const snapshot: FileChangesWorkingTreeSnapshot = {
      snapshotId: "large-snap",
      sessionId: "session",
      createdAt: 1,
      source: { requested: "svn", selected: "svn", available: ["svn"], fallbackReason: null },
      defaultBaseline: null,
      entries,
      externalRoots: [],
      warnings: [],
    }
    const checked = new Set(entries.map((entry) => entry.fileId))
    const view = render(<CommitTargetsList snapshot={snapshot} checked={checked} disabled={false} onChange={vi.fn()} onOpen={vi.fn()} onMenuOpen={vi.fn()} onOpenExternal={null} onRevert={vi.fn()} onOpenSeparately={vi.fn()} />)
    const renderedRows = view.container.querySelectorAll(".commit-target")
    expect(renderedRows.length).toBeGreaterThan(0)
    expect(renderedRows.length).toBeLessThan(200)
    expect(screen.getByText("2500 selected")).toBeInTheDocument()
  })

  it("isolates commit-message typing from re-rendering the file list", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.snapshot.externalRoots = []
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const message = await screen.findByRole("textbox", { name: "Commit message" })
    await screen.findByText("a.txt")
    const listBefore = screen.getByRole("grid", { name: "Commit files" })
    const sortSpy = vi.spyOn(Array.prototype, "sort")
    try
    {
      fireEvent.change(message, { target: { value: "Typing a commit message" } })
      expect(message).toHaveValue("Typing a commit message")
      expect(sortSpy).not.toHaveBeenCalled()
      expect(screen.getByRole("grid", { name: "Commit files" })).toBe(listBefore)
    }
    finally { sortSpy.mockRestore() }
  })

  it("coalesces three keystrokes within 250 ms into one editCommit with the last text (D9)", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "source" })
    const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>((request) =>
    {
      const value = { ...f.getDraft(), revision: f.getDraft().revision + 1, message: request.message ?? f.getDraft().message }
      f.setDraft(value)
      return Promise.resolve({ ok: true, value: { ok: true, value } })
    })
    Object.assign(f.ports.versioning, { editCommit: edit })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const message = await screen.findByRole("textbox", { name: "Commit message" })
    await waitFor(() => expect(message).not.toBeDisabled())
    vi.useFakeTimers()
    fireEvent.change(message, { target: { value: "[app] A" } })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    fireEvent.change(message, { target: { value: "[app] AB" } })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    fireEvent.change(message, { target: { value: "[app] ABC" } })
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(edit).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(60) })
    expect(edit).toHaveBeenCalledTimes(1)
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ message: "[app] ABC" }))
  })

  it("keeps queued local message text when a snapshot pushes before the typing pause ends (D9)", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "source", revision: 1 })
    const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>((request) =>
    {
      const value = { ...f.getDraft(), revision: f.getDraft().revision + 1, message: request.message ?? f.getDraft().message }
      f.setDraft(value)
      return Promise.resolve({ ok: true, value: { ok: true, value } })
    })
    Object.assign(f.ports.versioning, { editCommit: edit })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const message = await screen.findByRole("textbox", { name: "Commit message" })
    await waitFor(() => expect(message).not.toBeDisabled())
    fireEvent.change(message, { target: { value: "[app] Typing" } })
    expect(edit).not.toHaveBeenCalled()
    await act(() => { f.setDraft({ ...f.getDraft(), revision: 2, message: "Server pushed text" }); return Promise.resolve() })
    expect(message).toHaveValue("[app] Typing")
    await waitFor(() => expect(edit).toHaveBeenCalledTimes(1))
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ message: "[app] Typing" }))
  })

  it("flushes a queued message edit once before closing the draft on unmount (D9)", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "source" })
    const order: string[] = []
    const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>((request) =>
    {
      order.push(`edit:${request.message}`)
      const value = { ...f.getDraft(), revision: f.getDraft().revision + 1, message: request.message ?? f.getDraft().message }
      f.setDraft(value)
      return Promise.resolve({ ok: true, value: { ok: true, value } })
    })
    vi.mocked(f.ports.versioning.closeCommit).mockImplementation((id) =>
    {
      order.push(`close:${id}`)
      return Promise.resolve({ ok: true, value: undefined })
    })
    Object.assign(f.ports.versioning, { editCommit: edit })
    const view = render(<CommitPane sessionId="session" item={f.item} ports={f.ports} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const message = await screen.findByRole("textbox", { name: "Commit message" })
    await waitFor(() => expect(message).not.toBeDisabled())
    fireEvent.change(message, { target: { value: "[app] Unmount save" } })
    expect(edit).not.toHaveBeenCalled()
    view.unmount()
    await waitFor(() => expect(f.ports.versioning.closeCommit).toHaveBeenCalledTimes(1))
    expect(edit).toHaveBeenCalledTimes(1)
    expect(order).toEqual(["edit:[app] Unmount save", "close:draft"])
  })

  it("locks fixedSelection rows, hides bulk/group/separate controls, keeps setup rows unchecked and disabled, and sends fixed ids in review() (D12)", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({ ...f.getDraft(), epoch: "source" })
    f.snapshot.entries = [
      CommitPaneTest.entry("a.txt"),
      { ...CommitPaneTest.entry("setup.txt", "untracked"), origin: "setup" },
      CommitPaneTest.entry("shared/external.txt"),
    ]
    f.snapshot.externalRoots = [{ path: "Q:/app/shared", displayPath: "shared", fileIds: ["shared/external.txt"] }]
    const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>((request) =>
    {
      const value = { ...f.getDraft(), revision: f.getDraft().revision + 1, selection: request.selection ? { snapshotId: request.selection.snapshotId, paths: ["Q:/app/a.txt", "Q:/app/shared/external.txt"] } : f.getDraft().selection }
      f.setDraft(value)
      return Promise.resolve({ ok: true, value: { ok: true, value } })
    })
    Object.assign(f.ports.versioning, { editCommit: edit, decideCommit: vi.fn() })
    let latestState: import("./commitPane").CommitPaneDraftState | null = null
    const view = render(<CommitPane sessionId="session" item={f.item} ports={f.ports} reviewOnly
      fixedSelection={["Q:\\app\\a.txt", "Q:/app/shared/external.txt"]}
      onDraftState={(state) => { latestState = state }}
      onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    expect(screen.getByLabelText("Include a.txt")).toBeChecked()
    expect(screen.getByLabelText("Include a.txt")).toBeDisabled()
    expect(screen.getByLabelText("Include shared/external.txt")).toBeChecked()
    expect(screen.getByLabelText("Include shared/external.txt")).toBeDisabled()
    expect(screen.getByLabelText("Include setup.txt")).not.toBeChecked()
    expect(screen.getByLabelText("Include setup.txt")).toBeDisabled()
    expect(screen.queryByLabelText("Include all")).toBeNull()
    expect(screen.queryByRole("button", { name: "Select all" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Select none" })).toBeNull()
    expect(screen.queryByLabelText(/^Include all in /)).toBeNull()
    expect(screen.queryByRole("button", { name: "Commit separately" })).toBeNull()
    // onDraftState runs in a passive effect; a slow runner can show the rows while latestState still
    // holds a review() from before the snapshot loaded, which answers null.
    await waitFor(() => expect(latestState?.ready).toBe(true))
    const proof = await latestState!.review!()
    expect(proof).toMatchObject({ fileIds: ["a.txt", "shared/external.txt"] })

    // Non-grouped view keeps the empty Include columnheader cell for 3-column grid alignment (V14).
    view.unmount()
    const flat = CommitPaneTest.fixture()
    flat.snapshot.entries = [CommitPaneTest.entry("a.txt")]
    flat.snapshot.externalRoots = []
    render(<CommitPane sessionId="session" item={flat.item} ports={flat.ports} reviewOnly
      fixedSelection={["Q:/app/a.txt"]} onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    expect(screen.getByRole("columnheader", { name: "Include" })).toBeInTheDocument()
    expect(screen.queryByLabelText("Include all")).toBeNull()
    expect(screen.getByLabelText("Include a.txt")).toBeChecked()
    expect(screen.getByLabelText("Include a.txt")).toBeDisabled()
    expect(screen.getByText("Whole tested set (locked)")).toBeInTheDocument()
  })

  it("renders draft identity line, worker provenance timestamp, and stale mismatch notice with Reload review (D15, U14)", async () =>
  {
    const f = CommitPaneTest.fixture()
    const messageAt = new Date(2026, 11, 16, 10, 42, 0).getTime()
    f.setDraft({
      ...f.getDraft(),
      messageSource: "agent-proposal",
      messageAt,
      identity: {
        worktree: "312",
        attempt: "2",
        base: 2704,
        fingerprint: "fp-1",
        repositories: [{ mount: ".", repository: "https://svn.example/app" }],
      },
      stale: true,
    })
    const onReloadReview = vi.fn()
    const latest: { current: import("./commitPane").CommitPaneDraftState | null } = { current: null }
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} reviewOnly
      onDraftState={(state) => { latest.current = state }} onReloadReview={onReloadReview}
      onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)

    await screen.findByLabelText("Include a.txt")
    expect(screen.getByText("Worktree 312, attempt 2, base r2704, 3 files")).toBeInTheDocument()
    expect(screen.getByText("Proposed by the worker at 10:42")).toBeInTheDocument()
    const alert = screen.getByRole("alert")
    expect(alert.textContent).toContain("base r2704")
    await waitFor(() => expect(latest.current?.stale).toBe(true))
    expect(latest.current?.canCommit).toBe(false)

    fireEvent.click(screen.getByRole("button", { name: "Reload review" }))
    expect(onReloadReview).toHaveBeenCalledTimes(1)
  })

  it("labels files changed by Fix with helper and merger and omits untouched rows (WS-CHK-06, V12)", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({
      ...f.getDraft(),
      changedBy: { "a.txt": "helper", "b.txt": "merger" },
    })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} reviewOnly
      onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const helperTag = screen.getByText("(changed by Fix with helper)")
    expect(helperTag.getAttribute("data-wt-changed-by")).toBe("helper")
    const mergerTag = screen.getByText("(changed by merger)")
    expect(mergerTag.getAttribute("data-wt-changed-by")).toBe("merger")
    expect(document.querySelectorAll("[data-wt-changed-by]")).toHaveLength(2)
  })

  it("shows No proposal yet reason when message is empty and keeps CommitMessageBox editable (WS-REV-03, M3-8)", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({
      ...f.getDraft(),
      message: "",
      proposalReason: "the worker stopped before proposing a commit message",
    })
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} reviewOnly
      onClose={vi.fn()} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    await screen.findByLabelText("Include a.txt")
    const notice = screen.getByText("No proposal yet: the worker stopped before proposing a commit message")
    expect(notice.getAttribute("data-wt-proposal-reason")).not.toBeNull()
    const box = screen.getByRole("textbox", { name: "Commit message" })
    expect(box).not.toBeDisabled()
    fireEvent.change(box, { target: { value: "[app] Person typed message" } })
    await waitFor(() => expect(screen.queryByText(/No proposal yet:/)).toBeNull())
  })

  it("renders a read-only landed review with published revisions and approved message and no edit or publish controls (WS-RES-03, U47)", async () =>
  {
    const f = CommitPaneTest.fixture()
    f.setDraft({
      ...f.getDraft(),
      message: "[App] Approved landed message",
      phase: { kind: "done", revision: "r42", output: "Committed revision 42.", finishedAt: 1_700_000_000_000 },
      selection: { snapshotId: "s1", paths: ["Q:/app/a.txt"] },
      published: [{ scopeRoot: "Q:/app", revision: "r42", paths: ["/a.txt"] }],
    })
    const onClose = vi.fn()
    render(<CommitPane sessionId="session" item={f.item} ports={f.ports} readOnly reviewOnly
      onClose={onClose} onOpenChanged={() => null} onOpenSeparately={vi.fn()} />)
    const messageEl = await screen.findByText("[App] Approved landed message")
    expect(messageEl.getAttribute("data-wt-readonly-message")).not.toBeNull()
    expect(screen.getByText(/Q:\/app: r42/)).toBeInTheDocument()
    expect(screen.getByText("Q:/app/a.txt")).toBeInTheDocument()
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.queryByRole("button", { name: /Commit files/i })).toBeNull()
    expect(screen.queryByRole("button", { name: /Publish/i })).toBeNull()
    expect(screen.queryByRole("button", { name: /Cancel review/i })).toBeNull()
    expect(screen.queryByRole("button", { name: /Reload/i })).toBeNull()
    expect(screen.queryByRole("button", { name: /Revert selected/i })).toBeNull()
    expect(screen.queryByRole("button", { name: /Open in Tortoise/i })).toBeNull()
    expect(f.ports.versioning.commitFiles).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Close view" }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
