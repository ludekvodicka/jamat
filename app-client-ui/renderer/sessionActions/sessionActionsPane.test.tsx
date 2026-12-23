import { WorktreeWords } from "../../../lib-orchestrator/worktrees/worktreeViews"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { SessionInfo, SessionsSnapshot, SessionWorkflowAction, SessionWorkflowBody, SessionWorkflowInfo } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { AppControl } from "../ipc/appControl"
import type { WorkflowPorts } from "../workflow/workflowPane"
import { SessionActionsPane } from "./sessionActionsPane"
import { StepBody } from "./stepBody"
import { WorkflowPortsOf } from "../workflow/workflowPorts"
import type { CommitPanePorts } from "../versioning/commitPanePorts"
import type { VersioningCommitDraftDto } from "../../shared/versioningCommit"
import type { FileChangesWorkingTreeSnapshot } from "../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"

function reviewFixture(override: Partial<VersioningCommitDraftDto> = {}, files: Partial<FileChangesWorkingTreeSnapshot> = {})
{
  let draft: VersioningCommitDraftDto = { draftId: "draft", sessionId: "s1", vcs: "svn", source: "svn", scopeRoot: "Q:/work",
    scopeTooltip: "Q:/work", message: "Fix selection", proposedByAgent: true, editedByPerson: false, phase: { kind: "editing" }, revision: 1, ...override }
  const snapshot: FileChangesWorkingTreeSnapshot = { snapshotId: "snapshot", sessionId: "s1", createdAt: 1,
    source: { requested: "svn", selected: "svn", available: ["svn"], fallbackReason: null },
    defaultBaseline: { kind: "svn-base", revision: null, label: "BASE", baselineId: "base", createdAt: null },
    entries: ["a.txt", "b.txt"].map((name) => ({ fileId: name, path: `Q:/work/${name}`, displayPath: name, nodeKind: "file", status: "modified",
      location: "workspace", previousPath: null, previousDisplayPath: null, modifiedAt: 1, sources: ["vcs"], gitState: null })), externalRoots: [], warnings: [], ...files }
  const listeners = new Set<() => void>()
  const bridge: CommitPanePorts = {
    versioning: {
      openDraft: vi.fn<CommitPanePorts["versioning"]["openDraft"]>(() => Promise.resolve({ ok: true, value: { ok: true, value: { draftId: "draft", scopeRoot: "Q:/work", title: "Commit SVN" }, messageApplied: false } })),
      readCommit: vi.fn<CommitPanePorts["versioning"]["readCommit"]>(() => Promise.resolve({ ok: true, value: structuredClone(draft) })),
      commitFiles: vi.fn<CommitPanePorts["versioning"]["commitFiles"]>(() => Promise.resolve({ ok: true, value: { ok: true, value: snapshot } })),
      setCommitMessage: vi.fn<CommitPanePorts["versioning"]["setCommitMessage"]>((_id, message) =>
      {
        draft = { ...draft, message, editedByPerson: true, revision: draft.revision + 1 }
        for (const listener of listeners) listener()
        return Promise.resolve({ ok: true, value: true })
      }),
      runCommit: vi.fn(), closeCommit: vi.fn<CommitPanePorts["versioning"]["closeCommit"]>(() => Promise.resolve({ ok: true, value: undefined })),
      openTortoise: vi.fn(), revertCommitFile: vi.fn(), externalDiff: vi.fn(), saveSettings: vi.fn(),
      getSettings: vi.fn<CommitPanePorts["versioning"]["getSettings"]>(() => Promise.resolve({ ok: true, value: { mode: "checkpoints", diffTool: { kind: "internal" } } })),
    },
    openFile: vi.fn(), releaseFile: vi.fn(), reportError: vi.fn(),
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  ports.reviews = bridge
  const workflow = section("Finish", true)
  workflow.rounds[0].steps = [{ key: "1:changes", title: "Changes", detail: "", state: "waits", startedAt: null, endedAt: null,
    target: { kind: "none" }, body: { kind: "commit", vcs: "svn", scopeRoot: "Q:/work" } }]
  workflow.actions = [{ id: "finish-again", label: "Commit & merge", primary: true, place: "step", requiresCommit: true },
    { id: "discard", label: "Discard", primary: false, place: "step", confirm: "Discard the changes?" },
    { id: "keep", label: "Keep", primary: false, place: "step" }]
  return { workflow, bridge, changeDraft: (change: Partial<VersioningCommitDraftDto>) =>
  {
    draft = { ...draft, ...change, revision: draft.revision + 1 }
    for (const listener of listeners) listener()
    return structuredClone(draft)
  } }
}

function repositoryFixture()
{
  const repositories = ["front", "apps"].map((repositoryName) => ({ root: `Q:/work/${repositoryName}`, repositoryName,
    repository: `https://svn/${repositoryName}`, expectedPrefix: `[${repositoryName}]`, paths: ["a.txt"],
    message: `[${repositoryName}] Fix`, source: "person-local" as const, acknowledged: [] }))
  const fixture = reviewFixture({ epoch: "source", repositories })
  const body = fixture.workflow.rounds[0].steps[0].body!
  if (body.kind !== "commit") throw new Error("Expected review")
  body.repositories = repositories
  const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>()
  fixture.bridge.versioning = { ...fixture.bridge.versioning, editCommit: edit }
  return { ...fixture, repositories, edit }
}

const ports: WorkflowPorts = { clearHistory: vi.fn((): Promise<string | null> => Promise.resolve(null)), reviews: {} as CommitPanePorts, tasks: {
  scriptOutput: (request) => AppControl.call("sessions.scriptOutput", request),
  transcript: (request) => AppControl.call("sessionTasks.transcript", request),
  shellOutput: (request) => AppControl.call("sessionTasks.shellOutput", request),
}, openStep: vi.fn(), press: vi.fn(() => Promise.resolve({ kind: "done" as const })),
  conflicts: { openFile: vi.fn(), openBrief: vi.fn() } }
const store = { current: () => ({ snapshot: { sessions: [] } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
const section = (id: string, open: boolean): SessionWorkflowInfo => ({ kind: "before", workflowId: id, title: id, open, badge: "", summary: "",
  actions: [], rounds: [{ title: id, steps: [{ key: "run", title: "Checkout", detail: "", state: open ? "running" : "done",
    startedAt: null, endedAt: null, target: { kind: "run", runId: "r1" }, body: { kind: "log", runId: "r1" } }] }] })
const session = (sections: SessionWorkflowInfo[]) =>
{
  const info = { sessionId: "s1", actions: { sections } } as SessionInfo
  WorktreeWords.decorate(info)
  return info
}

describe("Session actions", () =>
{
  it("binds the first automatic review after syncing and refuses a later version while it stays open", async () =>
  {
    const { workflow } = reviewFixture()
    workflow.badge = "Ready for validation"
    const syncing = { ...session([section("Finish", true)]), worktreeView: { version: 3 } } as SessionInfo
    const view = render(<SessionActionsPane session={syncing} sessions={store} visible ports={ports} />)
    expect(screen.queryByRole("region", { name: "Review and publish" })).toBeNull()
    const reviewing = { ...session([workflow]), worktreeView: { version: 4 } } as SessionInfo
    view.rerender(<SessionActionsPane session={reviewing} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    expect(screen.queryByText(/This review is outdated/)).toBeNull()
    expect(within(screen.getByRole("region", { name: "Review and publish" })).getByText("Ready for validation")).toBeVisible()
    view.rerender(<SessionActionsPane session={{ ...reviewing, worktreeView: { ...reviewing.worktreeView!, version: 5 } }} sessions={store} visible ports={ports} />)
    expect(screen.getByText(/This review is outdated/)).toBeTruthy()
    expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
    expect(ports.press).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Reload current review" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    expect(screen.queryByText(/This review is outdated/)).toBeNull()
  })

  it("refuses a still-open review after another window transitions its version", async () =>
  {
    const { workflow } = reviewFixture()
    const initial = { ...session([workflow]), worktreeView: { version: 3 } } as SessionInfo
    const view = render(<SessionActionsPane session={initial} sessions={store} visible ports={ports} />)
    await screen.findByRole("button", { name: "Commit & merge" })
    view.rerender(<SessionActionsPane session={{ ...initial, worktreeView: { ...initial.worktreeView!, version: 4 } }} sessions={store} visible ports={ports} />)
    expect(screen.getByText(/This review is outdated/)).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
    expect(ports.press).not.toHaveBeenCalled()
  })

  it("reports the active review submit button via onPrimaryAction and clears it when dismissed", async () =>
  {
    const { workflow } = reviewFixture()
    const reported: Array<{ key: string; label: string; disabled: boolean; run: () => void } | null> = []
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports}
      onPrimaryAction={(action) => { reported.push(action) }} />)
    await waitFor(() => expect(reported.at(-1)).toMatchObject({
      key: `workflow-review:${workflow.workflowId}:finish-again`,
      label: "Commit & merge",
      disabled: false,
    }))

    reported.at(-1)!.run()
    await waitFor(() => expect(ports.press).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(reported.at(-1)).toBeNull())
  })

  it("retires an acknowledged repository edit so a later remote source message appears", async () =>
  {
    const f = repositoryFixture()
    f.edit.mockImplementation((request) => Promise.resolve({ ok: true, value: { ok: true, value:
      f.changeDraft({ repositories: f.repositories.map((row) => row.root === request.repositoryMessage?.root ? { ...row, message: request.repositoryMessage.message } : row) }) } }))
    render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    // Each repository commits with its own message, so the one shared message box is not offered.
    expect(screen.queryByLabelText("Commit message")).toBeNull()
    fireEvent.change(screen.getByLabelText("Commit message front (front)"), { target: { value: "[front] Local A" } })
    await waitFor(() => expect(f.bridge.versioning.editCommit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    await act(() => { f.changeDraft({ repositories: f.repositories.map((row) => ({ ...row, message: `[${row.repositoryName}] Remote B`, source: "person-remote" })) }); return Promise.resolve() })
    await waitFor(() => expect(screen.getByLabelText("Commit message front (front)")).toHaveValue("[front] Remote B"))
    expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
  })

  it("keeps a newer pending repository keystroke when the source acknowledges the previous edit", async () =>
  {
    const f = repositoryFixture()
    const replies: (() => void)[] = []
    f.edit.mockImplementation((request) => new Promise((resolve) => replies.push(() => resolve({ ok: true, value: { ok: true, value:
      f.changeDraft({ repositories: f.repositories.map((row) => row.root === request.repositoryMessage?.root ? { ...row, message: request.repositoryMessage.message } : row) }) } }))))
    render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    const editor = screen.getByLabelText("Commit message front (front)")
    fireEvent.change(editor, { target: { value: "[front] A" } })
    await waitFor(() => expect(replies).toHaveLength(1))
    fireEvent.change(editor, { target: { value: "[front] AB" } })
    await act(() => { replies[0](); return Promise.resolve() })
    await waitFor(() => expect(replies).toHaveLength(2))
    expect(editor).toHaveValue("[front] AB")
    expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
    await act(() => { replies[1](); return Promise.resolve() })
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
  })

  it("shows a rejected repository save and preserves its unsent text", async () =>
  {
    const f = repositoryFixture()
    f.edit.mockImplementation(() => { return Promise.reject(new Error("Repository save disconnected")) })
    render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    fireEvent.change(screen.getByLabelText("Commit message front (front)"), { target: { value: "[front] Unsent" } })
    await waitFor(() => expect(screen.getAllByText(/Repository save disconnected/).length).toBeGreaterThan(0))
    expect(screen.getByLabelText("Commit message front (front)")).toHaveValue("[front] Unsent")
    expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
  })

  it("does not carry an unsent human message to a different repository at the same mount", async () =>
  {
    const f = repositoryFixture()
    f.edit.mockImplementation(() => { return Promise.reject(new Error("Save disconnected")) })
    render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    fireEvent.change(screen.getByLabelText("Commit message front (front)"), { target: { value: "[front] Private unsent draft" } })
    await waitFor(() => expect(screen.getAllByText(/Save disconnected/).length).toBeGreaterThan(0))
    await act(() =>
    {
 f.changeDraft({ repositories: f.repositories.map((row) => row.repositoryName === "front"
      ? { ...row, repository: "https://svn/replacement", repositoryName: "replacement", expectedPrefix: "[replacement]", message: "" } : row) }); return Promise.resolve()
})
    await waitFor(() => expect(screen.getByLabelText("Commit message replacement (front)")).toHaveValue("[replacement] "))
    expect(screen.queryByDisplayValue("[front] Private unsent draft")).toBeNull()
  })

  afterEach(async () => { cleanup(); localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); await act(async () => { await Promise.resolve() }) })

  it("lists each repository's commit actions under its message in a multi-repository Finish review", async () =>
  {
    const f = repositoryFixture()
    const check = vi.fn(() => Promise.resolve({ ok: true as const, value: { checked: false } }))
    f.bridge.commitActions = {
      read: vi.fn((_session: string, root: string | null) => Promise.resolve({ ok: true as const, value: { runs: [],
        proposal: root === "Q:/work/apps" ? [{ id: "close-1", kind: "ticket.close", title: "Close applications/Jamat#42 in the tracker", checked: true }] : [] } })),
      check, checkChoice: vi.fn(), retry: vi.fn(),
    }
    render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
    const row = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Close applications/Jamat#42 in the tracker" })
    expect(row.checked).toBe(true)
    fireEvent.click(row)
    await waitFor(() => expect(check).toHaveBeenCalledWith("s1", "Q:/work/apps", "close-1", false))
  })

  it("shows the runs of the session's commit actions in its history, with Retry for a failed one", async () =>
  {
    const f = reviewFixture()
    const retry = vi.fn(() => Promise.resolve({ ok: true as const, value: { started: true } }))
    f.bridge.commitActions = {
      read: vi.fn((_session: string, root: string | null) => Promise.resolve({ ok: true as const, value: { proposal: [], runs: root !== null ? [] : [
        { runId: "run-1", root: "Q:/work", revisions: ["1235"], at: 1, actions: [
          { id: "close-1", kind: "ticket.close", title: "Close #42", state: "failed" as const, detail: "writing is off for the tracker" },
          { id: "close-2", kind: "ticket.close", title: "Close #48", state: "done" as const }] }] } })),
      check: vi.fn(), checkChoice: vi.fn(), retry,
    }
    render(<SessionActionsPane session={session([{ ...section("Finish", false) }])} sessions={store} visible ports={ports} />)
    const list = await screen.findByRole("region", { name: "Commit actions" })
    expect(within(list).getByText("failed")).toBeTruthy()
    expect(within(list).getByText("writing is off for the tracker")).toBeTruthy()
    expect(within(list).getByText("done")).toBeTruthy()
    fireEvent.click(within(list).getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(retry).toHaveBeenCalledWith("run-1", "close-1"))
  })

  it("lists the pre- and post-actions of a ticket session with their results, and reads none for a plain session", async () =>
  {
    const read = vi.fn((_sessionId: string) => Promise.resolve({ ok: true as const, value: { rows: [
      { at: 1_700_000_000_000, title: "Ticket resolved", state: "done" as const, detail: "o/jamat#42 Checkout fails" },
      { at: 1_700_000_001_000, title: "Assigned", state: "done" as const, detail: "o/jamat#42 to Me" },
      { at: 1_700_000_002_000, title: "Prompt sent", state: "done" as const, detail: "implement stage prompt" },
      { at: 1_700_000_003_000, title: "Released", state: "failed" as const, detail: "could not unassign o/jamat#42: PATCH answered 503" }] } }))
    const ticket = { ...session([]), ticket: { tickets: [{ tracker: "svntea-1", project: "o/jamat", ticket: "42" }], stage: "implement" as const,
      group: "tickets:0123456789abcdef", plan: null } }
    const view = render(<SessionActionsPane session={ticket} sessions={store} visible ports={{ ...ports, ticketLog: { read } }} />)
    const list = await screen.findByRole("region", { name: "Ticket actions" })
    expect(read).toHaveBeenCalledWith("s1")
    expect(within(list).getAllByRole("listitem").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Ticket resolvedo/jamat#42 Checkout fails"), expect.stringContaining("Assignedo/jamat#42 to Me"),
      expect.stringContaining("Prompt sentimplement stage prompt"), expect.stringContaining("Releasedfailed: could not unassign o/jamat#42: PATCH answered 503")])
    view.unmount()
    read.mockClear()
    render(<SessionActionsPane session={session([])} sessions={store} visible ports={{ ...ports, ticketLog: { read } }} />)
    expect(screen.queryByRole("region", { name: "Ticket actions" })).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it("shows an empty log for a plain session and restores ended sections with their time after reopening", () =>
  {
    const view = render(<SessionActionsPane session={session([])} sessions={store} visible ports={ports} />)
    expect(screen.getByText("No session actions recorded.")).toBeTruthy()
    view.unmount()
    const history = session([{ ...section("Finished action", false), startedAt: 1_700_000_000_000 }])
    const first = render(<SessionActionsPane session={history} sessions={store} visible ports={ports} />)
    fireEvent.click(screen.getByRole("button", { name: /Finished action/ }))
    expect(screen.getByText("Checkout")).toBeTruthy()
    first.unmount()
    render(<SessionActionsPane session={history} sessions={store} visible ports={ports} />)
    expect(screen.getByRole("button", { name: /Finished action/ }).getAttribute("aria-expanded")).toBe("false")
    expect(document.querySelector("time")?.getAttribute("datetime")).toBe("2023-11-14T22:13:20.000Z")
  })

  it("offers Stop on a running requested run and presses the stop of that run", async () =>
  {
    const stop = { id: "stop-run" as const, label: "Stop", primary: false, runId: "v1" }
    render(<SessionActionsPane session={session([{ ...section("Worktree validation", true), kind: "script", actions: [stop] }])} sessions={store} visible ports={ports} />)
    fireEvent.click(screen.getByRole("button", { name: "Stop" }))
    await waitFor(() => expect(ports.press).toHaveBeenCalledExactlyOnceWith(
      { ...stop, command: { operation: "sessions.finalize", sessionId: "v1", body: { expect: "stop" } } }, {}, undefined))
  })

  // UA1-J10-8: the failed run of an old Host instance had no Remove here, only in the CLI.
  it("offers Remove on an ended requested run and presses the removal of that run", async () =>
  {
    const remove = { id: "remove-run" as const, label: "Remove", primary: false, runId: "r1" }
    render(<SessionActionsPane session={session([{ ...section("j10-requested-fail", false), kind: "script", actions: [remove] }])} sessions={store} visible ports={ports} />)
    fireEvent.click(screen.getByRole("button", { name: "Remove" }))
    await waitFor(() => expect(ports.press).toHaveBeenCalledExactlyOnceWith(
      { ...remove, command: { operation: "sessions.remove", sessionId: "r1", body: {} } }, {}, undefined))
  })

  it("draws sections in order and starts completed sections collapsed", () =>
  {
    render(<SessionActionsPane session={session([section("Setup", false), section("Finish", true)])} sessions={store} visible ports={ports} />)
    expect(Array.from(document.querySelectorAll(".session-actions__heading")).map((element) => [element.textContent, element.getAttribute("aria-expanded")]))
      .toEqual([["Setup", "false"], ["Finish", "true"]])
    expect(screen.getAllByText("Checkout")).toHaveLength(1)
    fireEvent.click(screen.getByRole("button", { name: "Setup" }))
    expect(screen.getAllByText("Checkout")).toHaveLength(2)
  })

  // Mirabia 167: a Finish drawn closed ran its preparation again under a bare collapsed heading.
  it("opens a closed section when it runs again and names its state in the heading", () =>
  {
    const view = render(<SessionActionsPane session={session([{ ...section("Finish", false), badge: "not started" }])} sessions={store} visible ports={ports} />)
    const heading = screen.getByRole("button", { name: /^Finish/ })
    expect(heading).toHaveAttribute("aria-expanded", "false")
    expect(heading.textContent).toBe("Finish")
    view.rerender(<SessionActionsPane session={session([{ ...section("Finish", true), badge: "preparing" }])} sessions={store} visible ports={ports} />)
    expect(heading).toHaveAttribute("aria-expanded", "true")
    expect(heading.textContent).toBe("Finishpreparing")
    fireEvent.click(heading)
    view.rerender(<SessionActionsPane session={session([{ ...section("Finish", true), badge: "Ready for validation" }])} sessions={store} visible ports={ports} />)
    expect(heading).toHaveAttribute("aria-expanded", "false")
    expect(heading.textContent).toBe("FinishReady for validation")
  })

  // UA1-J07-7: the outcome of a kept worktree carries its decision; a collapsed heading hid it.
  it("starts a closed section with presses expanded and confirms Discard of a kept worktree before pressing it", async () =>
  {
    const confirm = "Already published: j07ea r4. 1 changed path is not published and will be discarded with this worktree. Discard it?"
    const kept = { ...section("Finish of 002", false), kind: "finish" as const, actions: [
      { id: "prepare-worktree" as const, label: "Update and prepare again", primary: true }, { id: "discard" as const, label: "Discard", primary: false, confirm }] }
    render(<SessionActionsPane session={session([section("Setup", false), kept])} sessions={store} visible ports={ports} />)
    expect(Array.from(document.querySelectorAll(".session-actions__heading")).map((element) => element.getAttribute("aria-expanded")))
      .toEqual(["false", "true"])
    expect(screen.getByRole("button", { name: "Update and prepare again" })).toBeEnabled()
    vi.mocked(ports.press).mockClear()
    fireEvent.click(screen.getByRole("button", { name: "Discard" }))
    expect(ports.press).not.toHaveBeenCalled()
    expect(screen.getByRole("alert").textContent).toContain(confirm)
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Confirm Discard" }))))
    expect(ports.press).toHaveBeenCalledWith({ ...kept.actions[1], command: { operation: "sessions.finishWorktree", body: { choice: "discard" } } }, {}, undefined)
  })

  it("draws the session step and its progress under the running client stage", () =>
  {
    const removing: SessionWorkflowInfo = { kind: "finish", workflowId: "f", title: "Finish", open: true, badge: "", summary: "", actions: [],
      rounds: [{ title: "Finish", steps: [{ key: "remove", title: "Remove the worktree", detail: "", state: "running",
        startedAt: null, endedAt: null, target: { kind: "none" } }] }] }
    const info = { ...session([removing]),
      step: { text: "Removing the worktree", detail: "12,000 of 48,000 files", progress: { done: 12000, total: 48000 }, startedAt: null } } as SessionInfo
    render(<SessionActionsPane session={info} sessions={store} visible ports={ports} />)
    expect(screen.getByText("Removing the worktree · 12,000 of 48,000 files")).toBeTruthy()
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("25")
  })

  it("reads a run only while its body is expanded and stops polling at its saved log", async () =>
  {
    vi.useFakeTimers()
    const call = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {
      source: "live", state: "running", terminal: null, lines: ["Checking out"], truncated: false,
    } } } as never)
    render(<SessionActionsPane session={session([section("Setup", true)])} sessions={store} visible ports={ports} />)
    expect(call).not.toHaveBeenCalled()
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Show details: Checkout" }))))
    expect(screen.getByText("Checking out")).toBeTruthy()
    expect(call).toHaveBeenCalledWith("sessions.scriptOutput", { sessionId: "s1", runId: "r1" })
    await act(() => Promise.resolve(vi.advanceTimersByTimeAsync(2000)))
    expect(call).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole("button", { name: "Hide details: Checkout" }))
    await act(() => Promise.resolve(vi.advanceTimersByTimeAsync(4000)))
    expect(call).toHaveBeenCalledTimes(2)
    call.mockResolvedValue({ ok: true, value: { ok: true, value: { source: "log", state: "succeeded", terminal: null,
      lines: ["Finished"], truncated: false } } } as never)
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Show details: Checkout" }))))
    expect(screen.getByText("Finished")).toBeTruthy()
    await act(() => Promise.resolve(vi.advanceTimersByTimeAsync(4000)))
    expect(call).toHaveBeenCalledTimes(3)
    expect(ports.openStep).not.toHaveBeenCalled()
  })

  it("shows supplied message findings and source as hints that do not hold Commit", async () =>
  {
    const { workflow } = reviewFixture({ message: "Shrnutí: U 043 zatím necommituj", messageSource: "agent-proposal",
      messageFindings: [{ id: "no-prefix", text: "No [Project] prefix" }, { id: "chat-opening", text: "Chat opening" }] })
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    expect(await screen.findByText("No [Project] prefix")).toBeTruthy()
    expect(screen.getByText("Chat opening")).toBeTruthy()
    expect(screen.getByText("Proposed by the worker")).toBeTruthy()
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    expect(screen.queryByRole("checkbox", { name: "I checked this message" })).toBeNull()
  })

  it("keeps Commit disabled for an empty message even when there are no selections to change", async () =>
  {
    const { workflow } = reviewFixture({ message: "", messageFindings: [{ id: "empty", text: "Enter a commit message" }] })
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    expect(await screen.findByText("Enter a commit message")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
    expect(screen.queryByRole("checkbox", { name: "I checked this message" })).toBeNull()
  })

  it("names no missing file while the review is still loading its selection (UA1-J13-7)", async () =>
  {
    const { workflow } = reviewFixture()
    workflow.validation = { cwd: "Q:/work", checks: "passed", canRun: false, requiredSelection: ["Q:/work/a.txt", "Q:/work/b.txt"] }
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    expect(screen.queryByText("Include the whole verified change set. Missing:")).toBeNull()
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    expect(screen.queryByText("Include the whole verified change set. Missing:")).toBeNull()
  })

  it("locks required SVN selection, still blocks when a required path is absent from the list, and leaves empty or absent requiredSelection editable (D12)", async () =>
  {
    const { workflow } = reviewFixture()
    workflow.validation = { cwd: "Q:/work", checks: "passed", canRun: false, requiredSelection: ["Q:/work/a.txt", "Q:/work/b.txt", "Q:/work/missing.txt"] }
    const view = render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByText("Include the whole verified change set. Missing:")).toBeTruthy())
    expect(screen.getByLabelText("Include a.txt")).toBeChecked()
    expect(screen.getByLabelText("Include a.txt")).toBeDisabled()
    expect(screen.getByLabelText("Include b.txt")).toBeChecked()
    expect(screen.getByLabelText("Include b.txt")).toBeDisabled()
    expect(screen.queryByRole("button", { name: "Select all" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Select none" })).toBeNull()
    const missing = screen.getByRole("list", { name: "Missing from the selection" })
    expect(within(missing).getByText("missing.txt").getAttribute("title")).toBe("Q:/work/missing.txt")
    // A long list scrolls inside its own bound instead of squeezing the message editor above it.
    expect(missing.closest(".session-actions__missing")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
    expect(ports.press).not.toHaveBeenCalled()

    // With all required paths present, Publish is enabled while checkboxes stay locked.
    const complete = { ...workflow, validation: { cwd: "Q:/work", checks: "passed" as const, canRun: false, requiredSelection: ["Q:/work/a.txt", "Q:/work/b.txt"] } }
    view.rerender(<SessionActionsPane session={session([complete])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    expect(screen.getByLabelText("Include b.txt")).toBeDisabled()

    // A review with empty requiredSelection (or none) still allows unchecking.
    const unlocked = { ...workflow, validation: { cwd: "Q:/work", checks: "passed" as const, canRun: false, requiredSelection: [] } }
    view.rerender(<SessionActionsPane session={session([unlocked])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByLabelText("Include b.txt")).toBeEnabled())
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    expect(screen.getByRole("button", { name: "Select none" })).toBeEnabled()
  })

  it("sends the reviewed selection to Finish, returns to its history, and requires a second press for Discard", async () =>
  {
    const { workflow, bridge } = reviewFixture()
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    expect(screen.getAllByRole("button", { name: "Commit & merge" })).toHaveLength(1)
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull()
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))))
    expect(ports.press).toHaveBeenCalledWith(workflow.actions[0], {}, { selection: ["Q:/work/a.txt"], message: "Fix selection", messageSource: "unknown", acknowledgedFindings: [] })
    expect(screen.queryByRole("region", { name: "Review and publish" })).toBeNull()
    expect(bridge.versioning.runCommit).not.toHaveBeenCalled()
    vi.mocked(ports.press).mockClear()
    fireEvent.click(screen.getByRole("button", { name: "Discard" }))
    expect(ports.press).not.toHaveBeenCalled()
    expect(screen.getByRole("alert").textContent).toContain("Discard the changes?")
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Confirm Discard" }))))
    expect(ports.press).toHaveBeenCalledWith(workflow.actions[1], {}, undefined)
  })

  it("sends the approval of Publish, keep worktree with its agreement, while the primary Publish stays the review submit", async () =>
  {
    const { workflow } = reviewFixture()
    const keep: SessionWorkflowAction = { id: "finish-again", label: "Publish, keep worktree", primary: false, place: "step", requiresCommit: true, keepWorktree: true,
      note: "Updates the main copy; the worktree and its agent stay for more work" }
    workflow.actions = [workflow.actions[0], keep, ...workflow.actions.slice(1)]
    const primary = vi.fn()
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} onPrimaryAction={primary} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    await waitFor(() => expect(primary).toHaveBeenLastCalledWith(expect.objectContaining({ label: "Commit & merge" })))
    fireEvent.click(screen.getByRole("button", { name: "More publish options" }))
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("menuitem", { name: /Publish, keep worktree/ }))))
    expect(ports.press).toHaveBeenCalledWith(expect.objectContaining(keep), { keepWorktree: true }, { selection: ["Q:/work/a.txt", "Q:/work/b.txt"], message: "Fix selection",
      messageSource: "unknown", acknowledgedFindings: [] })
  })

  it("sends ending continue when Publish, continue in main copy is clicked, and shows failed continuation retry", async () =>
  {
    const { workflow } = reviewFixture()
    const cont: SessionWorkflowAction = { id: "finish-again", label: "Publish, continue in main copy", primary: true, place: "step", requiresCommit: true, ending: "continue",
      note: "Updates the main copy, removes the worktree and resumes this session in the main copy" }
    workflow.actions = [cont, { ...workflow.actions[0], primary: false, ending: "remove" }, ...workflow.actions.slice(1)]
    const primary = vi.fn()
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} onPrimaryAction={primary} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Publish, continue in main copy" })).toBeEnabled())
    await waitFor(() => expect(primary).toHaveBeenLastCalledWith(expect.objectContaining({ label: "Publish, continue in main copy" })))
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Publish, continue in main copy" }))))
    expect(ports.press).toHaveBeenCalledWith(expect.objectContaining(cont), { ending: "continue" }, { selection: ["Q:/work/a.txt", "Q:/work/b.txt"], message: "Fix selection",
      messageSource: "unknown", acknowledgedFindings: [] })
  })

  it("opens an embedded live script through the injected source terminal navigation", async () =>
  {
    const local = vi.spyOn(AppControl, "call")
    const openTerminal = vi.fn(() => Promise.resolve(null))
    const source = { ...ports, tasks: { ...ports.tasks!, openTerminal, scriptOutput: vi.fn(() => Promise.resolve({ ok: true as const, value: {
      ok: true as const, value: { source: "live" as const, state: "running" as const, lines: ["Remote checkout"],
        terminal: { hostInstanceId: "source-host", runtimeSessionId: "source-runtime", generation: 1 } },
    } })) } }
    render(<SessionActionsPane session={session([section("Setup", true)])} sessions={store} visible ports={source} />)
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Show details: Checkout" }))))
    expect(screen.getByText("Remote checkout")).toBeTruthy()
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Open terminal" }))))
    expect(openTerminal).toHaveBeenCalledExactlyOnceWith("r1")
    expect(local).not.toHaveBeenCalled()
  })

  it("keeps local embedded script navigation in the local workflow composition", async () =>
  {
    vi.stubGlobal("appClient", { fileChanges: {}, fileViewer: {} })
    const call = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {} } } as never)
    const local = WorkflowPortsOf.of("s1", vi.fn(), () => null)
    expect(await local.tasks?.openTerminal?.("r1")).toBeNull()
    expect(call).toHaveBeenCalledExactlyOnceWith("tabs.open", { session: { kind: "sessionId", sessionId: "r1" } })
  })

  it("collapses every section and log, stops polling, and keeps logs closed when a section is reopened", async () =>
  {
    vi.useFakeTimers()
    const call = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: {
      source: "live", state: "running", terminal: null, lines: ["Updating"], truncated: false,
    } } } as never)
    const first = section("First", true)
    const second = section("Second", true)
    for (const workflow of [first, second]) workflow.rounds[0].steps[0].state = "waits"
    render(<SessionActionsPane session={session([first, second])} sessions={store} visible ports={ports} />)
    await act(() => { return Promise.resolve() })
    expect(screen.getAllByRole("button", { name: "Close log: Checkout" })).toHaveLength(2)
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }))
    expect(screen.queryByText("Updating")).toBeNull()
    expect(screen.getByRole("button", { name: "First" })).toHaveAttribute("aria-expanded", "false")
    expect(screen.getByRole("button", { name: "Second" })).toHaveAttribute("aria-expanded", "false")
    const reads = call.mock.calls.length
    await act(() => Promise.resolve(vi.advanceTimersByTimeAsync(4000)))
    expect(call).toHaveBeenCalledTimes(reads)
    fireEvent.click(screen.getByRole("button", { name: "First" }))
    expect(screen.getByRole("button", { name: "Show details: Checkout" })).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByText("Updating")).toBeNull()
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Show details: Checkout" }))))
    fireEvent.click(screen.getByRole("button", { name: "Close log: Checkout" }))
    expect(screen.getByRole("button", { name: "Show details: Checkout" })).toHaveFocus()
    expect(screen.queryByText("Updating")).toBeNull()
    const closedReads = call.mock.calls.length
    await act(() => Promise.resolve(vi.advanceTimersByTimeAsync(4000)))
    expect(call).toHaveBeenCalledTimes(closedReads)
  })

  it("clears through the session operation, keeps active sections, and reports a refusal without hiding history", async () =>
  {
    const local = vi.spyOn(AppControl, "sessions")
    const clear = vi.mocked(ports.clearHistory!).mockResolvedValue("The history could not be saved")
    const view = render(<SessionActionsPane session={session([section("Old setup", false), section("Running", true)])} sessions={store} visible ports={ports} />)
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Clear" }))))
    expect(clear).toHaveBeenCalledWith()
    expect(local).not.toHaveBeenCalled()
    expect(screen.getByRole("alert").textContent).toContain("The history could not be saved")
    expect(screen.getByRole("button", { name: "Old setup" })).toBeTruthy()
    clear.mockResolvedValue(null)
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Clear" }))))
    view.rerender(<SessionActionsPane session={session([section("Running", true)])} sessions={store} visible ports={ports} />)
    expect(screen.queryByRole("button", { name: "Old setup" })).toBeNull()
    expect(screen.getByRole("button", { name: "Running" })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled()
    expect(screen.queryByRole("alert")).toBeNull()
    expect(ports.press).not.toHaveBeenCalled()
    view.rerender(<SessionActionsPane session={session([{ ...section("Failed setup", false),
      actions: [{ id: "retry-setup", label: "Retry setup", primary: true }] }])} sessions={store} visible ports={ports} />)
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled()
  })

  it("keeps the real editor, message and selection across Back, Escape and reopening", async () =>
  {
    const { workflow, bridge } = reviewFixture()
    const view = render(<SessionActionsPane session={session([section("Setup", false), workflow])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    const editor = screen.getByRole("textbox", { name: "Commit message" })
    expect(screen.queryByRole("button", { name: "Setup" })).toBeNull()
    fireEvent.click(screen.getByLabelText("Include b.txt"))
    fireEvent.change(editor, { target: { value: "Only the reviewed file" } })
    fireEvent.click(screen.getByRole("button", { name: "Back to Session actions" }))
    expect(screen.getByRole("button", { name: "Setup" })).toBeTruthy()
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(ports.press).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Review and publish" }))
    expect(screen.getByRole("textbox")).toBe(editor)
    expect(editor).toHaveValue("Only the reviewed file")
    expect(screen.getByLabelText("Include b.txt")).not.toBeChecked()
    fireEvent.keyDown(editor, { key: "Enter" })
    expect(bridge.versioning.runCommit).not.toHaveBeenCalled()
    fireEvent.keyDown(editor, { key: "Escape" })
    expect(screen.queryByRole("textbox")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Review and publish" }))
    fireEvent.keyDown(screen.getByRole("region", { name: "Session actions" }), { key: "Escape" })
    expect(screen.queryByRole("textbox")).toBeNull()
    view.rerender(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(bridge.versioning.closeCommit).not.toHaveBeenCalled()
  })

  // UA1-J09-8: Try again, Verify again and a confirmed press took 6 to 7 s with nothing to see.
  it("says at once under the pressed button that its press runs, and drops the line when it is answered", async () =>
  {
    const waiting = { ...section("Finish of 001", true), kind: "finish" as const, actions: [
      { id: "finish-again" as const, label: "Verify again", primary: true, place: "step" as const },
      { id: "discard" as const, label: "Discard", primary: false, confirm: "Discard it?" }] }
    let settle!: (answer: Awaited<ReturnType<WorkflowPorts["press"]>>) => void
    const press = vi.fn<WorkflowPorts["press"]>(() => new Promise((resolve) => { settle = resolve }))
    render(<SessionActionsPane session={session([waiting])} sessions={store} visible ports={{ ...ports, press }} />)
    fireEvent.click(screen.getByRole("button", { name: "Verify again" }))
    const group = screen.getByRole("group", { name: "Checkout actions" })
    expect(within(group).getByRole("status")).toHaveTextContent("Verify again: sent, Jamat works on it")
    expect(screen.getByRole("button", { name: "Verify again" })).toBeDisabled()
    await act(() => Promise.resolve(settle({ kind: "done" })))
    expect(within(group).queryByRole("status")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Discard" }))
    fireEvent.click(screen.getByRole("button", { name: "Confirm Discard" }))
    expect(screen.getAllByRole("status").map((line) => line.textContent)).toContain("Discard: sent, Jamat works on it")
    await act(() => Promise.resolve(settle({ kind: "done" })))
  })

  // UA1-J12-6: two clicks inside one task both passed the enabled button; the later one read a version the first had cleared.
  it("ignores the second press of a fast double click and sends the version the first press saw", async () =>
  {
    const f = reviewFixture({ epoch: "source" })
    f.bridge.versioning = { ...f.bridge.versioning, decideCommit: vi.fn(),
      editCommit: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, value: f.changeDraft({}) } })) }
    const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" as const }))
    const revised = { current: () => ({ snapshot: { sessions: [], revision: 7 } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
    render(<SessionActionsPane session={{ ...session([f.workflow]), worktreeView: { version: 4 } } as SessionInfo} sessions={revised} visible ports={{ ...ports, press }} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    const button = screen.getByRole("button", { name: "Commit & merge" })
    await act(() => { button.click(); button.click(); return Promise.resolve() })
    await waitFor(() => expect(press).toHaveBeenCalled(), { timeout: 5_000 })
    await act(() => { return Promise.resolve() })
    expect(press).toHaveBeenCalledTimes(1)
    expect(press.mock.calls[0][2]).toMatchObject({ reviewVersion: 4 })
  })

  it("approves the review an enabled button was drawn with when the click comes before the effects of that render", async () =>
  {
    const f = reviewFixture({ epoch: "source" })
    f.bridge.versioning = { ...f.bridge.versioning, decideCommit: vi.fn(),
      editCommit: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, value: f.changeDraft({}) } })) }
    const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" as const }))
    const revised = { current: () => ({ snapshot: { sessions: [], revision: 7 } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
    // The observer runs in the microtask after the commit that enables the button, before React runs that commit's effects.
    const observer = new MutationObserver(() =>
    {
      const button = screen.queryByRole("button", { name: "Commit & merge" })
      if (button === null || button.hasAttribute("disabled")) return
      observer.disconnect()
      button.click()
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true })
    render(<SessionActionsPane session={{ ...session([f.workflow]), worktreeView: { version: 4 } } as SessionInfo} sessions={revised} visible ports={{ ...ports, press }} />)
    await waitFor(() => expect(press).toHaveBeenCalledWith(f.workflow.actions[0], {}, expect.objectContaining({ selection: ["Q:/work/a.txt", "Q:/work/b.txt"] })))
    expect(screen.queryByText(/shared review changed/i)).toBeNull()
  })

  // UA1-J12-3: the request never reached the source, yet the pane said the shared review changed.
  it("says a Publish whose review save the channel lost was not sent, and draws no changed review", async () =>
  {
    const f = reviewFixture({ epoch: "source" })
    f.bridge.versioning = { ...f.bridge.versioning, decideCommit: vi.fn(),
      editCommit: vi.fn(() => Promise.resolve({ ok: false as const, error: "Remote session view request timed out", channelLost: { computer: "Peer PC", accepted: false } })) }
    const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" as const }))
    const revised = { current: () => ({ snapshot: { sessions: [], revision: 7 } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
    render(<SessionActionsPane session={{ ...session([f.workflow]), worktreeView: { version: 4 } } as SessionInfo} sessions={revised} visible ports={{ ...ports, press }} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))))
    expect(await screen.findAllByText("Not sent: the connection to Peer PC is lost; nothing was approved.")).not.toHaveLength(0)
    expect(screen.queryByText(/shared review changed/i)).toBeNull()
    expect(press).not.toHaveBeenCalled()
  })

  // UA1-J12-4: nobody typed here, the compare showed the hidden top-level message, and Reload kept the refusals.
  it("refuses a stale press without claiming unsent text, compares the changed repository message, and clears the refusals on reload", async () =>
  {
    const f = repositoryFixture()
    f.bridge.versioning = { ...f.bridge.versioning, decideCommit: vi.fn() }
    f.edit.mockImplementation(() => Promise.resolve({ ok: true, value: { ok: false, code: "stale", detail: "This review changed in another viewer. Compare or reload its edits.",
      current: f.changeDraft({ message: "Hidden top-level draft", repositories: f.repositories.map((row) => row.repositoryName === "front" ? { ...row, message: "[front] Peer edit" } : row) }) } }))
    const revised = { current: () => ({ snapshot: { sessions: [], revision: 7 } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
    render(<SessionActionsPane session={{ ...session([f.workflow]), worktreeView: { version: 4 } } as SessionInfo} sessions={revised} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))))
    expect(await screen.findAllByText("The shared review changed. Read the source selection and message again.")).not.toHaveLength(0)
    expect(screen.getByText("Shared review changed.")).toBeInTheDocument()
    expect(screen.queryByText(/unsent text/)).toBeNull()
    expect(screen.queryByRole("button", { name: "Use my text" })).toBeNull()
    const compare = within(screen.getByText("Compare source message").closest("details")!)
    expect(compare.getByText("[front] Peer edit")).toBeInTheDocument()
    expect(compare.queryByText("[apps] Fix")).toBeNull()
    expect(compare.queryByText("Hidden top-level draft")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Reload shared edits" }))
    expect(screen.queryByText("The shared review changed. Read the source selection and message again.")).toBeNull()
    expect(screen.queryByText("This review changed in another viewer. Compare or reload its edits.")).toBeNull()
    expect(ports.press).not.toHaveBeenCalled()
  })

  it("keeps the review open while Finish is pending and shows a refusal inline without losing the message (D10)", async () =>
  {
    const { workflow } = reviewFixture()
    let settle!: (answer: Awaited<ReturnType<WorkflowPorts["press"]>>) => void
    const press = vi.fn<WorkflowPorts["press"]>(() => new Promise((resolve) => { settle = resolve }))
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={{ ...ports, press }} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
    await waitFor(() => expect(press).toHaveBeenCalledTimes(1))
    const review = screen.getByRole("region", { name: "Review and publish" })
    expect(within(review).getByText("Commit & merge: sent, Jamat works on it")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
    expect(screen.getByRole("textbox")).toHaveValue("Fix selection")
    await act(() => Promise.resolve(settle({ kind: "refused", sentence: "The selected content changed. Review again." })))
    expect(screen.getByRole("region", { name: "Review and publish" })).toBeVisible()
    expect(within(review).getByRole("alert")).toHaveTextContent("The selected content changed. Review again.")
    expect(screen.getByRole("textbox")).toHaveValue("Fix selection")
  })

  it("closes the review on done or agreement answers and shows the agreement note in the history footer (D10)", async () =>
  {
    const { workflow } = reviewFixture()
    const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "agreement" as const, setup: { commands: ["pnpm install"], hash: "h1" } }))
    const view = render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={{ ...ports, press }} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
    await waitFor(() => expect(screen.queryByRole("region", { name: "Review and publish" })).toBeNull())
    expect(screen.getByRole("group", { name: "Command agreement" })).toHaveTextContent("pnpm install")

    view.unmount()
    const second = reviewFixture()
    const donePress = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" as const }))
    render(<SessionActionsPane session={session([second.workflow])} sessions={store} visible ports={{ ...ports, press: donePress }} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
    await waitFor(() => expect(screen.queryByRole("region", { name: "Review and publish" })).toBeNull())
  })

  it("draws Review changes in one row with the presses of its step", async () =>
  {
    const { workflow } = reviewFixture()
    workflow.actions.push({ id: "refresh-preparation", label: "Recheck local changes", primary: false, place: "step" })
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    fireEvent.click(await screen.findByRole("button", { name: "Back to Session actions" }))
    const group = screen.getByRole("group", { name: "Changes actions" })
    expect(within(group).getAllByRole("button").map((button) => button.textContent)).toEqual(["Review and publish", "Discard", "Keep", "Recheck local changes"])
  })

  // Worker-agent 033: after Publish the step still asked for validation with its warning glyph until the record moved.
  it("closes the review when the snapshot leaves the review step before the press answers, and draws Escape-dismissed press as running (D10)", async () =>
  {
    const { workflow } = reviewFixture()
    workflow.actions.push({ id: "refresh-preparation", label: "Recheck local changes", primary: false, place: "step" })
    let settle!: (answer: Awaited<ReturnType<WorkflowPorts["press"]>>) => void
    const press = vi.fn<WorkflowPorts["press"]>(() => new Promise((resolve) => { settle = resolve }))
    const { container, rerender } = render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={{ ...ports, press }} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
    await waitFor(() => expect(press).toHaveBeenCalledTimes(1))
    expect(screen.getByRole("region", { name: "Review and publish" })).toBeVisible()
    // The press answers only after the whole drive: a snapshot leaving the review step closes it immediately.
    const removing = { ...workflow, rounds: [{ ...workflow.rounds[0], steps: [{ ...workflow.rounds[0].steps[0], state: "done" as const, body: undefined },
      { key: "1:remove", title: "Remove the worktree", detail: "Counting the files to delete", state: "running" as const, startedAt: null, endedAt: null, target: { kind: "none" as const } }] }] }
    rerender(<SessionActionsPane session={session([removing])} sessions={store} visible ports={{ ...ports, press }} />)
    expect(screen.queryByRole("region", { name: "Review and publish" })).toBeNull()
    const steps = container.querySelectorAll(".workflow__step")
    expect(steps[1]).toHaveTextContent("Counting the files to delete")
    expect(container.textContent).not.toContain("sent, Jamat works on it")
    await act(() => Promise.resolve(settle({ kind: "done" })))
    rerender(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={{ ...ports, press }} />)
    expect(container.querySelector(".workflow__step")!.getAttribute("data-state")).toBe("waits")
    expect(screen.getByRole("button", { name: "Recheck local changes" })).toBeEnabled()

    // Dismissing with Escape while a Publish press is still running draws the waiting step as running in history.
    fireEvent.click(screen.getByRole("button", { name: "Review and publish" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
    await waitFor(() => expect(press).toHaveBeenCalledTimes(2))
    fireEvent.keyDown(screen.getByRole("region", { name: "Session actions" }), { key: "Escape" })
    const step = container.querySelector(".workflow__step")!
    expect(step.getAttribute("data-state")).toBe("running")
    expect(step).toHaveTextContent("Commit & merge: sent, Jamat works on it")
    expect(screen.queryByRole("group", { name: "Changes actions" })).toBeNull()
    expect(screen.getByRole("button", { name: "Review and publish" })).toBeDisabled()
    await act(() => Promise.resolve(settle({ kind: "done" })))
  })

  it("opens a new review after changed content and removes its executable controls when the section closes", async () =>
  {
    const { workflow, bridge } = reviewFixture()
    const view = render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    const initialReads = vi.mocked(bridge.versioning.commitFiles).mock.calls.length
    fireEvent.click(screen.getByRole("button", { name: "Back to Session actions" }))
    const next = { ...workflow, rounds: [{ title: "Retry", steps: [{ ...workflow.rounds[0].steps[0], key: "2:changes",
      body: { kind: "commit" as const, vcs: "svn" as const, scopeRoot: "Q:/work", marked: ["a.txt"] } }] }] }
    view.rerender(<SessionActionsPane session={session([next])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
    expect(vi.mocked(bridge.versioning.commitFiles).mock.calls.length).toBeGreaterThan(initialReads)
    expect(screen.getByText("Changed during update. Review again: a.txt")).toBeTruthy()
    view.rerender(<SessionActionsPane session={session([{ ...next, open: false, actions: [] }])} sessions={store} visible ports={ports} />)
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.queryByRole("button", { name: "Review and publish" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Commit & merge" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Changes" })).toBeNull()
  })

  it("says the live sessions of the main copy are unknown while the Host cannot be reached, and lists none (UA1-J08-6)", () =>
  {
    render(<StepBody body={{ kind: "sessions", sessions: [], liveUnknown: true }} sessionId="s1" title="X" visible ports={ports} conflicts={ports.conflicts} />)
    expect(screen.getByText("The Host cannot be reached, so which sessions still run in the main copy is unknown. The update changes files under any that do.")).toBeTruthy()
    expect(screen.queryByText("No other live sessions work in the main copy.")).toBeNull()
    expect(screen.queryAllByRole("listitem")).toEqual([])
  })

  it("throws for an unknown body in the exhaustive renderer", () =>
  {
    expect(() => StepBody({ body: { kind: "unknown" } as unknown as SessionWorkflowBody, sessionId: "s1", title: "X", visible: true,
      ports, conflicts: ports.conflicts })).toThrow("Unknown step body")
  })

  it("renders possibly-another-session files in a main-copy Finish and lets Close without committing run directly", async () =>
  {
    const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" }))
    const workflow: SessionWorkflowInfo = {
      kind: "main-finish",
      workflowId: "main-finish:s1:10",
      title: "Finish of 195",
      badge: "possibly another session",
      summary: "No direct edits of this session remain; 1 file possibly another session's (SVN). Close without committing, or commit through the session's agent.",
      open: true,
      startedAt: 10,
      rounds: [{
        title: "Finish",
        steps: [{
          key: "changes",
          title: "Changes of this session",
          detail: "1 file possibly another session's (SVN)",
          state: "waits",
          startedAt: 10,
          endedAt: null,
          target: { kind: "none" },
          body: { kind: "files", paths: [], more: 0, uncertainPaths: [".aidocs/plans/other.md"], uncertainMore: 0 },
        }],
      }],
      actions: [
        { id: "close-session", label: "Close without committing", primary: true, place: "step",
          command: { operation: "sessions.finishMain", body: { mainChoice: "close" } } },
        { id: "commit-close", label: "Commit & close", primary: false, place: "step",
          command: { operation: "sessions.finishMain", body: { mainChoice: "commit-close" } } },
      ],
    }
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={{ ...ports, press }} />)
    expect(screen.queryByRole("list", { name: "Changed files" })).toBeNull()
    expect(screen.getByText("Possibly another session's (matched by command or time)")).toBeTruthy()
    expect(within(screen.getByRole("list", { name: "Possibly another session's files" })).getAllByRole("listitem").map((item) => item.textContent))
      .toEqual([".aidocs/plans/other.md"])
    const closeButton = screen.getByRole("button", { name: "Close without committing" })
    expect(closeButton.className).toContain("workflow__action--primary")
    expect(closeButton.className).not.toContain("session-actions__danger")
    await act(() => Promise.resolve(fireEvent.click(closeButton)))
    expect(press).toHaveBeenCalledWith(expect.objectContaining({ id: "close-session" }), {}, undefined)
  })

  it("keeps Later waiting, folds the presses into its line until Show brings them back, sends exactly the displayed live IDs, and redraws a changed list inline", async () =>
  {
    const call = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: false, code: "live-sessions",
      detail: "The sessions working in Q:/Work/App changed; confirm the current list (2 live)." } })
    const workflow = section("Finish", true)
    workflow.rounds[0].steps = [{ key: "main-update", title: "Update main copy", detail: "", state: "waits", startedAt: null, endedAt: null,
      target: { kind: "none" }, body: { kind: "sessions", sessions: [{ sessionId: "one", title: "021 - Coordinator", number: "021" },
        { sessionId: "two", title: "J08 main shell C", number: "J08" }] } }]
    workflow.actions = [{ id: "update-main", label: "Update", primary: true, place: "step", confirmLive: ["one", "two"] },
      { id: "later", label: "Later", primary: false, place: "step", deferred: "Main copy update left for later. It still waits on this step." }]
    const updatePorts = { ...ports, press: (action: Parameters<WorkflowPorts["press"]>[0]) => WorkflowPortsOf.press("s1", action, {}) }
    const view = render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={updatePorts} />)
    // UA1-J08-6: the title already starts with its number, so each session reads once.
    expect(within(screen.getByRole("list", { name: "Live sessions in the main copy" })).getAllByRole("listitem").map((item) => item.textContent))
      .toEqual(["021 - Coordinator", "J08 main shell C"])
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Later" }))))
    expect(call).not.toHaveBeenCalled()
    expect(within(screen.getByRole("group", { name: "Update main copy actions" })).getByRole("status").textContent).toBe("Main copy update left for later. It still waits on this step.")
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Later" })).toBeNull()
    expect(screen.getByRole("list", { name: "Live sessions in the main copy" })).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Show Update" }))
    expect(screen.getByRole("button", { name: "Later" })).toBeTruthy()
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Update" }))))
    expect(call).toHaveBeenLastCalledWith("sessions.updateMain", { session: { kind: "sessionId", sessionId: "s1" }, confirmLive: ["one", "two"] })
    expect(screen.getByRole("alert").textContent).toBe("The sessions in the main copy changed. Check the list and press Update again.")
    workflow.rounds[0].steps[0].body = { kind: "sessions", sessions: [] }
    workflow.actions[0] = { ...workflow.actions[0], confirmLive: [] }
    call.mockResolvedValue({ ok: true, value: { ok: true, value: undefined } })
    view.rerender(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={updatePorts} />)
    expect(screen.getByText("No other live sessions work in the main copy.")).toBeTruthy()
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Update" }))))
    expect(call).toHaveBeenLastCalledWith("sessions.updateMain", { session: { kind: "sessionId", sessionId: "s1" }, confirmLive: [] })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("confirms Remove row in the workflow footer and removes the landed session row", async () =>
  {
    const call = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: undefined } })
    const workflow = section("UPDATE of App", true)
    workflow.kind = "update-main"
    workflow.rounds[0].steps = [{ key: "1:updating", title: "svn update", detail: "r1431 failed", state: "waits", startedAt: 1, endedAt: 2, target: { kind: "none" } }]
    workflow.actions = [
      { id: "update-main", label: "Update", primary: true, place: "step", confirmLive: [], command: { operation: "sessions.updateMain", body: { confirmLive: [] } } },
      { id: "later", label: "Later", primary: false, place: "step", deferred: "Left for later." },
      { id: "remove-row", label: "Remove row", primary: false, confirm: "Remove this session row without updating the main copy?",
        command: { operation: "sessions.remove", body: {} } },
    ]
    const updatePorts = { ...ports, press: (action: Parameters<WorkflowPorts["press"]>[0]) => WorkflowPortsOf.press("s1", action, {}) }
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={updatePorts} />)
    fireEvent.click(screen.getByRole("button", { name: "Remove row" }))
    expect(call).not.toHaveBeenCalled()
    expect(screen.getByRole("alert").textContent).toContain("Remove this session row without updating the main copy?")
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Confirm Remove row" }))))
    expect(call).toHaveBeenCalledWith("sessions.remove", { session: { kind: "sessionId", sessionId: "s1" } })
  })
})

