import { tmpdir } from "node:os"

import { dialog } from "electron"

import { CommandInvoker } from "../../../lib-orchestrator/shared/commandInvoker"
import type { GatewayLockHolder } from "../../../lib-orchestrator/shared/processWire.types"

/** Asked before any window exists, when the gateway lock names a process that is still running. */
export class GatewayLockPrompt
{
  private static readonly lookupTimeoutMsConst = 5_000

  static async ask(holder: GatewayLockHolder, commands: Pick<CommandInvoker, "run"> = new CommandInvoker()): Promise<boolean>
  {
    const name = await GatewayLockPrompt.processName(holder.pid, commands)
    const answer = await dialog.showMessageBox({
      type: "warning",
      title: "Jamat could not start",
      message: "Another process holds the lock of this Jamat profile",
      detail: `Lock holder: ${name ?? "unknown program"} (PID ${holder.pid})\n\n`
        + "If this is not Jamat, the lock is left over from a Jamat that did not shut down cleanly, "
        + "and it is safe to release it.\n\n"
        + "If it is a running Jamat, quit it first. Two instances on one profile can overwrite each other's data. "
        + "Releasing the lock does not stop the other process.",
      buttons: ["Release Lock and Start", "Quit"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    })
    return answer.response === 0
  }

  /** Null when the system does not answer: the question is asked anyway, with the PID alone. */
  private static async processName(pid: number, commands: Pick<CommandInvoker, "run">): Promise<string | null>
  {
    const windows = process.platform === "win32"
    const outcome = await commands.run({
      command: windows ? "tasklist.exe" : "ps",
      args: windows ? ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"] : ["-p", String(pid), "-o", "comm="],
      cwd: tmpdir(),
      env: process.env,
      timeoutMs: GatewayLockPrompt.lookupTimeoutMsConst,
    })
    if (outcome.failure !== null || outcome.code !== 0) return null
    // tasklist reports "no such process" as a plain sentence with exit code 0.
    const name = windows ? /^"([^"]+)","\d+"/m.exec(outcome.stdout)?.[1] : outcome.stdout.trim()
    return name || null
  }
}
