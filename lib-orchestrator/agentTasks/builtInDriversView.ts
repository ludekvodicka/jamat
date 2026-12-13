import { join } from 'node:path'
import type { AgentTaskDriver, AgentTaskDriverRegistry } from './agentTaskDriver.types'
import { AntigravityTaskDriver } from './antigravity/antigravityTaskDriver'
import type { AntigravityNodeRuntime } from './antigravity/antigravityPolicyHook'
import { ClaudeTaskDriver } from './claude/claudeTaskDriver'
import { CodexTaskDriver } from './codex/codexTaskDriver'
import { DriverRegister } from './shared/driverRegister'

export { DriverRegister }

export interface BuiltInDriversDeps {
  register: DriverRegister
  /** Where each driver looks up its CLI. */
  environment: NodeJS.ProcessEnv
  /** The agent tasks directory; the agy driver keeps its config directory and per-task policy files under it. */
  directory: string
  /** The person's agy store, `AntigravityConfigHome.resolve()`. */
  antigravityStore: () => string
  /** The Node runtime used to execute helper hook scripts. */
  node: () => AntigravityNodeRuntime
  report(message: string): void
}

export interface BuiltInDriversRegistry extends AgentTaskDriverRegistry {
  /** Runs startup preparation for built-in drivers (for example, the agy policy hook preflight). */
  prepare(): Promise<void>
}

/**
 * The only file that names a concrete driver (D1, `.axcheck.json` area rule `agent-task-drivers`):
 * the composition root takes its registry and the facade never learns which drivers exist.
 */
export class BuiltInDriversView {
  /** The register of every driver process, in the agent tasks directory; sweep it before any task loads (D6). */
  static register(directory: string, report: (message: string) => void): DriverRegister {
    return new DriverRegister(join(directory, DriverRegister.fileNameConst), report)
  }

  static create(deps: BuiltInDriversDeps): BuiltInDriversRegistry {
    const antigravity = new AntigravityTaskDriver(deps)
    const drivers: AgentTaskDriver[] = [new ClaudeTaskDriver(deps), new CodexTaskDriver(deps), antigravity]
    return {
      of: (agentId) => drivers.find((driver) => driver.agentId === agentId) ?? null,
      prepare: async () => { await antigravity.prepare() },
    }
  }
}
