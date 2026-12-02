import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { AttentionItemView } from "../../shared/attention"
import { AppShellItems } from "./appShellItems"
import { AttentionStatusItem, type AttentionStatusPorts } from "./attentionStatusItem"

function portsOf(next: AttentionStatusPorts["next"]): AttentionStatusPorts
{
  return { read: () => Promise.resolve({ ok: true, value: { revision: 0, items: [] } }), subscribe: () => () => {}, reportError: vi.fn(), next }
}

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
      attention: { snapshot: { revision: 1, items }, ports: portsOf(vi.fn()) },
    })
    const appInfo = { appVersion: "3.24.0", platform: "win32" as NodeJS.Platform, configDir: "C:/cfg", configIdentity: "id", runtimeChannel: "development" as const }
    const window = { windowId: "main", role: "main" as const, name: "Main", color: null }
    const focus = { sessionId: "s1", agentId: "claude" as const, life: "live" as const }
    expect(AppShellItems.right(appInfo, window, focus, widgets([])).map((item) => item.key)).toEqual(["window", "rate", "channel"])
    expect(AppShellItems.right(appInfo, window, focus, widgets([reviewConst])).map((item) => item.key)).toEqual(["window", "rate", "channel", "attention"])
  })
})
