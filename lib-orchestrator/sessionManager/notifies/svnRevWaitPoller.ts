import { ErrorText } from '../../shared/errorText'
import type { CommandRunner } from '../../shared/commandInvoker.types'
import { SvnWorktreeEvidence } from '../../svn/svnWorktreeEvidence'
import type { SvnInfoEntry } from '../../svn/svn.types'
import type { SessionWaitsStore } from './sessionWaitsStore'
import { SessionWaitText } from './sessionWaitText'

export type SvnRevResolveResult =
  | { ok: true; url: string; lastChangedRevision: number | null; revision: number }
  | { ok: false; detail: string }

export interface SvnRevWaitPollerDeps {
  store: Pick<SessionWaitsStore, 'activeWaits' | 'fireExternal' | 'recordPollSuccess' | 'recordPollError'>
  svn: CommandRunner
  cwd?: string
  now?: () => number
  report: (message: string) => void
  onFired?: () => void
  pollIntervalMs?: number
  commandTimeoutMs?: number
}

interface BackoffState {
  failures: number
  nextAllowedAt: number
}

/**
 * Polls deduplicated remote SVN URLs via batched `svn info --xml --non-interactive` on a ~60 s
 * cadence only while active `svn-rev` waits exist. Never runs `svn update` in any live worktree.
 */
export class SvnRevWaitPoller {
  static readonly pollIntervalMsConst = 60_000
  static readonly maxBackoffMsConst = 30 * 60_000
  static readonly commandTimeoutMsConst = 15_000
  private static readonly remoteUrlPatternConst = /^(?:https?|svn|svn\+ssh|file):\/\//i
  private static readonly permanentErrorPatternConst =
    /E170000|E170001|E215004|E155007|E160013|E200009|doesn't exist|does not exist|not found|Authentication failed|Authorization failed|No more credentials|is not a working copy/i

  private readonly store: SvnRevWaitPollerDeps['store']
  private readonly svn: CommandRunner
  private readonly cwd: string
  private readonly now: () => number
  private readonly report: (message: string) => void
  private readonly onFired: (() => void) | undefined
  private readonly pollIntervalMs: number
  private readonly commandTimeoutMs: number
  private readonly backoff: Map<string, BackoffState>
  private timer: ReturnType<typeof setTimeout> | null
  private running: Promise<void> | null
  private abort: AbortController | null
  private started: boolean

  constructor(deps: SvnRevWaitPollerDeps) {
    this.store = deps.store
    this.svn = deps.svn
    this.cwd = deps.cwd ?? process.cwd()
    this.now = deps.now ?? Date.now
    this.report = deps.report
    this.onFired = deps.onFired
    this.pollIntervalMs = deps.pollIntervalMs ?? SvnRevWaitPoller.pollIntervalMsConst
    this.commandTimeoutMs = deps.commandTimeoutMs ?? SvnRevWaitPoller.commandTimeoutMsConst
    this.backoff = new Map()
    this.timer = null
    this.running = null
    this.abort = null
    this.started = false
  }

  static isRemoteUrl(target: string): boolean {
    return SvnRevWaitPoller.remoteUrlPatternConst.test(target.trim())
  }

  static normalizeUrl(url: string): string {
    return url.trim().replace(/\/+$/, '')
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.arm()
  }

  async stop(): Promise<void> {
    this.started = false
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.abort?.abort()
    this.abort = null
    const inflight = this.running
    if (inflight !== null) await inflight.catch(() => undefined)
  }