it("shows each repository identity and sends its own checked message with one Finish press", async () =>
{
  const f = reviewFixture()
  const body = f.workflow.rounds[0].steps[0].body!
  if (body.kind !== "commit") throw new Error("Expected review")
  body.repositories = ["front", "apps"].map((repositoryName) => ({ root: `Q:/work/${repositoryName}`, repositoryName,
    repository: `https://svn/${repositoryName}`, expectedPrefix: `[${repositoryName}]`, paths: ["a.txt"],
    message: `[${repositoryName}] Fix`, source: "person-local", acknowledged: [] }))
  render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
  await screen.findByLabelText("Commit message front (front)")
  expect(screen.getByLabelText("Commit message apps (apps)")).toHaveValue("[apps] Fix")
  const button = screen.getByRole("button", { name: "Commit & merge" })
  await waitFor(() => expect(button).not.toBeDisabled())
  fireEvent.click(button)
  await waitFor(() => expect(ports.press).toHaveBeenCalledWith(expect.anything(), {}, expect.objectContaining({ repositories: [
    expect.objectContaining({ repositoryName: "front", message: "[front] Fix" }) as unknown, expect.objectContaining({ repositoryName: "apps", message: "[apps] Fix" }) as unknown,
  ] })))
})

it("keeps the mount label and the written message of the one repository left after a partial publication", async () =>
{
  // The draft holds the message the person wrote for the app in the earlier three-repository review.
  const app = { root: "Q:/work", repositoryName: "apps", repository: "https://svn/apps", expectedPrefix: "[apps]", paths: ["a.txt"],
    message: "[apps] Run 2: config limit 30", source: "person-local" as const, acknowledged: [] }
  const f = reviewFixture({ message: "", messageSource: "unknown", proposedByAgent: false, repositories: [app] })
  const body = f.workflow.rounds[0].steps[0].body!
  if (body.kind !== "commit") throw new Error("Expected review")
  body.repositories = [{ ...app, message: "", source: "unknown" }]
  body.separateMessages = true
  render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
  await waitFor(() => expect(screen.getByLabelText("Commit message apps (.)")).toHaveValue("[apps] Run 2: config limit 30"))
  expect(screen.getByText("Project files (.)")).toBeTruthy()
  expect(screen.queryByLabelText("Commit message")).toBeNull()
  const button = screen.getByRole("button", { name: "Commit & merge" })
  await waitFor(() => expect(button).not.toBeDisabled())
  fireEvent.click(button)
  await waitFor(() => expect(ports.press).toHaveBeenCalledWith(expect.anything(), {}, expect.objectContaining({ repositories: [
    expect.objectContaining({ repositoryName: "apps", message: "[apps] Run 2: config limit 30" }) as unknown] })))
})

