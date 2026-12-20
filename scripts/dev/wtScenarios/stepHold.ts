import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface StepHoldGate {
  readonly path: string
  isHeld(): boolean
  release(): Promise<void>
}

/**
 * Seam `step-hold`: gate files that hold a running step, check, hook or stand-in worker until released.
 */
export class StepHold {
  static async create(root: string, name: string): Promise<StepHoldGate> {
    const dir = join(root, 'holds')
    await mkdir(dir, { recursive: true })
    const safe = name.replace(/[^a-zA-Z0-9._-]/g, '-')
    const gatePath = join(dir, `${safe}.gate`)
    await writeFile(gatePath, `${name}\n`, 'utf8')
    return {
      path: gatePath,
      isHeld: () => existsSync(gatePath),
      release: async () => {
        await rm(gatePath, { force: true })
      },
    }
  }

  /** A shell-safe node command that waits while `gatePath` exists (bounded to 120 s) and exits with `exitCode`. */
  static waitCommand(gatePath: string, exitCode = 0, line?: string): string {
    const body = [
      line === undefined ? '' : `console.log(${JSON.stringify(line)});`,
      `const fs = require('node:fs');`,
      `const gate = ${JSON.stringify(gatePath)};`,
      `const end = Date.now() + 120000;`,
      `const tick = () => { if (!fs.existsSync(gate) || Date.now() >= end) process.exit(${exitCode}); setTimeout(tick, 50); };`,
      `tick();`,
    ].join(' ')
    return `node -e ${JSON.stringify(body)}`
  }
}
