import { afterEach, describe, expect, it, vi } from "vitest"
import type { SessionsSnapshot } from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { AppControl } from "../ipc/appControl"
import { SessionsFixtures } from "../sessions/fixtures/sessionsFixtures"
import { SessionOperations } from "./sessionOperations"

function storeOf(snapshot: SessionsSnapshot): { current: () => { snapshot: SessionsSnapshot; error: null } }
{
  return { current: () => ({ snapshot, error: null }) }
}

function stubClient(confirmed: boolean): { confirm: ReturnType<typeof vi.fn>; published: string[] }
{
  const published: string[] = []
  const confirm = vi.fn(() => Promise.resolve({ ok: true as const, value: confirmed }))
  vi.stubGlobal("appClient", {
    dialog: { confirm },
    tabs: { publishTerminalRestarted: (sessionId: string) =>
    {
      published.push(sessionId)
      return Promise.resolve({ ok: true as const, value: undefined })
    } },
  })
  return { confirm, published }
}

describe("SessionOperations.restartAgentSessions", () =>
{
  afterEach(() =>
  {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("reaches only live sessions of the agent that admit a restart", () =>
  {
    const snapshot = SessionsFixtures.mixed()
    expect(SessionOperations.restartableOf(snapshot, "codex").map((session) => session.sessionId)).toEqual(["s-waiting"])
    expect(SessionOperations.restartableOf(snapshot, "claude").map((session) => session.sessionId)).toEqual(["s-working"])
    expect(SessionOperations.restartableOf(snapshot, "antigravity")).toEqual([])
    expect(SessionOperations.restartableOf(null, "codex")).toEqual([])
  })

  it("asks with the working sessions named, then restarts each and reattaches its panels", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const { confirm, published } = stubClient(true)
    const restart = vi.spyOn(AppControl, "sessionsDone").mockResolvedValue({ ok: true, value: { ok: true, value: undefined } })
    await SessionOperations.restartAgentSessions(storeOf(snapshot), "claude", "Claude")
    const working = snapshot.sessions.find((session) => session.sessionId === "s-working")!
    expect(confirm).toHaveBeenCalledExactlyOnceWith("Restart all Claude sessions?",
      SessionOperations.restartAllTextOf(1, "Claude", [working.tabTitle]))
    expect(restart).toHaveBeenCalledExactlyOnceWith("sessions.restart", { session: { kind: "sessionId", sessionId: "s-working" } })
    expect(published).toEqual(["s-working"])
  })

  it("restarts nothing when the question is declined", async () =>
  {
    stubClient(false)
    const restart = vi.spyOn(AppControl, "sessionsDone")
    await SessionOperations.restartAgentSessions(storeOf(SessionsFixtures.mixed()), "codex", "Codex")
    expect(restart).not.toHaveBeenCalled()
  })

  it("skips a session that ended while the question was open", async () =>
  {
    let snapshot = SessionsFixtures.mixed()
    const { confirm } = stubClient(true)
    confirm.mockImplementationOnce(() =>
    {
      snapshot = { ...snapshot, sessions: snapshot.sessions.map((session) =>
        session.sessionId === "s-waiting" ? { ...session, life: "ended" as const } : session) }
      return Promise.resolve({ ok: true as const, value: true })
    })
    const restart = vi.spyOn(AppControl, "sessionsDone")
    await SessionOperations.restartAgentSessions({ current: () => ({ snapshot, error: null }) }, "codex", "Codex")
    expect(restart).not.toHaveBeenCalled()
  })
})