function twinRepositories(app: { message: string; source: "agent-proposal" | "person-local" | "unknown"; findings: { id: "empty" | "no-prefix" | "chat-opening"; text: string }[] })
{
  // The app and its external are two repositories of one name, as in UA1-J12.
  const repositories = [{ root: "Q:/work/lib/ea", repository: "https://svn/ea/j12", message: "[j12] EA change", source: "person-local" as const, findings: [] },
    { root: "Q:/work", repository: "https://svn/app/j12", ...app }].map((row) => ({ ...row, repositoryName: "j12", expectedPrefix: "[j12]", paths: ["a.txt"], acknowledged: [] }))
  const f = reviewFixture({ repositories, messageFindings: [{ id: "no-prefix", text: "No [Project] prefix" }] })
  const body = f.workflow.rounds[0].steps[0].body!
  if (body.kind !== "commit") throw new Error("Expected review")
  body.repositories = repositories.map(({ findings: _findings, ...row }) => row)
  return f
}

it("shows the findings and the source of an agent repository message as hints that do not hold Publish (UA1-J12-2)", async () =>
{
  const f = twinRepositories({ message: "Here is the commit message for the change:\n[j12] J12 W4 app", source: "agent-proposal",
    findings: [{ id: "no-prefix", text: "No [Project] prefix" }, { id: "chat-opening", text: "Chat opening" }] })
  const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" as const }))
  render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={{ ...ports, press }} />)
  const app = (await screen.findByLabelText("Commit message j12 (.)")).closest(".session-actions__repository") as HTMLElement
  await waitFor(() => expect(within(app).getByText("Chat opening")).toBeTruthy())
  expect(within(app).getByText("No [Project] prefix")).toBeTruthy()
  expect(within(app).getByText("Proposed by the worker")).toBeTruthy()
  const ea = screen.getByLabelText("Commit message j12 (lib/ea)").closest(".session-actions__repository") as HTMLElement
  expect(within(ea).getByText("Written by you")).toBeTruthy()
  expect(screen.queryByLabelText(/^I checked this/)).toBeNull()
  const button = screen.getByRole("button", { name: "Commit & merge" })
  await waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
  await waitFor(() => expect(press).toHaveBeenCalledWith(expect.anything(), {}, expect.objectContaining({ repositories: expect.arrayContaining([
    expect.objectContaining({ root: "Q:/work", acknowledged: [] }) as unknown]) as unknown })))
})

