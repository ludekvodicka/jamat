import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"

import type { SessionBlockedNotifyInfo } from "../../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { BlockedWakeBanner } from "./blockedWakeBanner"

describe("app-client-ui/renderer/panels/terminal/blockedWake/blockedWakeBanner", () =>
{
  const wake = (overrides: Partial<SessionBlockedNotifyInfo> = {}): SessionBlockedNotifyInfo => ({
    id: "w1",
    reason: "foreign-draft",
    text: "Ticket clients#2 closed (r345). Continue.",
    since: 1_000,
    deferredAt: 1_050,
    hasDraft: true,
    ...overrides,
  })

  it("renders Copy draft & send + Dismiss on foreign-draft with hasDraft true", async () =>
  {
    const onCopyAndSend = vi.fn(async () => null)
    const onSendNow = vi.fn(async () => null)
    const onDismiss = vi.fn(async () => null)
    render(
      <BlockedWakeBanner
        items={[wake()]}
        onCopyAndSend={onCopyAndSend}
        onSendNow={onSendNow}
        onDismiss={onDismiss}
      />,
    )

    expect(screen.getByText("Wake blocked: unsent draft in composer")).toBeInTheDocument()
    expect(screen.getByText("Ticket clients#2 closed (r345). Continue.")).toBeInTheDocument()
    const copyButton = screen.getByRole("button", { name: "Copy draft & send" })
    expect(screen.queryByRole("button", { name: "Send now" })).not.toBeInTheDocument()
    const dismissButton = screen.getByRole("button", { name: "Dismiss" })

    await act(() => Promise.resolve(fireEvent.click(copyButton)))
    expect(onCopyAndSend).toHaveBeenCalledExactlyOnceWith("w1")
    await act(() => Promise.resolve(fireEvent.click(dismissButton)))
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith("w1")
    expect(onSendNow).not.toHaveBeenCalled()
  })

  it("renders plain Send now when foreign-draft has hasDraft false", async () =>
  {
    const onSendNow = vi.fn(async () => null)
    render(
      <BlockedWakeBanner
        items={[wake({ hasDraft: false })]}
        onCopyAndSend={vi.fn(async () => null)}
        onSendNow={onSendNow}
        onDismiss={vi.fn(async () => null)}
      />,
    )

    expect(screen.queryByRole("button", { name: "Copy draft & send" })).not.toBeInTheDocument()
    const sendButton = screen.getByRole("button", { name: "Send now" })
    await act(() => Promise.resolve(fireEvent.click(sendButton)))
    expect(onSendNow).toHaveBeenCalledExactlyOnceWith("w1")
  })

  it("omits Copy draft & send and Send now when draftCopyable is false (clipped or placeholder prompt)", () =>
  {
    render(
      <BlockedWakeBanner
        items={[wake({ hasDraft: true, draftCopyable: false })]}
        onCopyAndSend={vi.fn(async () => null)}
        onSendNow={vi.fn(async () => null)}
        onDismiss={vi.fn(async () => null)}
      />,
    )

    expect(screen.queryByRole("button", { name: "Copy draft & send" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Send now" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument()
  })

  it("renders Dismiss-only on dialog and not-live wakes", () =>
  {
    const first = render(
      <BlockedWakeBanner
        items={[wake({ reason: "dialog", hasDraft: false })]}
        onCopyAndSend={vi.fn(async () => null)}
        onSendNow={vi.fn(async () => null)}
        onDismiss={vi.fn(async () => null)}
      />,
    )
    expect(screen.getByText("Wake deferred: agent dialog is open")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Copy draft & send" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Send now" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument()
    first.unmount()

    render(
      <BlockedWakeBanner
        items={[wake({ reason: "not-live", hasDraft: false })]}
        onCopyAndSend={vi.fn(async () => null)}
        onSendNow={vi.fn(async () => null)}
        onDismiss={vi.fn(async () => null)}
      />,
    )
    expect(screen.getByText("Wake deferred: session not live")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Copy draft & send" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Send now" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument()
  })

  it("shows 1 of 2 badge for stacked wakes and advances cleanly after Dismiss", () =>
  {
    const first = wake({ id: "w1", text: "First blocked wake" })
    const second = wake({ id: "w2", text: "Second blocked wake" })
    const view = render(
      <BlockedWakeBanner
        items={[first, second]}
        onCopyAndSend={vi.fn(async () => null)}
        onDismiss={vi.fn(async () => null)}
      />,
    )
    expect(screen.getByText("1 of 2")).toBeInTheDocument()
    expect(screen.getByText("First blocked wake")).toBeInTheDocument()

    view.rerender(
      <BlockedWakeBanner
        items={[second]}
        onCopyAndSend={vi.fn(async () => null)}
        onDismiss={vi.fn(async () => null)}
      />,
    )
    expect(screen.queryByText("1 of 2")).not.toBeInTheDocument()
    expect(screen.getByText("Second blocked wake")).toBeInTheDocument()
  })

  it("renders inline error when an action fails and renders read-only on remote tabs", async () =>
  {
    const view = render(
      <BlockedWakeBanner
        items={[wake()]}
        onCopyAndSend={vi.fn(async () => "The composer draft changed")}
        onDismiss={vi.fn(async () => null)}
      />,
    )
    await act(() => Promise.resolve(fireEvent.click(screen.getByRole("button", { name: "Copy draft & send" }))))
    expect(screen.getByRole("alert")).toHaveTextContent("The composer draft changed")

    view.rerender(<BlockedWakeBanner items={[wake()]} remote />)
    expect(screen.getByText("Wake blocked (remote): unsent draft in composer")).toBeInTheDocument()
    expect(screen.queryAllByRole("button")).toEqual([])
  })
})
