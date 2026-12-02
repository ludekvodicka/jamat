import { beforeEach, describe, expect, it, vi } from "vitest"

import { ClipboardAccess } from "./clipboardAccess"

/** A clipboard another process can be holding: the write lands only once `held` runs out. */
const clipboardMock = vi.hoisted(() => ({
  content: "",
  writes: 0,
  held: 0,
  rejects: false,
}))

vi.mock("electron", () => ({
  clipboard: {
    writeText: (text: string) =>
    {
      clipboardMock.writes++
      if (clipboardMock.held > 0)
      {
        clipboardMock.held--
        return clipboardMock.rejects ? Promise.reject(new Error("The clipboard is held")) : Promise.resolve()
      }
      clipboardMock.content = text
      return Promise.resolve()
    },
    readText: () => Promise.resolve(clipboardMock.content),
  },
}))

describe("app-client-ui/app/shared/clipboardAccess", () =>
{
  beforeEach(() =>
  {
    clipboardMock.content = ""
    clipboardMock.writes = 0
    clipboardMock.held = 0
    clipboardMock.rejects = false
  })

  it("reads what the clipboard holds", async () =>
  {
    clipboardMock.content = "from somewhere else"
    expect(await ClipboardAccess.readText()).toBe("from somewhere else")
  })

  it("writes once when nothing is holding the clipboard", async () =>
  {
    expect(await ClipboardAccess.writeText("landed")).toBe(true)
    expect(clipboardMock.content).toBe("landed")
    expect(clipboardMock.writes).toBe(1)
  })

  // The whole reason this class exists: Chromium's write is silent about a clipboard it could not
  // take, so a single attempt is a copy the user believes in and does not have.
  it("repeats a write another process swallowed, until it sticks", async () =>
  {
    clipboardMock.held = 3
    expect(await ClipboardAccess.writeText("landed late")).toBe(true)
    expect(clipboardMock.content).toBe("landed late")
    expect(clipboardMock.writes).toBe(4)
  })

  it("repeats a write the clipboard refused, the same as one it swallowed", async () =>
  {
    clipboardMock.held = 2
    clipboardMock.rejects = true
    expect(await ClipboardAccess.writeText("landed after refusals")).toBe(true)
    expect(clipboardMock.content).toBe("landed after refusals")
    expect(clipboardMock.writes).toBe(3)
  })

  it("gives up and says so rather than claiming a copy that never happened", async () =>
  {
    clipboardMock.held = Number.MAX_SAFE_INTEGER
    expect(await ClipboardAccess.writeText("never lands")).toBe(false)
    expect(clipboardMock.content).toBe("")
  })
})