it("says which repository a disabled Publish waits for (UA1-J12-7)", async () =>
{
  const f = twinRepositories({ message: "", source: "unknown", findings: [{ id: "empty", text: "Enter a commit message" }] })
  render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
  await screen.findByLabelText("Commit message j12 (.)")
  await waitFor(() => expect(screen.getByText("Enter a commit message for j12 (.).")).toBeTruthy())
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
})

it("labels each repository editor with its mount and lists the editors in the file list order", async () =>
{
  // Publication order puts externals first; two of them reuse the owner's repository name.
  const repositories = [["Q:/work/zeta", "zlib"], ["Q:/work/shared", "unit_test_files"], ["Q:/work", "unit_test_files"]].map(([root, repositoryName]) => ({
    root: root, repositoryName: repositoryName, repository: `https://svn/${repositoryName}`, expectedPrefix: `[${repositoryName}]`, paths: ["a.txt"],
    message: `[${repositoryName}] ${root}`, source: "person-local" as const, acknowledged: [] }))
  const entry = (displayPath: string) => ({ fileId: displayPath, path: `Q:/work/${displayPath}`, displayPath, nodeKind: "file" as const, status: "modified" as const,
    location: "workspace" as const, previousPath: null, previousDisplayPath: null, modifiedAt: 1, sources: ["vcs" as const], gitState: null })
  const f = reviewFixture({ repositories }, { entries: ["a.txt", "shared/b.txt", "zeta/c.txt"].map(entry), externalRoots: [
    { path: "Q:/work/zeta", displayPath: "zeta", fileIds: ["zeta/c.txt"] }, { path: "Q:/work/shared", displayPath: "shared", fileIds: ["shared/b.txt"] }] })
  const body = f.workflow.rounds[0].steps[0].body!
  if (body.kind !== "commit") throw new Error("Expected review")
  body.repositories = repositories
  render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
  await screen.findByLabelText("Commit message unit_test_files (.)")
  const groups = within(await screen.findByRole("grid", { name: "Commit files" })).getAllByText(/^External: /).map((heading) => heading.textContent)
  expect(groups).toEqual(["External: shared", "External: zeta"])
  const editors = screen.getAllByRole("textbox").filter((editor) => editor.getAttribute("aria-label")?.startsWith("Commit message "))
  expect(editors.map((editor) => editor.getAttribute("aria-label")))
    .toEqual(["Commit message unit_test_files (.)", "Commit message unit_test_files (shared)", "Commit message zlib (zeta)"])
  expect(editors.map((editor) => (editor as HTMLTextAreaElement).value)).toEqual(["[unit_test_files] Q:/work", "[unit_test_files] Q:/work/shared", "[zlib] Q:/work/zeta"])
  const button = screen.getByRole("button", { name: "Commit & merge" })
  await waitFor(() => expect(button).not.toBeDisabled())
  fireEvent.click(button)
  await waitFor(() => expect(ports.press).toHaveBeenCalledWith(expect.anything(), {}, expect.objectContaining({ repositories: [
    expect.objectContaining({ root: "Q:/work/zeta" }) as unknown, expect.objectContaining({ root: "Q:/work/shared" }) as unknown, expect.objectContaining({ root: "Q:/work" }) as unknown,
  ] })))
})

