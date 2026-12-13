import { expect, it, vi } from "vitest"

import { WorkflowPortsOf } from "./workflowPorts"

// UA1-J12-3: an approval whose answer the channel lost kept "Committing" beside a bare timeout.
it("names an approval the channel left unanswered by what the source proved before the connection was lost", () =>
{
  const lost = (accepted: boolean) => ({ ok: false as const, error: "Remote session view request timed out", channelLost: { computer: "Peer PC", accepted } })
  expect(WorkflowPortsOf.reviewResult(lost(true))).toEqual({ kind: "refused",
    sentence: "The source accepted the approval; the outcome is unknown until the connection to Peer PC returns." })
  expect(WorkflowPortsOf.reviewResult(lost(false))).toEqual({ kind: "refused",
    sentence: "No answer from Peer PC: the connection is lost, so whether the source accepted the approval is unknown until it returns." })
  expect(WorkflowPortsOf.reviewResult({ ok: false, error: "Shared Finish approval is unsupported by this peer" }))
    .toEqual({ kind: "refused", sentence: "Shared Finish approval is unsupported by this peer" })
})

// The worker-lost wait named Resume and offered no such press (UA1-J14R-3): Resume worker is the row's
// Resume session, the reopen and then the reattach of every panel that holds the session.
it("resumes the worker as the Resume session of the row does, and names a refused reopen", async () =>
{
  const call = vi.fn((operation: string, body: unknown) => Promise.resolve({ ok: true as const, value: { ok: true as const, value: { operation, body } } }))
  const publishTerminalRestarted = vi.fn(() => Promise.resolve({ ok: true as const, value: undefined }))
  Object.defineProperty(window, "appClient", { configurable: true, value: { control: { call }, tabs: { publishTerminalRestarted } } })
  const action = { id: "resume-worker" as const, label: "Resume worker", primary: true, command: { operation: "sessions.reopen" as const, body: {} } }
  expect(await WorkflowPortsOf.press("w1", action, {})).toEqual({ kind: "done" })
  expect(call).toHaveBeenCalledWith("sessions.reopen", { session: { kind: "sessionId", sessionId: "w1" } })
  expect(publishTerminalRestarted).toHaveBeenCalledWith("w1")
  call.mockImplementationOnce(() => Promise.resolve(({ ok: true as const, value: { ok: false as const, error: { code: "invalid-spec", detail: "cannot be reopened",
    data: { sourceCode: "invalid-spec" } } } }) as never))
  publishTerminalRestarted.mockClear()
  expect(await WorkflowPortsOf.press("w1", action, {})).toMatchObject({ kind: "refused", sentence: expect.stringContaining("cannot be reopened") as unknown })
  expect(publishTerminalRestarted).not.toHaveBeenCalled()
})


// D8: an agent step and Open merger name a run that is an agent task or a session; `agentTasks.openRun` opens either.
it("opens an agent step and the merger through agentTasks.openRun, and a review run as its session tab", async () =>
{
  const call = vi.fn((_operation: string, _body: unknown) => Promise.resolve({ ok: true as const, value: { ok: true as const, value: { panelId: "p1" } } }))
  Object.defineProperty(window, "appClient", { configurable: true, value: { control: { call } } })
  const reports: (string | null)[] = []
  WorkflowPortsOf.openStep("w1", { kind: "agent", runId: "task-1" }, "Resolve the conflicts", (sentence) => reports.push(sentence))
  WorkflowPortsOf.openStep("w1", { kind: "commit", runId: "review-1" }, "Review", (sentence) => reports.push(sentence))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(call).toHaveBeenNthCalledWith(1, "agentTasks.openRun", { taskId: "task-1" })
  expect(call).toHaveBeenNthCalledWith(2, "tabs.open", { session: { kind: "sessionId", sessionId: "review-1" } })
  expect(reports).toEqual([null, null])
  const merger = { id: "open-merger" as const, label: "Open merger", primary: false, runId: "merger-1" }
  expect(await WorkflowPortsOf.press("w1", merger, {})).toEqual({ kind: "done" })
  expect(call).toHaveBeenLastCalledWith("agentTasks.openRun", { taskId: "merger-1" })
})

// V27: Stop agent of a resolver task cancels the task; a run no task has is stopped as the session it is.
it("cancels an agent task on Stop agent, and stops the session when no live task has the id", async () =>
{
  const refusal = (code: string) => ({ ok: true as const, value: { ok: false as const, error: { code: code === "not-live" ? "conflict" : code, detail: `refused ${code}`,
    data: { sourceCode: code } } } })
  const call = vi.fn((_operation: string, _body: unknown) => Promise.resolve({ ok: true as const, value: { ok: true as const, value: { state: "cancelled" } } }) as Promise<unknown>)
  Object.defineProperty(window, "appClient", { configurable: true, value: { control: { call } } })
  const stop = { id: "stop-agent" as const, label: "Stop agent", primary: false, runId: "resolve-1",
    command: { operation: "sessions.finalize" as const, sessionId: "resolve-1", body: { expect: "stop" as const } } }
  expect(await WorkflowPortsOf.press("w1", stop, {})).toEqual({ kind: "done" })
  expect(call.mock.calls).toEqual([["agentTasks.cancel", { taskId: "resolve-1" }]])
  for (const code of ["not-found", "not-live"])
  {
    call.mockClear()
    call.mockImplementationOnce(() => Promise.resolve(refusal(code)))
    expect(await WorkflowPortsOf.press("w1", stop, {})).toEqual({ kind: "done" })
    expect(call.mock.calls.map((entry) => entry[0])).toEqual(["agentTasks.cancel", "sessions.finalize"])
    expect(call).toHaveBeenLastCalledWith("sessions.finalize", { session: { kind: "sessionId", sessionId: "resolve-1" }, expect: "stop" })
  }
  call.mockClear()
  call.mockImplementationOnce(() => Promise.resolve(refusal("unsupported")))
  expect(await WorkflowPortsOf.press("w1", stop, {})).toEqual({ kind: "refused", sentence: "Stop agent failed: refused unsupported" })
  expect(call).toHaveBeenCalledTimes(1)
})
