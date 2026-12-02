import { ElectronShellPort } from "../shell/electronShellPort"
const shell = { clipboardForPaste: () => ElectronShellPort.prototype.clipboardForPaste() }
import { bindService } from "../shared/serviceIpcTestHarness"
import type { WebContents } from "electron"
import { EventEmitter } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { AppClientUiIpcInvokeMap } from "../../shared/appClientUiIpc"
import { ServiceTerminalIpc } from "./serviceTerminalIpc"
import { WindowPorts } from "../processes/windowPorts"

const ipcMainMock = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  clipboard: "",
  image: null as Uint8Array | null,
  fileDrop: "",
}))

vi.mock("electron", async () =>
{
  const { pathToFileURL } = await import("node:url")
  const { ClipboardItemFake } = await import("../shared/clipboardItemFake")
  return {
    MessageChannelMain: class
    {
      port1 = { close() {} }
      port2 = { close() {} }
    },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) =>
      {
        ipcMainMock.handlers.set(channel, handler)
      },
    },
    ClipboardItem: ClipboardItemFake,
    clipboard: {
      writeText: (text: string) => { ipcMainMock.clipboard = text; return Promise.resolve() },
      readText: () => Promise.resolve(ipcMainMock.clipboard),
      read: () => Promise.resolve([new ClipboardItemFake({
        ...ipcMainMock.fileDrop.length > 0 ? { "text/uri-list": `${pathToFileURL(ipcMainMock.fileDrop).href}\r\n` } : {},
        ...ipcMainMock.image === null ? {} : { "image/png": new Blob([new Uint8Array(ipcMainMock.image)]) },
      })]),
    },
    nativeImage: { createFromBuffer: (bytes: Buffer) => ({ isEmpty: () => bytes.length === 0, toPNG: () => new Uint8Array(bytes) }) },
  }
})

class FakeSender extends EventEmitter
{
  private static nextId = 0
  readonly id = ++FakeSender.nextId
  isDestroyed(): boolean { return false }
  postMessage(): void {}
  asSender(): WebContents { return this as unknown as WebContents }
}

