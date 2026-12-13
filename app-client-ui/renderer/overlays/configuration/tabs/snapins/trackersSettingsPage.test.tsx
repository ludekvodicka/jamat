import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest"
import type { SnapinView } from "../../../../../../lib-orchestrator/snapins/snapinsApi.types"
import { AppControl } from "../../../../ipc/appControl"
import { ConfigurationLastTab } from "../../configurationLastTab"
import { ConfigurationOverlay } from "../../configurationOverlay"
import { ConfigurationTabs } from "../../configurationTabs"
import { WorktreeSetupIntentStore } from "../../worktreeSetupIntentStore"
import { TrackersSettingsPage } from "./trackersSettingsPage"

describe("TrackersSettingsPage", () =>
{
  let snapshot: SnapinView
  let push: (event: { kind: string }) => void
  let valueSpy: MockInstance<typeof AppControl.value>
  let callSpy: MockInstance<typeof AppControl.call>

  beforeEach(() =>
  {
    snapshot = {
      kind: "tickets",
      scope: "trackers",
      title: "Tickets",
      state: "idle",
      revision: 1,
      counts: {},
      sections: [
        { kind: "header", title: "Trackers", actions: [] },
        {
          kind: "notice",
          tone: "warning",
          text: "2 tickets still use effort/*",
          actions: [{ id: "tickets.migrateStages:fake-1", label: "Move to stage/*…", scope: "kind", tone: "primary" }],
        },
        {
          kind: "table",
          columns: [
            { id: "status", label: "", align: "start" },
            { id: "tracker", label: "Tracker", align: "start" },
            { id: "summary", label: "Settings", align: "start" },
          ],
          rows: [{
            key: "fake-1",
            selectable: false,
            actions: [],
            cells: {
              status: { text: "●", tone: "done" },
              tracker: { text: "Fake", tone: "active", press: { actionId: "tickets.select", itemKeys: ["fake-1"] } },
              summary: { text: "all tickets · write on" },
            },
          }],
          actions: [],
          empty: "No tracker connected",
        },
        {
          kind: "form",
          title: "Fake",
          fields: [
            { kind: "text", id: "label", label: "Label", value: "Fake" },
            { kind: "toggle", id: "writeTriage", label: "Write triage", value: true },
          ],
          actions: [
            { id: "tickets.saveTracker:fake-1", label: "Save", scope: "kind", tone: "primary" },
            { id: "tickets.bind:fake-1", label: "Bind…", scope: "kind", tone: "secondary" },
          ],
        },
      ],
    }
    valueSpy = vi.spyOn(AppControl, "value").mockImplementation((operation) => Promise.resolve(({
      ok: true,
      value: operation === "snapins.list"
        ? { kinds: [{ kind: "tickets", title: "Tickets", state: "idle" }] }
        : snapshot,
    }) as never))
    callSpy = vi.spyOn(AppControl, "call").mockResolvedValue({ ok: true, value: { ok: true, value: { accepted: true } } } as never)
    Object.defineProperty(window, "appClient", {
      configurable: true,
      value: { onSnapinsChanged: (callback: typeof push) => { push = callback; return vi.fn() } },
    })
  })

  afterEach(() =>
  {
    cleanup()
    ConfigurationLastTab.reset()
    vi.restoreAllMocks()
  })

  async function mount(): Promise<void>
  {
    await act(async () =>
    {
      render(<TrackersSettingsPage />)
      await Promise.resolve()
    })
    await act(async () => { await Promise.resolve() })
  }

  it("is wired as the snapins-trackers settings screen", () =>
  {
    expect(ConfigurationTabs.screenOf("snapins-trackers")?.Component).toBe(TrackersSettingsPage)
  })

  it("reads the tickets trackers scope, refreshes on mount, and saves a tracker through snapins.press", async () =>
  {
    await mount()
    expect(valueSpy).toHaveBeenCalledWith("snapins.view", { kind: "tickets", scope: "trackers" })
    expect(callSpy).toHaveBeenCalledWith("snapins.press", { kind: "tickets", scope: "trackers", actionId: "shared.refresh" })
    expect(screen.getByText("2 tickets still use effort/*")).toBeTruthy()
    fireEvent.change(screen.getByRole("textbox", { name: "Label" }), { target: { value: "Primary" } })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save" })); await Promise.resolve() })
    expect(callSpy).toHaveBeenLastCalledWith("snapins.press", {
      kind: "tickets",
      scope: "trackers",
      actionId: "tickets.saveTracker:fake-1",
      itemKeys: undefined,
      value: { label: "Primary", writeTriage: true },
    })
  })

  it("opens the migration preview dialog and submits it", async () =>
  {
    await mount()
    callSpy.mockResolvedValueOnce({
      ok: true,
      value: {
        ok: true,
        value: {
          input: {
            title: "Move effort/* labels to stage/*",
            submit: "Move to stage/*",
            fields: [
              { kind: "note", id: "summary", label: "Summary", text: "2 tickets will move to stage/*" },
              { kind: "note", id: "conflicts", label: "Conflicts", text: "o/a#3: keeps stage/implement, drops effort/plan", tone: "attention" },
            ],
          },
        },
      },
    } as never)
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Move to stage/*…" })); await Promise.resolve() })
    expect(screen.getByRole("dialog", { name: "Move effort/* labels to stage/*" })).toBeTruthy()
    expect(screen.getByText("o/a#3: keeps stage/implement, drops effort/plan")).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Move to stage/*" })); await Promise.resolve() })
    expect(callSpy).toHaveBeenLastCalledWith("snapins.press", {
      kind: "tickets",
      scope: "trackers",
      actionId: "tickets.migrateStages:fake-1",
      itemKeys: undefined,
      value: {},
    })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("closes an open snap-in dialog on Escape without closing ConfigurationOverlay", async () =>
  {
    const onClose = vi.fn()
    await act(async () =>
    {
      render(<ConfigurationOverlay request={{ requestId: 1, tab: "snapins-trackers" }}
        worktreeSetupIntents={new WorktreeSetupIntentStore()} onClose={onClose} />)
      await Promise.resolve()
    })
    await act(async () => { await Promise.resolve() })
    callSpy.mockResolvedValueOnce({
      ok: true,
      value: {
        ok: true,
        value: {
          input: {
            title: "Bind 1 project",
            submit: "Bind",
            fields: [{ kind: "note", id: "info", label: "Info", text: "Select target" }],
          },
        },
      },
    } as never)
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Bind…" })); await Promise.resolve() })
    const dialog = screen.getByRole("dialog", { name: "Bind 1 project" })
    fireEvent.keyDown(dialog, { key: "Escape" })
    expect(screen.queryByRole("dialog", { name: "Bind 1 project" })).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
  })
})
