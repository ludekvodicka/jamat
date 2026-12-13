/**
 * How long `pnpm dev` waits after the last saved main-process or preload input before it rebuilds
 * and restarts Electron. Rollup's `buildDelay` starts its timer again on every change, so a run of
 * saves, such as an agent editing one file after another, restarts Jamat once after the edits went
 * quiet instead of every few seconds. The renderer keeps its own hot update and never waits.
 *
 * `off` turns the watch off: main, preload and both utilities build once at startup, and a change
 * reaches the client only through an explicit restart (Debug → Restart App, `jamat-cli app restart`),
 * whose new pipeline builds again. A timed restart can land in the middle of a worktree Finish.
 */
export class DevRestartQuiet {
  static readonly variableConst = 'JAMAT_V3_DEV_RESTART_QUIET_SECONDS'
  static readonly offConst = 'off'
  static readonly defaultSecondsConst = 60
  static readonly maxSecondsConst = 3_600

  /** Rollup's watch options for main and preload; `null` is no watch. */
  static watchOf(env: Readonly<Record<string, string | undefined>>): { buildDelay: number } | null {
    const milliseconds = DevRestartQuiet.millisecondsOf(env)
    return milliseconds === null ? null : { buildDelay: milliseconds }
  }

  /** 0 rebuilds on every save, `off` never. A value that is not whole seconds or `off` stops `pnpm dev` with its name. */
  static millisecondsOf(env: Readonly<Record<string, string | undefined>>): number | null {
    const raw = env[DevRestartQuiet.variableConst]
    if (raw === undefined || raw.trim() === '') return DevRestartQuiet.defaultSecondsConst * 1_000
    if (raw.trim().toLowerCase() === DevRestartQuiet.offConst) return null
    const seconds = Number(raw)
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > DevRestartQuiet.maxSecondsConst)
      throw new Error(`${DevRestartQuiet.variableConst} must be whole seconds from 0 to ${DevRestartQuiet.maxSecondsConst} or "${DevRestartQuiet.offConst}", not ${JSON.stringify(raw)}`)
    return seconds * 1_000
  }
}
