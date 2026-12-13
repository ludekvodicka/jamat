import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AgentTaskEvent, AgentTaskInfo } from "../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import { AgentTaskPane } from "./agentTaskPane"
import { AgentTaskPaneStore, type AgentTaskPanePorts } from "./agentTaskPaneStore"

function infoOf(overrides: Partial<AgentTaskInfo> = {}): AgentTaskInfo
{
  return {
    taskId: "t1", kind: "git-merge-resolver", title: "Resolve merge feature", parentSessionId: "s-1", agentId: "claude", accountId: "main",
    model: "claude-opus-5", effort: "high", cwd: "C:\\work", state: "waiting-person", nativeSessionId: "native-1", cliVersion: "2.1.337",
    createdAt: 1, updatedAt: 2, endedAt: null, decisions: [], outcome: null,
    pending: [
      { kind: "permission", requestId: "p1", at: 2, tool: "Bash", summary: "svn status" },
      { kind: "question", requestId: "q1", at: 2, text: "Keep mine or theirs?" },
    ],
    actions: ["answer", "permission", "cancel", "open-in-terminal"],
    ...overrides,
  }
}

class FakePorts
{
  readonly calls: { operation: string; body: unknown }[] = []
  info: AgentTaskInfo
  events: AgentTaskEvent[]
  /** What Open in terminal answers instead of a terminal's session. */
  refusal: { ok: false; error: { code: "operation-failed"; detail: string } } | null = null
  private changed: (() => void) | null = null

  constructor(info: AgentTaskInfo, events: AgentTaskEvent[] = [])
  {
    this.info = info
    this.events = events
  }

  ports(): AgentTaskPanePorts
  {
    const done = { ok: true as const, value: { ok: true as const, value: { state: "running" as const } } }
    return {
      read: async (request) =>
      {
        this.calls.push({ operation: "read", body: request })
        return { ok: true, value: { ok: true, value: { info: this.info, events: this.events.filter((event) => event.seq > request.afterSeq) } } }
      },
      answer: async (request) => { this.calls.push({ operation: "answer", body: request }); return done },
      permission: async (request) => { this.calls.push({ operation: "permission", body: request }); return done },
      cancel: async (request) => { this.calls.push({ operation: "cancel", body: request }); return done },
      openInTerminal: async (request) =>
      {
        this.calls.push({ operation: "openInTerminal", body: request })
        return this.refusal === null ? { ok: true, value: { ok: true, value: { sessionId: "t1" } } } : { ok: true, value: this.refusal }
      },
      continue: async (request) => { this.calls.push({ operation: "continue", body: request }); return done },
      override: async (request) => { this.calls.push({ operation: "override", body: request }); return { ok: true, value: { ok: true, value: { decisionId: request.decisionId } } } },
      subscribe: (changed) => { this.changed = changed; return () => { this.changed = null } },
      reportError: () => undefined,
    }
  }

  push(): void
  {
    this.changed?.()
  }
}