it("places each repository message open inside its group above its files, allows collapsing it, hides Commit separately, and folds action notes into button tooltips", async () =>
{
  const repositories = [
    { root: "Q:/work", repositoryName: "app", repository: "https://svn/app", expectedPrefix: "[app]", paths: ["a.txt"],
      message: "[app] Ready proposal", source: "agent-proposal" as const, acknowledged: [] },
    { root: "Q:/work/shared", repositoryName: "lib", repository: "https://svn/lib", expectedPrefix: "[lib]", paths: ["shared/b.txt"],
      message: "", source: "unknown" as const, findings: [{ id: "empty" as const, text: "Enter a commit message" }], acknowledged: [] },
  ]
  const entry = (displayPath: string) => ({ fileId: displayPath, path: `Q:/work/${displayPath}`, displayPath, nodeKind: "file" as const, status: "modified" as const,
    location: "workspace" as const, previousPath: null, previousDisplayPath: null, modifiedAt: 1, sources: ["vcs" as const], gitState: null })
  const f = reviewFixture({ repositories }, { entries: ["a.txt", "shared/b.txt"].map(entry), externalRoots: [
    { path: "Q:/work/shared", displayPath: "shared", fileIds: ["shared/b.txt"] }] })
  const body = f.workflow.rounds[0].steps[0].body!
  if (body.kind !== "commit") throw new Error("Expected review")
  body.repositories = repositories.map(({ findings: _findings, ...row }) => row)
  f.workflow.validation = { cwd: "Q:/work", checks: "none", canRun: true }
  f.workflow.actions.push(
    { id: "refresh-preparation", label: "Recheck local changes", primary: false, place: "step", note: "Only after you edit files in the worktree" },
    { id: "prepare-worktree", label: "Update and prepare again", primary: false, place: "step", note: "Only to take newer repository changes first" },
  )
  const view = render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
  const appEditor = await screen.findByLabelText("Commit message app (.)")
  const libEditor = screen.getByLabelText("Commit message lib (shared)")
  // Repository messages start open to read and can be collapsed per repository.
  const appDetails = appEditor.closest("details") as HTMLDetailsElement
  expect(appDetails.open).toBe(true)
  expect(libEditor.closest("details")!.open).toBe(true)
  appDetails.open = false
  fireEvent(appDetails, new Event("toggle"))
  expect(appDetails.querySelector(".commit-group-message-preview")).toHaveTextContent("[app] Ready proposal")
  // Each message sits in the same group card as its files, and multi-repo Finish hides Commit separately.
  const appGroup = appEditor.closest(".commit-group") as HTMLElement
  expect(within(appGroup).getByText("a.txt")).toBeInTheDocument()
  expect(within(appGroup).queryByText("shared/b.txt")).toBeNull()
  expect(screen.queryByRole("button", { name: "Commit separately" })).toBeNull()
  // Group files can be collapsed and expanded independently.
  fireEvent.click(within(appGroup).getByRole("button", { name: "▾ Files" }))
  expect(within(appGroup).queryByText("a.txt")).toBeNull()
  fireEvent.click(within(appGroup).getByRole("button", { name: "▸ Files (1)" }))
  expect(within(appGroup).getByText("a.txt")).toBeInTheDocument()
  // Secondary review tools move to More; their notes show in the menu rather than an inline list.
  fireEvent.click(screen.getByRole("button", { name: "More ▾" }))
  expect(screen.getByRole("menuitem", { name: /Recheck local changes/ })).toHaveAttribute("title", "Only after you edit files in the worktree")
  expect(screen.getByRole("menuitem", { name: /Update and prepare again/ })).toHaveAttribute("title", "Only to take newer repository changes first")
  expect(view.container.querySelector(".session-actions__review .workflow__action-notes")).toBeNull()
})

