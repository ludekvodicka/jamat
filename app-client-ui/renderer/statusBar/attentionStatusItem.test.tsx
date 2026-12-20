import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { AttentionItemView, AttentionTiming } from "../../shared/attention"
import { AppShellItems } from "./appShellItems"
import { AttentionStatusItem, AttentionStatusText, type AttentionStatusPorts } from "./attentionStatusItem"

function portsOf(next: AttentionStatusPorts["next"]): AttentionStatusPorts
{
  return { read: () => Promise.resolve({ ok: true, value: { revision: 0, items: [], timing: quietConst } }), subscribe: () => () => {}, reportError: vi.fn(), next }
}

const quietConst: AttentionTiming = { lastInputAt: 0, switchAt: null, reason: "nothing-waiting" }

const reviewConst: AttentionItemView = { key: "commit:draft", kind: "commit-review", sessionId: "s1", title: "App - 001" }
const agentConst: AttentionItemView = { key: "agent-waiting:s2", kind: "agent-waiting", sessionId: "s2", title: "App - 002" }

describe("app-client-ui/renderer/statusBar/attentionStatusItem", () =>
{
  it("counts pending items, lists them in the tooltip and cycles on click", async () =>
  {
    const next = vi.fn<AttentionStatusPorts["next"]>(() => Promise.resolve({ ok: true, value: undefined }))
    render(<AttentionStatusItem items={[reviewConst, agentConst]} ports={portsOf(next)} />)
    const button = screen.getByRole("button", { name: "2 waiting for you, show the next one" })
    expect(button).toHaveTextContent("! 2")
    expect(button).toHaveClass("jamat-attention--urgent")
    expect(button).toHaveAttribute("title", "Click to cycle through waiting items:\nCommit review: App - 001\nAgent waiting: App - 002")
    await act(() => Promise.resolve(fireEvent.click(button)))
    expect(next).toHaveBeenCalledOnce()
  })

  it("uses attention tone for non-urgent items and reports a failed click", async () =>
  {
    const ports = portsOf(() => Promise.resolve({ ok: false, error: "renderer gone" }))
    render(<AttentionStatusItem items={[agentConst]} ports={ports} />)
    const button = screen.getByRole("button", { name: "1 waiting for you, show the next one" })
    expect(button).not.toHaveClass("jamat-attention--urgent")
    await act(() => Promise.resolve(fireEvent.click(button)))
    expect(ports.reportError).toHaveBeenCalledWith(expect.stringContaining("The next waiting item could not be shown"))
  })

  it("sits at the far right edge after channel so dynamic terminal widgets never shift it", () =>
  {
    const widgets = (items: readonly AttentionItemView[]) => ({
      sessionModel: null,
      compact: {} as Parameters<typeof AppShellItems.right>[3]["compact"],
      rate: {} as Parameters<typeof AppShellItems.right>[3]["rate"],
      attention: { snapshot: { revision: 1, items, timing: quietConst }, ports: portsOf(vi.fn()) },
    })
    const appInfo = { appVersion: "3.24.0", platform: "win32" as NodeJS.Platform, configDir: "C:/cfg", configIdentity: "id", runtimeChannel: "development" as const }
    const window = { windowId: "main", role: "main" as const, name: "Main", color: null }
    const focus = { sessionId: "s1", agentId: "claude" as const, life: "live" as const }
    expect(AppShellItems.right(appInfo, window, focus, widgets([])).map((item) => item.key)).toEqual(["window", "rate", "channel", "attention-timing"])
    expect(AppShellItems.right(appInfo, window, focus, widgets([reviewConst])).map((item) => item.key)).toEqual(["window", "rate", "channel", "attention-timing", "attention"])
  })

  it("shows the seconds without input and counts down to the next automatic switch", () =>
  {
    const now = 1_000_000
    expect(AttentionStatusText.timingOf({ lastInputAt: now - 12_000, switchAt: now + 18_000, reason: "quiet" }, now)).toBe("idle 12s · ! in 18s")
    expect(AttentionStatusText.timingOf({ lastInputAt: now - 185_000, switchAt: now + 600_000, reason: "cooldown" }, now)).toBe("idle 3m05s · ! in 10m00s")
    expect(AttentionStatusText.timingOf({ lastInputAt: now - 40_000, switchAt: now - 2_000, reason: "quiet" }, now)).toBe("idle 40s · ! in 0s")
    expect(AttentionStatusText.timingOf({ lastInputAt: now - 5_000, switchAt: null, reason: "holding" }, now)).toBe("idle 5s · held")
    expect(AttentionStatusText.timingOf({ lastInputAt: now - 5_000, switchAt: null, reason: "unfocused" }, now)).toBe("idle 5s · unfocused")
    expect(AttentionStatusText.timingOf({ lastInputAt: now - 5_000, switchAt: null, reason: "off" }, now)).toBe("idle 5s · auto off")
    expect(AttentionStatusText.timingOf({ lastInputAt: now - 7_200_000, switchAt: null, reason: "nothing-waiting" }, now)).toBe("idle 2h00m")
  })

  it("formats worktree wait items in the tooltip using card.chip (D12, V7)", () =>
  {
    const cardWait: AttentionItemView = {
      key: "merge:s3:checks",
      kind: "merge-wait",
      sessionId: "s3",
      title: "App - 014",
      chip: { who: "you", state: "checks failed", primary: "Fix with helper" },
    }
    const legacyWait: AttentionItemView = {
      key: "merge:s4:git",
      kind: "merge-wait",
      sessionId: "s4",
      title: "App - 015",
    }
    expect(AttentionStatusText.tooltipOf([cardWait, legacyWait]))
      .toBe("Click to cycle through waiting items:\nYOU · checks failed: App - 014\nMerge / Finish waits: App - 015")
  })

  it("formats wake-blocked attention items with non-urgent attention tone", () =>
  {
    expect(AttentionStatusText.kindOf("wake-blocked")).toBe("Wake blocked")
    const wakeBlocked: AttentionItemView = { key: "wake-blocked:s5", kind: "wake-blocked", sessionId: "s5", title: "App - 016" }
    render(<AttentionStatusItem items={[wakeBlocked]} ports={portsOf(vi.fn())} />)
    const button = screen.getByRole("button", { name: "1 waiting for you, show the next one" })
    expect(button).not.toHaveClass("jamat-attention--urgent")
    expect(button).toHaveAttribute("title", "Click to cycle through waiting items:\nWake blocked: App - 016")
  })
})
