import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type {
  HostPresence,
  HostStatusInfo,
  HostStopWarnings,
  SessionsOpResult,
  SessionsSnapshot,
} from "../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type { IpcResult } from "../../shared/appClientUiIpc"
import { SnapshotStore, type SnapshotStorePorts } from "../ipc/snapshotStore"
import { SessionsFixtures } from "../sessions/fixtures/sessionsFixtures"
import { type HostStatusPorts, HostStatusItem, HostStatusReading, HostStopConfirmation } from "./hostStatusItem"

describe("app-client-ui/renderer/statusBar/hostStatusItem", () =>
{
  /** A snapshot of `null` is a read that never answers, which is the item's first second of life. */
  class Ports implements HostStatusPorts, SnapshotStorePorts<SessionsSnapshot>
  {
    readonly errors: string[] = []
    reads = 0
    starts = 0
    restarts: string[] = []
    stops: string[] = []
    confirmations: number[] = []
    stopConfirmations: number[] = []
    stopAgentNames: string[][] = []
    confirmed = true
    answer: IpcResult<SessionsOpResult<HostStopWarnings>> = { ok: true, value: { ok: true, value: { warnings: [] } } }

        private readonly snapshot: SessionsSnapshot | null
    private readonly readError: string | null
constructor(
      snapshot: SessionsSnapshot | null,
      readError: string | null = null,
    )
    {
      this.snapshot = snapshot
      this.readError = readError
    }

    read(): Promise<IpcResult<SessionsSnapshot>>
    {
      this.reads += 1
      if (this.readError !== null)
        return Promise.resolve({ ok: false, error: this.readError })
      if (this.snapshot === null)
        return new Promise<IpcResult<SessionsSnapshot>>(() => undefined)
      return Promise.resolve({ ok: true, value: this.snapshot })
    }

    subscribe(): () => void
    {
      return () => undefined
    }

    reportError(message: string): void
    {
      this.errors.push(message)
    }

    startHost(): Promise<IpcResult<SessionsOpResult>>
    {
      this.starts += 1
      const answer = this.answer
      return Promise.resolve(answer.ok && answer.value.ok ? { ok: true, value: { ok: true, value: undefined } } : answer as IpcResult<SessionsOpResult>)
    }

    confirmHostRestart(liveCount: number): Promise<IpcResult<boolean>>
    {
      this.confirmations.push(liveCount)
      return Promise.resolve({ ok: true, value: this.confirmed })
    }

    restartHost(hostInstanceId: string): Promise<IpcResult<SessionsOpResult<HostStopWarnings>>>
    {
      this.restarts.push(hostInstanceId)
      return Promise.resolve(this.answer)
    }

    confirmHostStop(liveCount: number, workingAgents: readonly string[] = []): Promise<IpcResult<boolean>>
    {
      this.stopConfirmations.push(liveCount)
      this.stopAgentNames.push([...workingAgents])
      return Promise.resolve({ ok: true, value: this.confirmed })
    }

    stopHost(hostInstanceId: string): Promise<IpcResult<SessionsOpResult<HostStopWarnings>>>
    {
      this.stops.push(hostInstanceId)
      return Promise.resolve(this.answer)
    }
  }

  function withPresence(presence: HostPresence): SessionsSnapshot
  {
    const snapshot = SessionsFixtures.mixed()
    return { ...snapshot, host: { ...snapshot.host, presence } }
  }

  function startButton(container: HTMLElement): HTMLElement
  {
    const found = container.querySelector(".jamat-host-status__start")
    if (!(found instanceof HTMLElement))
      throw new Error(`The item drew no Start button: ${container.textContent}`)
    return found
  }

  const stops: (() => void)[] = []

  function mount(ports: Ports)
  {
    const snapshotStore = new SnapshotStore<SessionsSnapshot>("The sessions snapshot", ports)
    stops.push(snapshotStore.start())
    return render(<HostStatusItem ports={ports} snapshotStore={snapshotStore} />)
  }

  afterEach(() =>
  {
    cleanup()
    for (const stop of stops.splice(0))
      stop()
    vi.useRealTimers()
  })

  /*
   * The store hands back a fresh object per revision, and a revision moves whenever anything about
   * any session does - several times a second while an agent works, in every open window. What this
   * item draws is three fields that almost never move, so it is derived once per CHANGE.
   */
  it("derives its line once for a burst of revisions that do not touch the Host", async () =>
  {
    const base = SessionsFixtures.mixed()
    let revision = base.revision
    // A fresh document per read, with a moved revision and an untouched Host - which is what an
    // agent working produces: several a second, in every open window.
    const ports = new (class extends Ports
    {
      read(): Promise<IpcResult<SessionsSnapshot>>
      {
        revision += 1
        return Promise.resolve({ ok: true, value: { ...base, revision } })
      }
    })(base)
    const snapshotStore = new SnapshotStore<SessionsSnapshot>("The sessions snapshot", ports)
    stops.push(snapshotStore.start())
    const view = render(<HostStatusItem ports={ports} snapshotStore={snapshotStore} />)
    await waitFor(() => expect(view.container.textContent).toContain("4 live"))
    const derive = vi.spyOn(HostStatusReading, "of")

    for (let step = 0; step < 10; step += 1)
      await act(async () => { snapshotStore.refresh(); await Promise.resolve() })

    expect(revision).toBeGreaterThan(base.revision + 5)
    expect(view.container.textContent).toContain("4 live")
    expect(derive).not.toHaveBeenCalled()
    derive.mockRestore()
  })

  it("says nothing about a Host it has not read yet", () =>
  {
    const { container } = mount(new Ports(null))

    expect(container.textContent).toBe("Host …")
    expect(container.querySelector(".jamat-host-status__start")).toBeNull()
  })

  it("reads out the version and the live count of a running Host", async () =>
  {
    const { container } = mount(new Ports(SessionsFixtures.mixed()))

    await waitFor(() => expect(container.textContent).toBe("Host v2026.08.04.09.30 · 4 live"))
  })

  it("shows the memory lines as the tooltip of a running Host, unmarked while nothing is suspicious", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const memory = {
      lines: ["Memory 812 MB (heap 120 MB), up 2 d 4 h", "Growth: 6 h +40 MB · 12 h +85 MB · 24 h +160 MB"],
      warning: null,
      suffix: null,
    }
    const { container } = mount(new Ports({ ...snapshot, host: { ...snapshot.host, memory } }))

    await waitFor(() => expect(container.textContent).toBe("Host v2026.08.04.09.30 · 4 live"))
    const item = container.querySelector(".jamat-host-status")
    expect(item?.getAttribute("title")).toBe(memory.lines.join("\n"))
    expect(item?.classList.contains("jamat-host-status--warning")).toBe(false)
  })

  it("marks a running Host whose memory grew like a leak, with the suffix the library composed", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const memory = {
      lines: ["Memory 900 MB (heap 120 MB), up 2 d 4 h", "Warning: Host memory grew 420 MB in 24 h"],
      warning: "Host memory grew 420 MB in 24 h",
      suffix: " · memory ↑",
    }
    const { container } = mount(new Ports({ ...snapshot, host: { ...snapshot.host, memory } }))

    await waitFor(() => expect(container.textContent).toBe("Host v2026.08.04.09.30 · 4 live · memory ↑"))
    const item = container.querySelector(".jamat-host-status")
    expect(item?.classList.contains("jamat-host-status--warning")).toBe(true)
    expect(item?.getAttribute("title")).toContain("Warning: Host memory grew 420 MB in 24 h")
  })

  it("carries no tooltip for a Host without a memory reading", async () =>
  {
    const { container } = mount(new Ports(SessionsFixtures.mixed()))

    await waitFor(() => expect(container.textContent).toBe("Host v2026.08.04.09.30 · 4 live"))
    expect(container.querySelector(".jamat-host-status")?.hasAttribute("title")).toBe(false)
  })

  it("offers Restart apphost on right click and restarts the confirmed Host", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const ports = new Ports(snapshot)
    const view = mount(ports)
    const item = await view.findByText("Host v2026.08.04.09.30 · 4 live")
    fireEvent.contextMenu(item, { clientX: 10, clientY: 700 })
    fireEvent.click(view.getByRole("menuitem", { name: "Restart apphost" }))
    await waitFor(() => expect(ports.restarts).toEqual([snapshot.host.hostInstanceId]))
    expect(ports.confirmations).toEqual([4])
    expect(view.queryByRole("menu")).toBeNull()
  })

  it("leaves the Host running when restart confirmation is cancelled", async () =>
  {
    const ports = new Ports(SessionsFixtures.mixed())
    ports.confirmed = false
    const view = mount(ports)
    fireEvent.contextMenu(await view.findByText("Host v2026.08.04.09.30 · 4 live"))
    fireEvent.click(view.getByRole("menuitem", { name: "Restart apphost" }))
    await waitFor(() => expect(ports.confirmations).toEqual([4]))
    expect(ports.restarts).toEqual([])
  })

  it("reports a failed restart", async () =>
  {
    const ports = new Ports(SessionsFixtures.mixed())
    ports.answer = { ok: true, value: { ok: false, code: "no-lease", detail: "Controller lease expired" } }
    const view = mount(ports)
    fireEvent.contextMenu(await view.findByText("Host v2026.08.04.09.30 · 4 live"))
    fireEvent.click(view.getByRole("menuitem", { name: "Restart apphost" }))
    await waitFor(() => expect(ports.errors).toEqual(["The Host could not be restarted: no-lease: Controller lease expired"]))
    expect(view.getByRole("alert").textContent).toContain(ports.errors[0])
  })

  it("shows every restart blocker until dismissed and clears it on a successful retry", async () =>
  {
    const ports = new Ports(SessionsFixtures.mixed())
    const detail = "Host restart was cancelled. Resolve these sessions first:\nFirst: missing identity\nSecond: missing identity"
    ports.answer = { ok: true, value: { ok: false, code: "invalid-spec", detail } }
    const view = mount(ports)
    const item = await view.findByText("Host v2026.08.04.09.30 · 4 live")
    const restart = (): void =>
    {
      fireEvent.contextMenu(item)
      fireEvent.click(view.getByRole("menuitem", { name: "Restart apphost" }))
    }
    restart()
    expect((await view.findByRole("alert")).textContent).toContain(detail)
    expect(item.textContent).toBe("Host v2026.08.04.09.30 · 4 live")
    fireEvent.click(view.getByRole("button", { name: "Dismiss" }))
    expect(view.queryByRole("alert")).toBeNull()
    restart()
    await view.findByRole("alert")
    ports.answer = { ok: true, value: { ok: true, value: { warnings: [] } } }
    restart()
    await waitFor(() => expect(ports.restarts).toHaveLength(3))
    expect(view.queryByRole("alert")).toBeNull()
  })

  // A refused instance's surviving descendants outlive the old Host; a clean-looking restart hid them (UA1-J10-6).
  it("says what the old Host could not stop after a restart that otherwise worked", async () =>
  {
    const ports = new Ports(SessionsFixtures.mixed())
    ports.answer = { ok: true, value: { ok: true, value: { warnings: ["run-1: descendant 88824 survived"] } } }
    const view = mount(ports)
    fireEvent.contextMenu(await view.findByText("Host v2026.08.04.09.30 · 4 live"))
    fireEvent.click(view.getByRole("menuitem", { name: "Restart apphost" }))
    expect((await view.findByRole("alert")).textContent)
      .toContain("The Host was restarted, but it could not stop everything: run-1: descendant 88824 survived")
  })

  it("displays confirmation and transport failures", async () =>
  {
    const ports = new Ports(SessionsFixtures.mixed())
    const confirmation = vi.spyOn(ports, "confirmHostRestart").mockResolvedValue({ ok: false, error: "dialog unavailable" })
    const view = mount(ports)
    const item = await view.findByText("Host v2026.08.04.09.30 · 4 live")
    fireEvent.contextMenu(item)
    fireEvent.click(view.getByRole("menuitem", { name: "Restart apphost" }))
    expect((await view.findByRole("alert")).textContent).toContain("dialog unavailable")
    expect(ports.restarts).toEqual([])
    confirmation.mockRestore()
    vi.spyOn(ports, "restartHost").mockRejectedValue(new Error("connection lost"))
    fireEvent.contextMenu(item)
    fireEvent.click(view.getByRole("menuitem", { name: "Restart apphost" }))
    await waitFor(() => expect(view.getByRole("alert").textContent).toContain("connection lost"))
  })

  it("offers Stop apphost on right click and stops the confirmed Host", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    snapshot.host.workingAgents = ["Claude worker", "Codex worker"]
    const ports = new Ports(snapshot)
    const view = mount(ports)
    fireEvent.contextMenu(await view.findByText("Host v2026.08.04.09.30 · 4 live"))
    fireEvent.click(view.getByRole("menuitem", { name: "Stop apphost" }))
    await waitFor(() => expect(ports.stops).toEqual([snapshot.host.hostInstanceId]))
    expect(ports.stopConfirmations).toEqual([4])
    expect(ports.stopAgentNames).toEqual([["Claude worker", "Codex worker"]])
    expect(ports.restarts).toEqual([])
  })

  it("leaves the Host running when stop confirmation is cancelled", async () =>
  {
    const ports = new Ports(SessionsFixtures.mixed())
    ports.confirmed = false
    const view = mount(ports)
    fireEvent.contextMenu(await view.findByText("Host v2026.08.04.09.30 · 4 live"))
    fireEvent.click(view.getByRole("menuitem", { name: "Stop apphost" }))
    await waitFor(() => expect(ports.stopConfirmations).toEqual([4]))
    expect(ports.stops).toEqual([])
  })

  it("reports a failed stop", async () =>
  {
    const ports = new Ports(SessionsFixtures.mixed())
    ports.answer = { ok: true, value: { ok: false, code: "no-lease", detail: "Controller lease expired" } }
    const view = mount(ports)
    fireEvent.contextMenu(await view.findByText("Host v2026.08.04.09.30 · 4 live"))
    fireEvent.click(view.getByRole("menuitem", { name: "Stop apphost" }))
    await waitFor(() => expect(ports.errors).toEqual(["The Host could not be stopped: no-lease: Controller lease expired"]))
    expect(view.getByRole("alert").textContent).toContain(ports.errors[0])
  })

  it("offers no menu for a Host that is starting", async () =>
  {
    const view = mount(new Ports(withPresence("starting")))
    await waitFor(() => expect(view.container.textContent).toBe("Host starting…"))
    fireEvent.contextMenu(view.container.querySelector(".jamat-host-status")!)
    expect(view.queryByRole("menu")).toBeNull()
  })

  it("offers only Start apphost on right click when nobody can reach the Host, and starts one", async () =>
  {
    const ports = new Ports(SessionsFixtures.hostUnreachable())
    const view = mount(ports)
    await waitFor(() => expect(view.container.textContent).toContain("Host unreachable"))
    fireEvent.contextMenu(view.container.querySelector(".jamat-host-status")!)
    expect(view.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Start apphost"])
    fireEvent.click(view.getByRole("menuitem", { name: "Start apphost" }))
    await waitFor(() => expect(ports.starts).toBe(1))
    expect(ports.restarts).toEqual([])
    expect(ports.stops).toEqual([])
  })

  // A Start offered while a launch is in flight is a second Host, not a retry.
  it("offers no Start while a Host is already starting", async () =>
  {
    const { container } = mount(new Ports(withPresence("starting")))

    await waitFor(() => expect(container.textContent).toBe("Host starting…"))
    expect(container.querySelector(".jamat-host-status__start")).toBeNull()
  })

  it("starts a Host nobody can reach", async () =>
  {
    const ports = new Ports(SessionsFixtures.hostUnreachable())
    const { container } = mount(ports)
    await waitFor(() => expect(container.textContent).toContain("Host unreachable"))

    fireEvent.click(startButton(container))

    expect(ports.starts).toBe(1)
  })

  it("reports a refused start in the words the library used", async () =>
  {
    const ports = new Ports(SessionsFixtures.hostUnreachable())
    ports.answer = { ok: true, value: { ok: false, code: "spawn-failed", detail: "no executable" } }
    const { container } = mount(ports)
    await waitFor(() => expect(container.textContent).toContain("Host unreachable"))

    fireEvent.click(startButton(container))

    await waitFor(() => expect(ports.errors).toEqual([
      "The Host could not be started: spawn-failed: no executable",
    ]))
    expect(container.querySelector("[role=\"alert\"]")?.textContent).toContain(ports.errors[0])
  })

  it("reports a channel that never carried the request", async () =>
  {
    const ports = new Ports(SessionsFixtures.hostUnreachable())
    ports.answer = { ok: false, error: "main process is gone" }
    const { container } = mount(ports)
    await waitFor(() => expect(container.textContent).toContain("Host unreachable"))

    fireEvent.click(startButton(container))

    await waitFor(() => expect(ports.errors).toEqual([
      "The Host could not be started: main process is gone",
    ]))
  })

  it("shows the shared reader failure and retries that reader", async () =>
  {
    vi.useFakeTimers()
    const ports = new Ports(null, "main process is gone")
    const { container } = mount(ports)

    await act(async () =>
    {
      await vi.advanceTimersByTimeAsync(0)
      for (const delay of [200, 400, 800, 1600])
        await vi.advanceTimersByTimeAsync(delay)
    })

    expect(container.textContent).toContain("Host status unavailable")
    expect(container.querySelector(".jamat-host-status")?.getAttribute("title"))
      .toContain("stopped refreshing")
    expect(ports.reads).toBe(5)

    fireEvent.click(startButton(container))

    expect(ports.reads).toBe(6)
    expect(container.textContent).toContain("Host …")
  })

  // After Start Host the worktree workers came back by themselves, which "will not be reopened" denied (UA1-J10-7).
  it("says in the stop confirmation which sessions resume after a later start and which do not", () =>
  {
    const text = HostStopConfirmation.textOf(2, ["001 - W1 (w1)"])

    expect(text).not.toContain("the sessions will not be reopened")
    expect(text).toContain("This will end all 2 running terminals. Running commands will be interrupted.")
    expect(text).toContain("When the AppHost starts again, agents working in an SVN worktree resume their conversations; "
      + "shells and other sessions are not reopened.")
    expect(text).toContain("Working agents:\n001 - W1 (w1)")
    expect(HostStopConfirmation.textOf(1, [])).toContain("This will end all 1 running terminal.")
  })

  // The one derivation the bar and the Debug tab's host section both read, so it is exhaustive
  // here or the two of them disagree about a presence neither was taught.
  it("refuses a presence it was never taught", () =>
  {
    const host = { ...SessionsFixtures.mixed().host, presence: "napping" as HostPresence }

    expect(() => HostStatusReading.of(host)).toThrow("Unknown host presence: \"napping\"")
  })

  it("offers a Start only where there is nothing to reach", () =>
  {
    const readings = (["running", "starting", "unreachable"] as const)
      .map((presence): [HostPresence, boolean] =>
      {
        const host: HostStatusInfo = { ...SessionsFixtures.mixed().host, presence }
        return [presence, HostStatusReading.of(host).startable]
      })

    expect(readings).toEqual([["running", false], ["starting", false], ["unreachable", true]])
  })
})