it("shows messageRequest in the review footer while a repository message is empty, hides it once proposed, and locks nothing (D8)", async () =>
{
  const f = twinRepositories({ message: "", source: "unknown", findings: [{ id: "empty", text: "Enter a commit message" }] })
  const body = f.workflow.rounds[0].steps[0].body!
  if (body.kind !== "commit") throw new Error("Expected review")
  const requestedAt = Date.UTC(2026, 10, 26, 15, 30, 0)
  body.messageRequest = { at: requestedAt, text: "Jamat asked the worker for the commit message. Its proposal fills each empty message; your text wins." }
  render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)

  const editor = await screen.findByLabelText("Commit message j12 (.)")
  expect(editor).toBeEnabled()
  await waitFor(() => expect(screen.getByText(/Jamat asked the worker for the commit message/)).toBeTruthy())
  const time = screen.getByText(/Jamat asked the worker for the commit message/).querySelector("time")
  expect(time).toHaveAttribute("dateTime", new Date(requestedAt).toISOString())

  await act(() =>
  {
    f.changeDraft({
      repositories: [
        { root: "Q:/work/lib/ea", repository: "https://svn/ea/j12", repositoryName: "j12", expectedPrefix: "[j12]", paths: ["a.txt"],
          message: "[j12] EA change", source: "person-local", findings: [], acknowledged: [] },
        { root: "Q:/work", repository: "https://svn/app/j12", repositoryName: "j12", expectedPrefix: "[j12]", paths: ["a.txt"],
          message: "[j12] Worker proposal", source: "agent-proposal", findings: [], acknowledged: [] },
      ],
    })
return Promise.resolve()
  })
  await waitFor(() => expect(screen.queryByText(/Jamat asked the worker for the commit message/)).toBeNull())
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
  expect(screen.getByLabelText("Commit message j12 (.)")).toBeEnabled()
})

it("shows messageRequest on a single-repository empty review without locking the message field or Publish (D8)", async () =>
{
  const f = reviewFixture({ message: "", messageSource: "unknown", proposedByAgent: false,
    messageFindings: [{ id: "empty", text: "Enter a commit message" }] })
  const body = f.workflow.rounds[0].steps[0].body!
  if (body.kind !== "commit") throw new Error("Expected review")
  const requestedAt = Date.UTC(2026, 10, 26, 15, 35, 0)
  body.messageRequest = { at: requestedAt, text: "Jamat asks the worker for the commit message when the worker is idle." }
  render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)

  await waitFor(() => expect(screen.getByText(/Jamat asks the worker for the commit message when the worker is idle/)).toBeTruthy())
  // The field is disabled until the file list finishes loading; under load the request text can show first.
  await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled())
  await act(() =>
  {
    f.changeDraft({ message: "[app] Ready proposal", messageSource: "agent-proposal", proposedByAgent: true, messageFindings: [] })
return Promise.resolve()
  })
  await waitFor(() => expect(screen.queryByText(/Jamat asks the worker for the commit message/)).toBeNull())
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
})