describe("app-client-ui/renderer/agentTasks/agentTaskPane", () =>
{
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it("allows a permission by its request id and sends an answer only once it has text", async () =>
  {
    const fake = new FakePorts(infoOf())
    render(<AgentTaskPane taskId="t1" title="Resolve merge feature" visible={false} ports={fake.ports()} />)
    expect(await screen.findByText("Resolve merge feature")).toBeTruthy()
    expect(screen.getByText("claude · claude-opus-5 · high · waiting-person")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Allow" }))
    await waitFor(() => expect(fake.calls.filter((call) => call.operation === "permission"))
      .toEqual([{ operation: "permission", body: { taskId: "t1", requestId: "p1", allow: true } }]))

    const send = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.change(screen.getByRole("textbox", { name: "Answer" }), { target: { value: "   " } })
    expect(send.disabled).toBe(true)
    fireEvent.change(screen.getByRole("textbox", { name: "Answer" }), { target: { value: "Keep mine" } })
    expect(send.disabled).toBe(false)
    fireEvent.click(send)
    await waitFor(() => expect(fake.calls.filter((call) => call.operation === "answer"))
      .toEqual([{ operation: "answer", body: { taskId: "t1", requestId: "q1", text: "Keep mine" } }]))
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(fake.calls.some((call) => call.operation === "cancel")).toBe(true))
  })

  it("offers no Cancel when the actions leave it out, and shows the result fields and folded thinking", async () =>
  {
    const fake = new FakePorts(infoOf({ state: "completed", endedAt: 3, pending: [], actions: ["open-in-terminal"],
      outcome: { kind: "completed", result: { summary: "Merged both sides", files: 2 } } }), [
      { seq: 1, at: 1, kind: "thinking", text: "Look at the conflict first" },
      { seq: 2, at: 2, kind: "text", text: "Both sides kept" },
    ])
    render(<AgentTaskPane taskId="t1" title="Resolve merge feature" visible={false} ports={fake.ports()} />)
    expect(await screen.findByText("Merged both sides")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull()
    expect(screen.getByText("2")).toBeTruthy()
    expect(screen.getByText("Both sides kept")).toBeTruthy()
    const thinking = screen.getByText("Look at the conflict first").closest("details") as HTMLDetailsElement
    expect(thinking.open).toBe(false)
  })

  it("offers Open in terminal and Continue exactly as the actions name them, and says a refusal in the pane", async () =>
  {
    const fake = new FakePorts(infoOf({ state: "interrupted", endedAt: 3, pending: [], actions: ["open-in-terminal", "continue"],
      outcome: { kind: "interrupted" } }))
    render(<AgentTaskPane taskId="t1" title="Resolve merge feature" visible={false} ports={fake.ports()} />)
    fireEvent.click(await screen.findByRole("button", { name: "Continue" }))
    await waitFor(() => expect(fake.calls.filter((call) => call.operation === "continue")).toEqual([{ operation: "continue", body: { taskId: "t1" } }]))
    fake.refusal = { ok: false, error: { code: "operation-failed", detail: "The terminal could not start: account not found" } }
    fireEvent.click(screen.getByRole("button", { name: "Open in terminal" }))
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "The terminal could not start: account not found")
    expect(fake.calls.filter((call) => call.operation === "openInTerminal")).toEqual([{ operation: "openInTerminal", body: { taskId: "t1" } }])
    cleanup()

    const running = new FakePorts(infoOf({ pending: [], actions: ["cancel"] }))
    render(<AgentTaskPane taskId="t1" title="Resolve merge feature" visible={false} ports={running.ports()} />)
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull()
  })

  it("reads only the events after the last one it holds when the task changes", async () =>
  {
    const fake = new FakePorts(infoOf({ pending: [] }), [{ seq: 1, at: 1, kind: "text", text: "First" }])
    render(<AgentTaskPane taskId="t1" title="Resolve merge feature" visible={false} ports={fake.ports()} />)
    expect(await screen.findByText("First")).toBeTruthy()
    fake.events.push({ seq: 2, at: 2, kind: "text", text: "Second" })
    fake.push()
    expect(await screen.findByText("Second")).toBeTruthy()
    expect(fake.calls.filter((call) => call.operation === "read").map((call) => (call.body as { afterSeq: number }).afterSeq)).toEqual([0, 1])
  })

  it("sends a peer's pane through the gateway's channels, offering each action only with the peer's grant and never Continue or Override (U23)", async () =>
  {
    const sent: [string, string, unknown][] = []
    const done = (channel: string) => (endpointId: string, body: unknown) =>
    {
      sent.push([channel, endpointId, body])
      return Promise.resolve({ ok: true, value: { ok: true, value: channel === "open" ? { sessionId: "t1" } : { state: "running" } } })
    }
    const decisions: AgentTaskInfo["decisions"] = [{ decisionId: "d1", subject: "src/a.ts", choice: "merged", reason: "Both kept",
      overrideOptions: [{ option: "mine", label: "Keep mine" }], overrides: [] }]
    let info = infoOf({ decisions, actions: ["answer", "permission", "cancel", "open-in-terminal", "override"] })
    vi.stubGlobal("appClient", { remote: {
      readAgentTask: (endpointId: string, body: unknown) => { sent.push(["read", endpointId, body]); return Promise.resolve({ ok: true, value: { ok: true, value: { info, events: [] } } }) },
      answerAgentTask: done("answer"), permitAgentTask: done("permission"), cancelAgentTask: done("cancel"), openAgentTaskInTerminal: done("open"),
    } })
    const shown: [string, string][] = []
    const granted = AgentTaskPaneStore.peerPorts("endpoint-a", ["agentTasks.list", "agentTasks.read", "agentTasks.answer", "agentTasks.permission",
      "agentTasks.cancel", "agentTasks.openInTerminal"], () => () => undefined)
    render(<AgentTaskPane taskId="t1" title="Resolve merge feature" visible={false} ports={{ ...granted, showTerminal: (sessionId, title) => shown.push([sessionId, title]) }} />)
    fireEvent.click(await screen.findByRole("button", { name: "Allow" }))
    await waitFor(() => expect(sent.filter(([channel]) => channel === "permission")).toEqual([["permission", "endpoint-a", { taskId: "t1", requestId: "p1", allow: true }]]))
    expect(screen.queryByRole("button", { name: "Keep mine" })).toBeNull()
    expect(screen.queryByText(/No side to choose here/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Open in terminal" }))
    await waitFor(() => expect(shown).toEqual([["t1", "Resolve merge feature"]]))
    expect(sent.filter(([channel]) => channel === "open")).toEqual([["open", "endpoint-a", { taskId: "t1" }]])
    cleanup()

    info = infoOf({ state: "interrupted", endedAt: 3, pending: [], actions: ["open-in-terminal", "continue"], outcome: { kind: "interrupted" } })
    const readOnly = AgentTaskPaneStore.peerPorts("endpoint-a", ["agentTasks.list", "agentTasks.read"], () => () => undefined)
    render(<AgentTaskPane taskId="t1" title="Resolve merge feature" visible={false} ports={readOnly} />)
    expect(await screen.findByText("Interrupted")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Open in terminal" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull()
    cleanup()

    info = infoOf()
    render(<AgentTaskPane taskId="t1" title="Resolve merge feature" visible={false} ports={readOnly} />)
    expect(await screen.findByText("Keep mine or theirs?")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull()
    expect(screen.queryByRole("textbox", { name: "Answer" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull()
  })

  it("lists each decision with its reason and offers the options it names while the library offers Override (U20)", async () =>
  {
    const decisions: AgentTaskInfo["decisions"] = [
      { decisionId: "d1", subject: "src/catalog.ts", choice: "merged", reason: "Both sides kept the new field",
        overrideOptions: [{ option: "mine", label: "Keep mine" }, { option: "incoming", label: "Take incoming" }], overrides: [] },
      { decisionId: "d2", subject: ".aidocs/engines", choice: "keep-both", reason: "Both trails stay", overrideOptions: [], overrides: [] },
    ]
    const fake = new FakePorts(infoOf({ kind: "svn-merger", state: "completed", endedAt: 3, pending: [], decisions, actions: ["open-in-terminal", "override"],
      outcome: { kind: "completed", result: { summary: "Merged" } } }))
    render(<AgentTaskPane taskId="t1" title="Merge conflicts" visible={false} ports={fake.ports()} />)
    const list = await screen.findByRole("list", { name: "Decisions" })
    expect(list.textContent).toContain("src/catalog.ts")
    expect(list.textContent).toContain("Both sides kept the new field")
    expect(screen.getByText("No side to choose here; change it with Open in terminal")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "Keep mine" }))
    await waitFor(() => expect(fake.calls.filter((call) => call.operation === "override"))
      .toEqual([{ operation: "override", body: { taskId: "t1", decisionId: "d1", option: "mine" } }]))
    cleanup()

    const overridden = new FakePorts(infoOf({ kind: "svn-merger", state: "completed", endedAt: 3, pending: [], actions: [],
      decisions: [{ ...decisions[0], overrides: [{ option: "mine", by: "window", at: 4 }] }] }))
    render(<AgentTaskPane taskId="t1" title="Merge conflicts" visible={false} ports={overridden.ports()} />)
    expect(await screen.findByText("Overridden by window: Keep mine")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Keep mine" })).toBeNull()
  })
})
