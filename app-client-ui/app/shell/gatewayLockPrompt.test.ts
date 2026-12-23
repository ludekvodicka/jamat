import { beforeEach, describe, expect, it, vi } from "vitest"

import type { CommandOutcome } from "../../../lib-orchestrator/shared/commandInvoker.types"
import { GatewayLockPrompt } from "./gatewayLockPrompt"

const electronMock = vi.hoisted(() => ({ response: 0, details: [] as string[] }))
vi.mock("electron", () => ({ dialog: {
  showMessageBox: (options: { detail: string }) =>
  {
    electronMock.details.push(options.detail)
    return Promise.resolve({ response: electronMock.response })
  },
} }))

const holder = { pid: 4716, token: "token" }
function commands(outcome: Partial<CommandOutcome>)
{
  return { run: () => Promise.resolve({ code: 0, stdout: "", stderr: "", failure: null, ...outcome }) }
}

describe("GatewayLockPrompt", () =>
{
  beforeEach(() => { electronMock.details = [] })

  it.each([[0, true], [1, false]])("answers button %s with %s", async (response, released) =>
  {
    electronMock.response = response
    expect(await GatewayLockPrompt.ask(holder, commands({}))).toBe(released)
  })

  it("names the program that holds the lock", async () =>
  {
    const stdout = process.platform === "win32" ? "\r\n\"svchost.exe\",\"4716\",\"Services\",\"0\",\"9 000 K\"\r\n" : "svchost.exe\n"
    await GatewayLockPrompt.ask(holder, commands({ stdout }))
    expect(electronMock.details[0]).toContain("svchost.exe (PID 4716)")
  })

  it("still asks when the program cannot be named", async () =>
  {
    await GatewayLockPrompt.ask(holder, commands({ failure: "timeout", code: -1 }))
    expect(electronMock.details[0]).toContain("unknown program (PID 4716)")
  })
})