it("coalesces two repository keystrokes, keeps Publish enabled while queued, and flushes before pressing (D9)", async () =>
{
  const f = repositoryFixture()
  const order: string[] = []
  f.edit.mockImplementation((request) =>
  {
    if (request.repositoryMessage !== undefined) order.push(`repo:${request.repositoryMessage.message}`)
    if (request.selection !== undefined) order.push("selection")
    const repositories = request.repositoryMessage === undefined ? f.repositories
      : f.repositories.map((row) => row.root === request.repositoryMessage?.root ? { ...row, message: request.repositoryMessage.message } : row)
    return Promise.resolve({ ok: true, value: { ok: true, value: f.changeDraft({ repositories }) } })
  })
  f.bridge.versioning = { ...f.bridge.versioning, decideCommit: vi.fn() }
  const press = vi.fn<WorkflowPorts["press"]>((_action, _agreement, commit) =>
  {
    order.push(`press:${commit?.repositories?.find((row) => row.repositoryName === "front")?.message}`)
    return Promise.resolve({ kind: "done" as const })
  })
  const revised = { current: () => ({ snapshot: { sessions: [], revision: 7 } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
  render(<SessionActionsPane session={session([f.workflow])} sessions={revised} visible ports={{ ...ports, press }} />)
  await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
  const editor = screen.getByLabelText("Commit message front (front)")
  fireEvent.change(editor, { target: { value: "[front] First" } })
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
  fireEvent.change(editor, { target: { value: "[front] Second" } })
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
  expect(f.edit).not.toHaveBeenCalled()
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
  expect(f.edit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
  await waitFor(() => expect(press).toHaveBeenCalledTimes(1))
  expect(order).toEqual(["repo:[front] Second", "selection", "press:[front] Second"])
  expect(press).toHaveBeenCalledWith(expect.anything(), {}, expect.objectContaining({
    repositories: expect.arrayContaining([expect.objectContaining({ repositoryName: "front", message: "[front] Second" }) as unknown]) as unknown,
  }))
})

it("shows the conflict and refuses Publish when a queued repository edit is refused during flush (D9)", async () =>
{
  const f = repositoryFixture()
  f.bridge.versioning = { ...f.bridge.versioning, decideCommit: vi.fn() }
  f.edit.mockImplementation(() => Promise.resolve({ ok: true, value: { ok: false, code: "stale", detail: "Review changed elsewhere",
    current: f.changeDraft({ repositories: f.repositories.map((row) => row.repositoryName === "front" ? { ...row, message: "[front] Peer edit" } : row) }) } }))
  const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" as const }))
  const revised = { current: () => ({ snapshot: { sessions: [], revision: 7 } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
  render(<SessionActionsPane session={session([f.workflow])} sessions={revised} visible ports={{ ...ports, press }} />)
  await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
  fireEvent.change(screen.getByLabelText("Commit message front (front)"), { target: { value: "[front] Local edit" } })
  expect(f.edit).not.toHaveBeenCalled()
  await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))))
  expect(await within(screen.getByRole("region", { name: "Review and publish" })).findByText("The shared review changed. Read the source selection and message again.")).toBeTruthy()
  expect(screen.getByText("Compare source message")).toBeTruthy()
  expect(press).not.toHaveBeenCalled()
})

it("enables Publish within the typing pause when typing into an initially empty repository message (V3)", async () =>
{
  const f = twinRepositories({ message: "", source: "unknown", findings: [{ id: "empty", text: "Enter a commit message" }] })
  f.changeDraft({ epoch: "source" })
  const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>((request) => Promise.resolve({ ok: true, value: { ok: true, value:
    f.changeDraft({ repositories: [
      { root: "Q:/work/lib/ea", repository: "https://svn/ea/j12", repositoryName: "j12", expectedPrefix: "[j12]", paths: ["a.txt"],
        message: "[j12] EA change", source: "person-local", findings: [], acknowledged: [] },
      { root: "Q:/work", repository: "https://svn/app/j12", repositoryName: "j12", expectedPrefix: "[j12]", paths: ["a.txt"],
        message: request.repositoryMessage?.message ?? "", source: "person-local", findings: [], acknowledged: [] },
    ] }) } }))
  f.bridge.versioning = { ...f.bridge.versioning, editCommit: edit, decideCommit: vi.fn() }
  const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" as const }))
  const revised = { current: () => ({ snapshot: { sessions: [], revision: 7 } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
  render(<SessionActionsPane session={session([f.workflow])} sessions={revised} visible ports={{ ...ports, press }} />)
  const editor = await screen.findByLabelText("Commit message j12 (.)")
  await waitFor(() => expect(screen.getByText("Enter a commit message for j12 (.).")).toBeTruthy())
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
  fireEvent.change(editor, { target: { value: "[j12]  " } })
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
  fireEvent.change(editor, { target: { value: "[j12] Ready now" } })
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
  expect(edit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Commit & merge" }))
  await waitFor(() => expect(press).toHaveBeenCalledWith(expect.anything(), {}, expect.objectContaining({
    repositories: expect.arrayContaining([expect.objectContaining({ root: "Q:/work", message: "[j12] Ready now" }) as unknown]) as unknown,
  })))
})

it("submits the review with Ctrl+Enter and Meta+Enter using flushed text, and ignores blocked or guarded keystrokes (D11)", async () =>
{
  const f = reviewFixture({ epoch: "source" })
  const edit = vi.fn<NonNullable<CommitPanePorts["versioning"]["editCommit"]>>((request) => Promise.resolve({ ok: true, value: { ok: true, value:
    f.changeDraft(request.message === undefined ? {} : { message: request.message }) } }))
  f.bridge.versioning = { ...f.bridge.versioning, editCommit: edit, decideCommit: vi.fn() }
  let settle!: (answer: Awaited<ReturnType<WorkflowPorts["press"]>>) => void
  const press = vi.fn<WorkflowPorts["press"]>(() => new Promise((resolve) => { settle = resolve }))
  const revised = { current: () => ({ snapshot: { sessions: [], revision: 7 } as unknown as SessionsSnapshot, error: null }), subscribe: () => () => {} }
  const view = render(<SessionActionsPane session={session([f.workflow])} sessions={revised} visible ports={{ ...ports, press }} />)
  await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
  const editor = screen.getByRole("textbox", { name: "Commit message" })

  // Ignored variants: plain Enter, Shift+Ctrl+Enter, repeat, IME composing.
  fireEvent.keyDown(editor, { key: "Enter" })
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, shiftKey: true })
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, repeat: true })
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, isComposing: true })
  expect(press).not.toHaveBeenCalled()

  // Ignored when a row context menu is focused.
  fireEvent.contextMenu(screen.getByText("a.txt"))
  const menu = await screen.findByRole("menu")
  fireEvent.keyDown(menu, { key: "Enter", ctrlKey: true })
  expect(press).not.toHaveBeenCalled()
  fireEvent.keyDown(menu, { key: "Escape" })

  // Ignored when the message is empty (Publish disabled).
  fireEvent.change(editor, { target: { value: "" } })
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true })
  expect(press).not.toHaveBeenCalled()

  // Ctrl+Enter flushes typed text and submits once; a second Ctrl+Enter while pending is ignored.
  fireEvent.change(editor, { target: { value: "[app] Flushed via Ctrl+Enter" } })
  expect(edit).not.toHaveBeenCalled()
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true })
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true })
  await waitFor(() => expect(press).toHaveBeenCalledTimes(1))
  expect(press).toHaveBeenCalledWith(f.workflow.actions[0], {}, expect.objectContaining({ message: "[app] Flushed via Ctrl+Enter" }))
  fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true })
  expect(press).toHaveBeenCalledTimes(1)
  await act(() => Promise.resolve(settle({ kind: "done" })))

  // Meta+Enter also submits, and an open Discard confirmation blocks Ctrl+Enter.
  view.unmount()
  const second = reviewFixture()
  second.workflow.validation = { cwd: "Q:/work", checks: "none", canRun: false }
  const secondPress = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" as const }))
  render(<SessionActionsPane session={session([second.workflow])} sessions={store} visible ports={{ ...ports, press: secondPress }} />)
  await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
  fireEvent.click(screen.getByRole("button", { name: "Discard" }))
  expect(screen.getByRole("alert")).toHaveTextContent("Discard the changes?")
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Commit message" }), { key: "Enter", ctrlKey: true })
  expect(secondPress).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Commit message" }), { key: "Enter", metaKey: true })
  await waitFor(() => expect(secondPress).toHaveBeenCalledTimes(1))
})

it("shows Back to work and Open in VS Code in the review tools row, presses them, and shows a refusal inline (D13)", async () =>
{
  const f = reviewFixture()
  f.workflow.validation = { cwd: "Q:/work", checks: "passed", canRun: false }
  const backAction = { id: "back-to-work" as const, label: "Back to work", primary: false, place: "step" as const }
  const vscodeAction = { id: "open-in-vscode" as const, label: "Open in VS Code", primary: false, place: "step" as const }
  f.workflow.actions = [
    { id: "finish-again", label: "Publish verified changes", primary: true, place: "step", requiresCommit: true },
    { id: "refresh-preparation", label: "Recheck local changes", primary: false, place: "step" },
    { id: "prepare-worktree", label: "Update and prepare again", primary: false, place: "step" },
    backAction,
    vscodeAction,
  ]
  const press = vi.fn<WorkflowPorts["press"]>((action) => Promise.resolve(action.id === "open-in-vscode"
    ? { kind: "refused" as const, sentence: "VS Code is not installed on this computer." }
    : { kind: "done" as const }))
  const view = render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={{ ...ports, press }} />)
  await waitFor(() => expect(screen.getByRole("button", { name: "Publish verified changes" })).toBeEnabled())
  const tools = view.container.querySelector(".session-actions__review-tools") as HTMLElement
  expect(within(tools).getByRole("button", { name: "Back to work" })).toBeEnabled()
  fireEvent.click(within(tools).getByRole("button", { name: "More ▾" }))
  expect(within(tools).getByRole("menuitem", { name: "Open in VS Code" })).toBeEnabled()
  await act(() => Promise.resolve(fireEvent.click(within(tools).getByRole("menuitem", { name: "Open in VS Code" }))))
  expect(press).toHaveBeenCalledWith(expect.objectContaining({ id: "open-in-vscode", label: "Open in VS Code" }), {}, undefined)
  expect(within(screen.getByRole("region", { name: "Review and publish" })).getByRole("alert"))
    .toHaveTextContent("VS Code is not installed on this computer.")
  await act(() => Promise.resolve(fireEvent.click(within(tools).getByRole("button", { name: "Back to work" }))))
  expect(press).toHaveBeenCalledWith(expect.objectContaining({ id: "back-to-work", label: "Back to work",
    command: { operation: "sessions.backToWork", body: {} } }), {}, undefined)
})

it("shows the partial commit note and label when some files are unchecked in a review with partial, and hides them at all or none (D14)", async () =>
{
  const entries = ["a.txt", "b.txt", "c.txt"].map((name) => ({ fileId: name, path: `Q:/work/${name}`, displayPath: name, nodeKind: "file" as const,
    status: "modified" as const, location: "workspace" as const, previousPath: null, previousDisplayPath: null, modifiedAt: 1, sources: ["vcs" as const], gitState: null }))
  const f = reviewFixture({ vcs: "git", source: "git" }, { entries, source: { requested: "git", selected: "git", available: ["git"], fallbackReason: null } })
  const note = "Unchecked files stay in the worktree. Jamat merges after a commit leaves no change."
  f.workflow.rounds[0].steps[0].body = { kind: "commit", vcs: "git", scopeRoot: "Q:/work", partial: { label: "Commit selected", note } }
  const view = render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={ports} />)
  await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
  expect(screen.queryByText(/files checked/)).toBeNull()

  fireEvent.click(screen.getByLabelText("Include c.txt"))
  expect(screen.getByRole("button", { name: "Commit selected" })).toBeEnabled()
  expect(screen.getByText(`2 of 3 files checked. ${note}`)).toBeTruthy()

  fireEvent.click(screen.getByRole("button", { name: "Select none" }))
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeDisabled()
  expect(screen.queryByText(/files checked/)).toBeNull()

  fireEvent.click(screen.getByRole("button", { name: "Select all" }))
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
  expect(screen.queryByText(/files checked/)).toBeNull()

  // A review without partial on its commit body never draws the partial note or changes its press label.
  view.unmount()
  const plain = reviewFixture()
  render(<SessionActionsPane session={session([plain.workflow])} sessions={store} visible ports={ports} />)
  await waitFor(() => expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled())
  fireEvent.click(screen.getByLabelText("Include b.txt"))
  expect(screen.queryByText(/files checked/)).toBeNull()
  expect(screen.getByRole("button", { name: "Commit & merge" })).toBeEnabled()
})