describe("app-client-ui/app/terminals/serviceTerminalIpc", () =>
{
  const saved: { sessionId: string; bytes: Uint8Array }[] = []
  const grants = new Map<WebContents, Map<string, string>>()
  function grant(sender: FakeSender, attachId: string, sessionId: string): void
  {
    grants.set(sender.asSender(), new Map([[attachId, sessionId]]))
  }
  beforeEach(() =>
  {
    ipcMainMock.handlers.clear()
    ipcMainMock.clipboard = ""
    ipcMainMock.image = null
    ipcMainMock.fileDrop = ""
    saved.length = 0
    grants.clear()
    bindService(new ServiceTerminalIpc({ authorize: (sender, attachId) =>
    {
 return Promise.resolve().then(() =>
 {
      const sessionId = grants.get(sender)?.get(attachId)
      if (sessionId === undefined) throw new Error(`Terminal attach is not owned by this renderer: ${attachId}`)
      return sessionId
    })
} }, { saveImage: (sessionId, bytes) =>
{
      saved.push({ sessionId, bytes })
      return Promise.resolve({ ok: true, path: `/pasted files/${sessionId}.png` })
    } }, shell)).initialize()
  })

  function invoke(channel: keyof AppClientUiIpcInvokeMap, sender: FakeSender, ...args: unknown[]): Promise<unknown>
  {
 return Promise.resolve().then(() =>
 {
    const handler = ipcMainMock.handlers.get(channel)
    if (!handler) throw new Error(`No handler for ${channel}`)
    return handler({ sender: sender.asSender() }, ...args)
  })
}

  it("registers a handler for every channel it declares", () =>
  {
    expect([...ipcMainMock.handlers.keys()].sort()).toEqual(Object.keys(ServiceTerminalIpc.channelsConst).sort())
  })

  it("reads and writes the clipboard for the renderer that owns the attach", async () =>
  {
    const owner = new FakeSender()
    grant(owner, "a1", "session-1")

    expect(await invoke("terminal:clipboard-write", owner, "a1", "selected text"))
      .toEqual({ ok: true, value: true })
    expect(await invoke("terminal:clipboard-paste", owner, "a1"))
      .toEqual({ ok: true, value: { kind: "text", text: "selected text" } })
  })

  it("keeps clipboard access for an existing attach while new attaches are disabled by a reversible close", async () =>
  {
    const owner = new FakeSender()
    let accepting = true
    const windows = new WindowPorts({ open() {}, close() {}, setAccepting() {}, acceptsRenderer: () => accepting,
      authorize: () => Promise.resolve("session-1"), report: message => { throw new Error(message) } })
    windows.watch(owner.asSender()); owner.emit("did-finish-load")
    bindService(new ServiceTerminalIpc(windows, { saveImage: () => { return Promise.reject(new Error("Unexpected image save")) } }, shell)).initialize()
    accepting = false
    windows.setAccepting(owner.asSender(), false)
    expect(await invoke("terminal:clipboard-write", owner, "a1", "still owned")).toEqual({ ok: true, value: true })
    expect(await invoke("terminal:clipboard-paste", owner, "a1"))
      .toEqual({ ok: true, value: { kind: "text", text: "still owned" } })
    windows.stop()
  })

  it("saves a clipboard image under the attach session and answers the path to paste", async () =>
  {
    const owner = new FakeSender()
    grant(owner, "a1", "session-1")
    ipcMainMock.image = Uint8Array.from([0x89, 0x50])

    expect(await invoke("terminal:clipboard-paste", owner, "a1"))
      .toEqual({ ok: true, value: { kind: "text", text: "\"/pasted files/session-1.png\"" } })
    expect(saved).toEqual([{ sessionId: "session-1", bytes: Uint8Array.from([0x89, 0x50]) }])
  })

  it("pastes the path of a file copied in Explorer, which the agent on this computer reads", async () =>
  {
    const owner = new FakeSender()
    grant(owner, "a1", "session-1")
    const shot = join(tmpdir(), "shots", "one.png")
    ipcMainMock.fileDrop = shot
    ipcMainMock.image = Uint8Array.from([0x89, 0x50])

    expect(await invoke("terminal:clipboard-paste", owner, "a1"))
      .toEqual({ ok: true, value: { kind: "text", text: shot } })
    expect(saved).toEqual([])
  })

  it("prefers text over an image when the clipboard holds both, and answers empty for neither", async () =>
  {
    const owner = new FakeSender()
    grant(owner, "a1", "session-1")
    expect(await invoke("terminal:clipboard-paste", owner, "a1"))
      .toEqual({ ok: true, value: { kind: "empty" } })
    ipcMainMock.clipboard = "cells"
    ipcMainMock.image = Uint8Array.from([0x89, 0x50])
    expect(await invoke("terminal:clipboard-paste", owner, "a1"))
      .toEqual({ ok: true, value: { kind: "text", text: "cells" } })
    expect(saved).toEqual([])
  })

  // The narrowing the two channels exist for: the clipboard is the user's, so it answers a window
  // that holds this terminal and nothing else in the renderer.
  it("refuses the clipboard to a renderer that does not own the attach", async () =>
  {
    const owner = new FakeSender()
    const other = new FakeSender()
    grant(owner, "a1", "session-1")
    ipcMainMock.clipboard = "not yours"

    expect(await invoke("terminal:clipboard-paste", other, "a1")).toEqual({
      ok: false,
      error: "Terminal attach is not owned by this renderer: a1",
    })
    expect(await invoke("terminal:clipboard-write", other, "a1", "overwritten")).toEqual({
      ok: false,
      error: "Terminal attach is not owned by this renderer: a1",
    })
    expect(ipcMainMock.clipboard).toBe("not yours")
  })

})
