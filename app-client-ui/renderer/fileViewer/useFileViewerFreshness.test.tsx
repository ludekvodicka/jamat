import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AppClientUiBridge } from "../../shared/appClientUiIpc"
import { FileViewerFreshness, useFileViewerFreshness } from "./useFileViewerFreshness"

class FreshnessHarness
{
  static install()
  {
    const version = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: { ok: true as const, kind: "unchanged" as const },
    }))
    ;(window as unknown as { appClient: AppClientUiBridge }).appClient = {
      fileViewer: { version },
    } as unknown as AppClientUiBridge
    return { version }
  }

  static async tick(times = 1): Promise<void>
  {
    for (let index = 0; index < times; index += 1)
      await act(() =>
      {
        vi.advanceTimersByTime(FileViewerFreshness.pollMillisecondsConst)
return Promise.resolve()
      })
  }
}

describe("app-client-ui/renderer/fileViewer/useFileViewerFreshness", () =>
{
  afterEach(() =>
  {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    delete (window as unknown as { appClient?: unknown }).appClient
  })

  it("asks nothing while its tab is hidden and asks once when the tab is shown again", async () =>
  {
    vi.useFakeTimers()
    const ports = { version: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, kind: "unchanged" as const } })) }
    const view = renderHook(({ visible }) => useFileViewerFreshness("document", () => {}, ports, visible), { initialProps: { visible: false } })
    await FreshnessHarness.tick(3)
    expect(ports.version).not.toHaveBeenCalled()
    view.rerender({ visible: true })
    await act(async () => { await Promise.resolve() })
    expect(ports.version).toHaveBeenCalledTimes(1)
    await FreshnessHarness.tick()
    expect(ports.version).toHaveBeenCalledTimes(2)
  })

  it("retires an in-flight poll when the target ports change", async () =>
  {
    vi.useFakeTimers()
    let settle!: (value: unknown) => void
    const previous = { version: vi.fn(() => new Promise((resolve) => { settle = resolve })) } as unknown as Pick<AppClientUiBridge["fileViewer"], "version">
    const current = { version: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, kind: "unchanged" as const } })) }
    const reload = vi.fn()
    const hook = renderHook(({ ports }) => useFileViewerFreshness("same-token", reload, ports), { initialProps: { ports: previous } })
    await FreshnessHarness.tick()
    hook.rerender({ ports: current })
    await act(() => Promise.resolve(settle({ ok: true, value: { ok: true, kind: "changed", contentVersion: "old-source" } })))
    await FreshnessHarness.tick()
    expect(reload).not.toHaveBeenCalled()
    expect(current.version).toHaveBeenCalledOnce()
  })

  it("reloads once per disk version and keeps asking afterwards", async () =>
  {
    vi.useFakeTimers()
    const { version } = FreshnessHarness.install()
    const reload = vi.fn()
    renderHook(() => useFileViewerFreshness("document-1", reload, window.appClient.fileViewer))

    await FreshnessHarness.tick()
    expect(reload).toHaveBeenCalledTimes(0)

    version.mockResolvedValue({
      ok: true,
      value: { ok: true, kind: "changed", contentVersion: "24:2" },
    } as never)
    await FreshnessHarness.tick()
    expect(reload).toHaveBeenCalledTimes(1)

    // The document id does not move when a reload fails, and the same disk version must not be
    // retried on every tick for as long as the panel is open.
    await FreshnessHarness.tick(2)
    expect(reload).toHaveBeenCalledTimes(1)

    version.mockResolvedValue({
      ok: true,
      value: { ok: true, kind: "changed", contentVersion: "24:3" },
    } as never)
    await FreshnessHarness.tick()
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it("reports a file that is gone without reloading it", async () =>
  {
    vi.useFakeTimers()
    const { version } = FreshnessHarness.install()
    const reload = vi.fn()
    const view = renderHook(() => useFileViewerFreshness("document-1", reload, window.appClient.fileViewer))

    version.mockResolvedValue({ ok: true, value: { ok: true, kind: "missing" } } as never)
    await FreshnessHarness.tick()
    expect(view.result.current.missing).toBe(true)
    expect(reload).toHaveBeenCalledTimes(0)

    version.mockResolvedValue({
      ok: true,
      value: { ok: true, kind: "changed", contentVersion: "8:9" },
    } as never)
    await FreshnessHarness.tick()
    expect(view.result.current.missing).toBe(false)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("asks nothing while there is no document and stops with the panel", async () =>
  {
    vi.useFakeTimers()
    const { version } = FreshnessHarness.install()
    const view = renderHook(
      (documentId: string | null) => useFileViewerFreshness(documentId, vi.fn(), window.appClient.fileViewer),
      { initialProps: null as string | null },
    )

    await FreshnessHarness.tick(2)
    expect(version).toHaveBeenCalledTimes(0)

    view.rerender("document-1")
    await FreshnessHarness.tick()
    expect(version).toHaveBeenCalledTimes(1)

    view.unmount()
    await FreshnessHarness.tick(2)
    expect(version).toHaveBeenCalledTimes(1)
  })

  it("keeps polling while editing, suppresses auto-reload, and reports changed or deleted disk notes", async () =>
  {
    vi.useFakeTimers()
    const { version } = FreshnessHarness.install()
    const reload = vi.fn()
    const view = renderHook(
      ({ editing }) => useFileViewerFreshness("document-1", reload, window.appClient.fileViewer, true, editing),
      { initialProps: { editing: true } },
    )

    version.mockResolvedValue({ ok: true, value: { ok: true, kind: "changed", contentVersion: "50:2" } } as never)
    await FreshnessHarness.tick()
    expect(reload).not.toHaveBeenCalled()
    expect(view.result.current.diskNote).toBe("changed")

    version.mockResolvedValue({ ok: true, value: { ok: true, kind: "missing" } } as never)
    await FreshnessHarness.tick()
    expect(reload).not.toHaveBeenCalled()
    expect(view.result.current.diskNote).toBe("deleted")
    expect(view.result.current.missing).toBe(true)

    view.rerender({ editing: false })
    expect(view.result.current.diskNote).toBeNull()
  })
})