describe("Session actions follow the end", () =>
{
  afterEach(cleanup)

  const steps = (count: number): SessionWorkflowInfo => ({ ...section("Finish", true), rounds: [{ title: "Finish", steps: Array.from({ length: count },
    (_, index) => ({ key: `step-${index}`, title: `svn update ${index}`, detail: "", state: "done" as const, startedAt: null, endedAt: null,
      target: { kind: "run" as const, runId: `r${index}` } })) }] })

  it("stays at the end while 20 new step rows arrive, and keeps its place after the person scrolls up", async () =>
  {
    const view = render(<SessionActionsPane session={session([steps(5)])} sessions={store} visible ports={ports} />)
    const pane = screen.getByRole("region", { name: "Session actions" })
    Object.defineProperty(pane, "scrollHeight", { configurable: true, get: () => pane.querySelectorAll("li").length * 20 + 60 })
    Object.defineProperty(pane, "clientHeight", { configurable: true, get: () => 100 })
    view.rerender(<SessionActionsPane session={session([steps(25)])} sessions={store} visible ports={ports} />)
    await waitFor(() => expect(pane.scrollTop).toBe(560))

    fireEvent.wheel(pane)
    pane.scrollTop = 360
    fireEvent.scroll(pane)
    view.rerender(<SessionActionsPane session={session([steps(26)])} sessions={store} visible ports={ports} />)
    await act(async () => { await Promise.resolve() })
    expect(pane.scrollTop).toBe(360)
  })

  it("focuses a shown section without scrolling the pane", () =>
  {
    const focus = vi.spyOn(HTMLElement.prototype, "focus")
    try
    {
      render(<SessionActionsPane session={session([steps(1)])} sessions={store} visible ports={ports} />)
      expect(focus).toHaveBeenCalled()
      expect(focus.mock.calls.every(([options]) => options?.preventScroll === true)).toBe(true)
    }
    finally { focus.mockRestore() }
  })

  it("draws open conflicts immediately outside the inner scrollbox as a status without presses, and collapses fixed ones behind a toggle", () =>
  {
    const conflictsBody: SessionWorkflowBody = {
      kind: "conflicts",
      summary: "2 conflicts: worker fixed 1, 1 needs you",
      owner: "person",
      conflicts: {
        more: 0,
        entries: [
          { path: "AppWorkerAgentUi/renderer/flows", kind: "tree", state: "person",
            description: "Your session moved this folder to AppWorkerAgentUi/renderer/job; r425 changed it.", by: null, saved: null,
            options: [
              { id: "keep-both", label: "Apply to AppWorkerAgentUi/renderer/job", note: "applies change", loses: "nothing" },
              { id: "keep-mine", label: "Keep mine", note: "drops incoming", loses: "incoming" },
            ] },
          { path: "AppDevelopmentUi/app/appHub.ts", kind: "text", state: "settled",
            description: "Your session and r425 changed the same lines of this file.", by: "agent", settled: "fixed by the worker: Merge", saved: "C:/saved/appHub.ts", options: [] },
        ],
      },
    }
    const workflow = (kind: SessionWorkflowInfo["kind"]): SessionWorkflowInfo => ({
      ...section("Finish", true), kind,
      rounds: [{ title: "Finish", steps: [{ key: "1:fixing", title: "Check the conflicts", detail: "2 conflicts: worker fixed 1, 1 needs you",
        state: "waits", startedAt: 1, endedAt: null, target: { kind: "conflicts" }, body: conflictsBody }] }],
    })

    render(<SessionActionsPane session={session([workflow("finish")])} sessions={store} visible ports={ports} />)
    // The open conflict renders directly outside .session-actions__body without clicking any toggle, with no press of its own.
    const open = screen.getByRole("button", { name: "AppWorkerAgentUi/renderer/flows" })
    expect(open.closest(".session-actions__body")).toBeNull()
    expect(open.closest(".session-actions__conflicts")).not.toBeNull()
    expect(screen.queryByRole("button", { name: /^(Keep mine|Let agent decide)/ })).toBeNull()
    // Settled row stays collapsed until toggled.
    expect(screen.queryByText("AppDevelopmentUi/app/appHub.ts")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Show 1 fixed: Check the conflicts" }))
    expect(screen.getByText("AppDevelopmentUi/app/appHub.ts").closest(".session-actions__body")).not.toBeNull()
  })

  it("clears the resolver wait alert once the resolver step fails or finishes", async () =>
  {
    const resolving: SessionWorkflowInfo = {
      ...section("Finish", true),
      kind: "git-finish",
      badge: "resolving",
      actions: [{ id: "finish-again", label: "Try again", primary: true }],
      rounds: [{ title: "Finish", steps: [{ key: "merge:resolving", title: "The session's agent resolves the conflicts",
        detail: "", state: "running", startedAt: 1, endedAt: null, target: { kind: "agent", runId: "r-1" } }] }],
    }
    const failed: SessionWorkflowInfo = {
      ...resolving,
      badge: "merge failed",
      rounds: [{ title: "Finish", steps: [{ key: "merge:resolving", title: "The session's agent resolves the conflicts",
        detail: "Conflicts are still open", state: "failed", startedAt: 1, endedAt: 2, target: { kind: "agent", runId: "r-1" } }] }],
    }
    vi.mocked(ports.press).mockResolvedValue({ kind: "refused",
      sentence: "main conflicts with this session's work; a claude task is resolving it. Merge continues on its own if that finishes cleanly." })
    const view = render(<SessionActionsPane session={session([resolving])} sessions={store} visible ports={ports} />)

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("a claude task is resolving it"))
    view.rerender(<SessionActionsPane session={session([failed])} sessions={store} visible ports={ports} />)
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("renders the four Solve-with-agent helper answers in Session actions while a Finish still waits (Proposal 5 A)", () =>
  {
    const workflow: SessionWorkflowInfo = {
      ...section("Finish", true),
      badge: "checks failed",
      helperResult: {
        taskId: "helper-1",
        cause: "Lint failed on unused import",
        changed: "Removed unused import in src/a.ts",
        nextPress: "Press Try again",
        avoidance: "Run lint in pre-commit",
      },
    }
    render(<SessionActionsPane session={session([workflow])} sessions={store} visible ports={ports} />)
    const findings = screen.getByRole("region", { name: "Helper findings" })
    expect(findings).toHaveTextContent("Lint failed on unused import")
    expect(findings).toHaveTextContent("Removed unused import in src/a.ts")
    expect(findings).toHaveTextContent("Press Try again")
    expect(findings).toHaveTextContent("Run lint in pre-commit")
  })

  it("shows detected worktree holders and dispatches Stop these programs and try again with the exact listed PIDs", async () =>
  {
    vi.mocked(ports.press).mockReset().mockResolvedValue({ kind: "done" })
    const stopHolders = [{ pid: 4100, startedAt: 1_765_739_112_000 }]
    const blocked: SessionWorkflowInfo = {
      ...section("Finish", true),
      kind: "finish",
      badge: "Changes published; worktree removal is blocked",
      summary: "Waits for you: REMOVAL BLOCKED (EBUSY)",
      actions: [
        { id: "stop-holders", label: "Stop these programs and try again", primary: true, place: "step", stopHolders },
        { id: "finish-again", label: "Try again", primary: false, place: "step" },
      ],
      rounds: [{
        title: "Finish",
        steps: [{
          key: "1:removing",
          title: "Remove the worktree",
          detail: "REMOVAL BLOCKED (EBUSY)",
          state: "waits",
          startedAt: 1,
          endedAt: 2,
          target: { kind: "none" },
          body: {
            kind: "holders",
            processes: [{ pid: 4100, name: "electron.exe", startedAt: 1_765_739_112_000, reasons: ["executable", "command-line"] }],
          },
        }],
      }],
    }

    render(<SessionActionsPane session={session([blocked])} sessions={store} visible ports={ports} />)
    const list = screen.getByRole("list", { name: "Programs holding the worktree" })
    expect(list.textContent).toContain("electron.exe")
    expect(list.textContent).toContain("PID 4100")
    expect(list.textContent).toContain("started 2025-12-14 19:05:12 UTC")
    expect(list.textContent).toContain("executable inside, command line names the worktree")

    fireEvent.click(screen.getByRole("button", { name: "Stop these programs and try again" }))
    await waitFor(() => expect(ports.press).toHaveBeenCalledWith(
      expect.objectContaining({ id: "stop-holders", stopHolders }),
      {},
      undefined,
    ))
  })

  it("ignores a second quick press on Solve with agent while the helper terminal starts and shows progress", async () =>
  {
    let settle!: (answer: { kind: "done" }) => void
    const press = vi.fn<WorkflowPorts["press"]>(() => new Promise((resolve) => { settle = resolve }))
    const waiting: SessionWorkflowInfo = {
      ...section("Finish", true),
      badge: "checks failed",
      actions: [
        { id: "finish-again", label: "Retry checks", primary: true, place: "step" },
        { id: "solve-with-agent", label: "Solve with agent", primary: false, place: "step" },
      ],
      rounds: [{
        title: "Finish",
        steps: [{ key: "1:check:tests", title: "tests", detail: "check failed", state: "waits", startedAt: 1, endedAt: 2, target: { kind: "none" } }],
      }],
    }
    render(<SessionActionsPane session={session([waiting])} sessions={store} visible ports={{ ...ports, press }} />)
    const button = screen.getByRole("button", { name: "Solve with agent" })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(press).toHaveBeenCalledTimes(1)
    expect(button).toBeDisabled()
    expect(screen.getByRole("status")).toHaveTextContent("Solve with agent: sent, Jamat works on it")
    fireEvent.click(button)
    expect(press).toHaveBeenCalledTimes(1)
    await act(() => Promise.resolve(settle({ kind: "done" })))
    expect(button).toBeEnabled()
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("draws StateCard when section.card is present, folds steps, and keeps button spinning until card state changes or refusal arrives (WS-UI-06)", async () =>
  {
    const press = vi.fn<WorkflowPorts["press"]>(async () => ({ kind: "done" }))
    const cardSection: SessionWorkflowInfo = {
      ...section("Finish", true),
      badge: "checks failed",
      rounds: [{
        title: "Finish",
        steps: [
          { key: "1:update", title: "svn update", detail: "ok", state: "done", startedAt: 1, endedAt: 2, target: { kind: "none" } },
          { key: "1:check", title: "lint", detail: "failed", state: "waits", startedAt: 2, endedAt: 3, target: { kind: "none" } },
        ],
      }],
      actions: [],
      card: {
        state: "checks-failed",
        who: "you",
        title: "Checks failed",
        happened: "Check lint failed.",
        why: "Finish publishes only changes whose checks pass.",
        primary: { id: "solve-with-agent", label: "Fix with helper", primary: true, localOnly: true },
        alternatives: [{ id: "finish-again", label: "Run checks again", primary: false, place: "step" }],
        more: [{ id: "keep", label: "Keep worktree", primary: false }],
        chip: { who: "you", state: "checks failed", primary: "Fix with helper" },
      },
    }
    const { container, rerender } = render(<SessionActionsPane session={session([cardSection])} sessions={store} visible ports={{ ...ports, press }} />)
    expect(container.querySelector('[data-wt-card="checks-failed"]')).not.toBeNull()
    expect(container.querySelectorAll(".session-actions__card-steps li")).toHaveLength(2)
    expect(container.textContent).not.toContain("sent, Jamat works on it")

    const retry = screen.getByRole("button", { name: "Run checks again" })
    await act(async () => { fireEvent.click(retry) })
    expect(press).toHaveBeenCalledTimes(1)
    // Spinner stays active and sibling buttons disabled while card.state is still checks-failed.
    expect(retry.getAttribute("aria-busy")).toBe("true")
    expect(screen.getByRole("button", { name: "Fix with helper" })).toBeDisabled()

    // Once card.state moves to checking, spinner clears and the new card renders.
    const checkingSection: SessionWorkflowInfo = {
      ...cardSection,
      card: {
        state: "checking",
        who: "jamat",
        title: "Running checks",
        happened: "Running check lint (1 of 1).",
        why: "Finish opens review once checks pass.",
        primary: null,
        alternatives: [],
        more: [],
        chip: { who: "jamat", state: "checking" },
      },
    }
    rerender(<SessionActionsPane session={session([checkingSection])} sessions={store} visible ports={{ ...ports, press }} />)
    expect(container.querySelector('[data-wt-card="checking"]')).not.toBeNull()
    expect(container.querySelector(".state-card__spinner")).toBeNull()

    // Refusal clears spinner immediately and renders inline alert.
    const refusingPress = vi.fn<WorkflowPorts["press"]>(async () => ({ kind: "refused", sentence: "Worktree busy" }))
    rerender(<SessionActionsPane session={session([cardSection])} sessions={store} visible ports={{ ...ports, press: refusingPress }} />)
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Run checks again" })) })
    expect(screen.getByRole("alert")).toHaveTextContent("Worktree busy")
    expect(screen.getByRole("button", { name: "Run checks again" })).toBeEnabled()
  })

  it("shows the steps under the card in every state, so the running step's progress shows without a press", () =>
  {
    const finishing = (state: "review:ready" | "publishing"): SessionWorkflowInfo => ({
      ...section("Finish", true),
      rounds: [{ title: "Finish", steps: [
        { key: "1:commit", title: "Commit", detail: "", state: state === "publishing" ? "done" : "pending", startedAt: 1, endedAt: 2, target: { kind: "none" } },
        { key: "1:remove", title: "Remove the worktree", detail: "", state: state === "publishing" ? "running" : "pending", startedAt: 2, endedAt: null, target: { kind: "none" } },
      ] }],
      actions: [],
      card: { state, who: state === "publishing" ? "jamat" : "you", title: state, happened: "", why: "", primary: null, alternatives: [], more: [],
        chip: { who: null, state } },
    })
    const { rerender } = render(<SessionActionsPane session={session([finishing("review:ready")])} sessions={store} visible ports={ports} />)
    expect(screen.getByText("Remove the worktree")).toBeTruthy()
    expect(screen.queryByRole("button", { name: /steps/ })).toBeNull()

    rerender(<SessionActionsPane session={session([finishing("publishing")])} sessions={store} visible ports={ports} />)
    expect(screen.getByText("Commit")).toBeTruthy()
    expect(screen.getByText("Remove the worktree")).toBeTruthy()
  })

  it("renders publish split face, disabled unavailable ending with reason, stale Reload review, and Ctrl+Enter agreement (U14, V34c)", async () =>
  {
    const f = reviewFixture({
      identity: { worktree: "312", attempt: "2", base: 2704, fingerprint: "fp", repositories: [] },
      stale: true,
    })
    f.workflow.actions = [
      { id: "finish-again", label: "Publish and remove worktree", primary: true, place: "step", requiresCommit: true, ending: "remove" },
      { id: "finish-again", label: "Publish, continue in main copy", primary: false, place: "step", requiresCommit: true, ending: "continue",
        disabledReason: "Main copy has local changes" },
      { id: "finish-again", label: "Publish, keep worktree", primary: false, place: "step", requiresCommit: true, ending: "keep", keepWorktree: true },
    ]
    const press = vi.fn<WorkflowPorts["press"]>(() => Promise.resolve({ kind: "done" }))
    render(<SessionActionsPane session={session([f.workflow])} sessions={store} visible ports={{ ...ports, press }} />)
    await screen.findByText("Worktree 312, attempt 2, base r2704, 2 files")

    // Stale draft disables the split button face and offers Reload review.
    expect(screen.getByRole("button", { name: "Publish and remove worktree" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Reload review" })).toBeEnabled()

    // Open split menu: unavailable Continue in main copy is disabled with its reason.
    fireEvent.click(screen.getByRole("button", { name: "More publish options" }))
    const disabledContinue = screen.getByRole("menuitem", { name: /Publish, continue in main copy/ })
    expect(disabledContinue).toBeDisabled()
    expect(disabledContinue.textContent).toContain("Main copy has local changes")

    // Reloading a fresh (non-stale) draft enables the face and Ctrl+Enter sends ending: 'remove' (V34c).
    f.changeDraft({ stale: undefined })
    fireEvent.click(screen.getByRole("button", { name: "Reload review" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Publish and remove worktree" })).toBeEnabled())
    fireEvent.keyDown(screen.getByRole("region", { name: "Review and publish" }), { key: "Enter", ctrlKey: true })
    await waitFor(() => expect(press).toHaveBeenCalledTimes(1))
    expect(press).toHaveBeenCalledWith(expect.objectContaining({ ending: "remove" }), { ending: "remove" }, expect.anything())
  })
})