  /**
   * Resolves a remote SVN URL or local working-copy path to its remote URL and remote
   * `lastChangedRevision` (`<commit revision>`), failing fast if the target is not a valid SVN WC or URL.
   */
  async resolveTarget(urlOrPath: string, signal?: AbortSignal): Promise<SvnRevResolveResult> {
    const trimmed = urlOrPath.trim()
    if (trimmed.length === 0) return { ok: false, detail: 'SVN URL or path is required' }

    if (SvnRevWaitPoller.isRemoteUrl(trimmed)) {
      const remote = await this.infoFor([SvnRevWaitPoller.normalizeUrl(trimmed)], signal)
      if (!remote.ok) return { ok: false, detail: remote.error }
      const entry = remote.entries[0]
      if (entry === undefined) return { ok: false, detail: `No svn info entry returned for ${trimmed}` }
      return {
        ok: true,
        url: SvnRevWaitPoller.normalizeUrl(entry.url),
        lastChangedRevision: entry.lastChangedRevision,
        revision: entry.revision,
      }
    }

    const local = await this.infoFor([trimmed], signal)
    if (!local.ok) return { ok: false, detail: `Target is not a valid SVN working copy (${trimmed}): ${local.error}` }
    const localEntry = local.entries[0]
    if (localEntry === undefined || !SvnRevWaitPoller.isRemoteUrl(localEntry.url))
      return { ok: false, detail: `Could not resolve remote SVN URL for ${trimmed}` }

    // Query the remote URL for the default baseline revision so an older WC does not resolve immediately (V20).
    const remoteUrl = SvnRevWaitPoller.normalizeUrl(localEntry.url)
    const remote = await this.infoFor([remoteUrl], signal)
    if (!remote.ok) return { ok: false, detail: `Remote SVN URL ${remoteUrl} could not be queried: ${remote.error}` }
    const remoteEntry = remote.entries[0]
    if (remoteEntry === undefined) return { ok: false, detail: `No remote svn info entry returned for ${remoteUrl}` }
    return {
      ok: true,
      url: SvnRevWaitPoller.normalizeUrl(remoteEntry.url),
      lastChangedRevision: remoteEntry.lastChangedRevision,
      revision: remoteEntry.revision,
    }
  }

  /** One single-flight poll pass; spawns zero `svn` processes when no active `svn-rev` waits are due. */
  tick(): Promise<void> {
    this.running ??= this.pass().finally(() => { this.running = null })
    return this.running
  }

  private async pass(): Promise<void> {
    const active = this.store.activeWaits('svn-rev')
    const activeIds = new Set(active.map((wait) => wait.id))
    for (const id of [...this.backoff.keys()])
      if (!activeIds.has(id)) this.backoff.delete(id)
    if (active.length === 0) return

    const now = this.now()
    const due = active.filter((wait) => {
      const state = this.backoff.get(wait.id)
      return state === undefined || now >= state.nextAllowedAt
    })
    if (due.length === 0) return

    const waitsByUrl = new Map<string, typeof due>()
    for (const wait of due) {
      const url = SvnRevWaitPoller.normalizeUrl(wait.trigger.url)
      const list = waitsByUrl.get(url) ?? []
      list.push(wait)
      waitsByUrl.set(url, list)
    }
    const urls = [...waitsByUrl.keys()]

    const controller = new AbortController()
    this.abort = controller
    let anyFired = false

    try {
      const batched = await this.infoFor(urls, controller.signal)
      if (controller.signal.aborted) return

      if (batched.ok) {
        const entryByUrl = new Map<string, SvnInfoEntry>()
        for (const entry of batched.entries) entryByUrl.set(SvnRevWaitPoller.normalizeUrl(entry.url), entry)
        const at = this.now()
        for (const [url, group] of waitsByUrl) {
          const entry = entryByUrl.get(url)
          if (entry === undefined) {
            for (const wait of group) {
              this.backoff.delete(wait.id)
              this.store.recordPollError(wait.id, `URL missing from svn info response: ${url}`, true, at)
            }
            continue
          }
          if (this.applyEntry(group, entry, at)) anyFired = true
        }
      } else if (urls.length === 1) {
        const at = this.now()
        this.applyError(waitsByUrl.get(urls[0]!)!, batched.error, batched.permanent, at)
      } else {
        // One invalid/404 URL fails the batch; fall back sequentially so valid sibling URLs still wake.
        for (const [url, group] of waitsByUrl) {
          if (controller.signal.aborted) break
          const single = await this.infoFor([url], controller.signal)
          if (controller.signal.aborted) break
          const at = this.now()
          if (single.ok && single.entries[0] !== undefined) {
            if (this.applyEntry(group, single.entries[0], at)) anyFired = true
          } else {
            const detail = single.ok ? `URL missing from svn info response: ${url}` : single.error
            const permanent = single.ok ? true : single.permanent
            this.applyError(group, detail, permanent, at)
          }
        }
      }
    } finally {
      if (this.abort === controller) this.abort = null
    }

    if (anyFired) this.onFired?.()
  }

  private applyEntry(
    group: readonly ReturnType<SvnRevWaitPollerDeps['store']['activeWaits']>[number][],
    entry: SvnInfoEntry,
    at: number,
  ): boolean {
    let fired = false
    for (const wait of group) {
      if (wait.trigger.kind !== 'svn-rev') continue
      if (entry.lastChangedRevision !== null && entry.lastChangedRevision > wait.trigger.afterRevision) {
        this.backoff.delete(wait.id)
        const text = SessionWaitText.forSvnRev(wait.trigger.url, entry.lastChangedRevision, wait.trigger.afterRevision, wait.note)
        if (this.store.fireExternal(wait.id, text, at)) fired = true
      } else {
        this.backoff.delete(wait.id)
        this.store.recordPollSuccess(wait.id, at)
      }
    }
    return fired
  }

  private applyError(
    group: readonly ReturnType<SvnRevWaitPollerDeps['store']['activeWaits']>[number][],
    error: string,
    permanent: boolean,
    at: number,
  ): void {
    for (const wait of group) {
      if (permanent) {
        this.backoff.delete(wait.id)
        this.store.recordPollError(wait.id, error, true, at)
      } else this.recordTransient(wait.id, error, at)
    }
  }

  private recordTransient(waitId: string, error: string, at: number): void {
    const previous = this.backoff.get(waitId)
    const failures = (previous?.failures ?? 0) + 1
    const delay = Math.min(
      this.pollIntervalMs * Math.pow(2, failures),
      SvnRevWaitPoller.maxBackoffMsConst,
    )
    this.backoff.set(waitId, { failures, nextAllowedAt: at + delay })
    this.store.recordPollError(waitId, error, false, at)
  }

  private async infoFor(
    targets: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ ok: true; entries: SvnInfoEntry[] } | { ok: false; error: string; permanent: boolean }> {
    try {
      const outcome = await this.svn.run(this.cwd, ['info', '--xml', '--non-interactive', '--', ...targets], {
        timeoutMs: this.commandTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      })
      if (outcome.failure !== null) {
        const failure = outcome.failure
        if (failure === 'timeout' || failure === 'aborted' || failure === 'spawn-failed' || failure === 'output-limit')
          return { ok: false, error: `svn info failed (${failure})`, permanent: false }
        else if (failure === 'command-missing' || failure === 'cwd-missing')
          return { ok: false, error: `svn info unavailable (${failure})`, permanent: true }
        else throw new Error(`Unknown command failure: ${JSON.stringify(failure satisfies never)}`)
      }
      if (outcome.code !== 0) {
        const detail = (outcome.stderr || outcome.stdout || `svn info exited with ${outcome.code}`).trim()
        return { ok: false, error: detail, permanent: SvnRevWaitPoller.permanentErrorPatternConst.test(detail) }
      }
      return { ok: true, entries: SvnWorktreeEvidence.infoEntries(outcome.stdout) }
    } catch (error) {
      const detail = ErrorText.of(error)
      return { ok: false, error: detail, permanent: SvnRevWaitPoller.permanentErrorPatternConst.test(detail) }
    }
  }

  private arm(): void {
    if (!this.started) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.tick()
        .catch((error: unknown) => this.report(`SVN wait poll stopped: ${ErrorText.of(error)}`))
        .finally(() => this.arm())
    }, this.pollIntervalMs)
    this.timer.unref()
  }
}
