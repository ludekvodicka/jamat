import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, resolve } from 'node:path'

import type { TicketPlanOpened, TicketPlanOpenRequest } from '../../../lib-orchestrator/clientApi/appOperationMap'
import { FileViewer } from '../../../lib-orchestrator/fileViewer/fileViewer'
import type { RemoteControlStepResult } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlOutcome } from '../../../lib-orchestrator/remoteControl/remoteControlOutcome'
import type { SessionManager } from '../../../lib-orchestrator/sessionManager/sessionManager'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare'
import type { TicketOpener } from '../../../lib-orchestrator/snapins/builtInSnapinsView'
import type { TerminalDetector } from '../../../lib-orchestrator/terminalDetector/terminalDetector'
import type { SnapinOpener } from './snapinsOperations'

export interface TicketPlanOpenerDeps {
  sessions: Pick<SessionManager, 'workingContext' | 'catalogProject'>
  viewer: Pick<FileViewer, 'openDetected' | 'release'>
  detector: Pick<TerminalDetector, 'markOpened'>
  tickets: Pick<TicketOpener, 'boundProjectPath' | 'focusPlan'>
  openSnapin: SnapinOpener
}

/**
 * Resolves a sessions-tree plan row click (applications/Jamat#123): opens the plan file inside the
 * project's main copy (or one of the plan's session directories, with `.aidocs/completed/plans/`
 * fallback for archived plans), and falls back to the Tickets snap-in filtered to that plan when
 * no reachable file exists inside those roots.
 */
export class TicketPlanOpener {
  private static readonly ownerIdConst = 'tickets-plan-open'
  private readonly sessions: TicketPlanOpenerDeps['sessions']
  private readonly viewer: TicketPlanOpenerDeps['viewer']
  private readonly detector: TicketPlanOpenerDeps['detector']
  private readonly tickets: TicketPlanOpenerDeps['tickets']
  private readonly openSnapin: SnapinOpener

  constructor(deps: TicketPlanOpenerDeps) {
    this.sessions = deps.sessions
    this.viewer = deps.viewer
    this.detector = deps.detector
    this.tickets = deps.tickets
    this.openSnapin = deps.openSnapin
  }

  async open(request: TicketPlanOpenRequest): Promise<RemoteControlStepResult<TicketPlanOpened>> {
    const file = await this.resolveFile(request)
    if (file !== null) return { ok: true, value: file }
    if (request.tracker === '')
      return { ok: false, error: { code: 'operation-failed', detail: `${request.path} is not reachable from the plan's sessions` } }
    if (!this.tickets.focusPlan)
      return { ok: false, error: { code: 'operation-failed', detail: 'The Tickets source is unavailable' } }
    const focused = await this.tickets.focusPlan({ tracker: request.tracker, project: request.project, path: request.path })
    if (!focused.ok) return RemoteControlOutcome.of(focused)
    const opened = await this.openSnapin('tickets', focused.value.scope, focused.value.title)
    if (!opened.ok) return opened
    return { ok: true, value: { kind: 'snapin', panelId: opened.value.panelId } }
  }

  private async resolveFile(request: TicketPlanOpenRequest): Promise<Extract<TicketPlanOpened, { kind: 'file' }> | null> {
    const trimmed = request.path.trim()
    if (trimmed.length === 0) return null
    const mainRoots: string[] = []
    const sessionRoots: string[] = []
    let anchorSessionId: string | null = null
    for (const sessionId of request.sessionIds) {
      const working = await this.sessions.workingContext(sessionId)
      if (working.ok) {
        anchorSessionId ??= sessionId
        sessionRoots.push(working.value.cwd)
      }
      const catalog = await this.sessions.catalogProject(sessionId)
      if (catalog.ok && catalog.value !== null) mainRoots.push(catalog.value)
    }
    if (anchorSessionId === null) return null
    const bound = request.tracker === '' ? null : await this.tickets.boundProjectPath?.(request.tracker, request.project) ?? null
    if (bound !== null) mainRoots.push(bound)
    const roots = TicketPlanOpener.uniqueRoots([...mainRoots, ...sessionRoots])
    const candidates = TicketPlanOpener.planPathCandidates(trimmed)
    for (const root of roots) {
      let rootReal: string
      try { rootReal = await realpath(root) }
      catch { continue }
      for (const candidate of candidates) {
        const requested = isAbsolute(candidate) ? resolve(candidate) : resolve(rootReal, candidate)
        const realPath = await TicketPlanOpener.existingFile(requested)
        if (realPath === null || !PathCompare.isInside(rootReal, realPath)) continue
        const opened = await this.viewer.openDetected(TicketPlanOpener.ownerIdConst, anchorSessionId, null, realPath)
        if (!opened.ok) continue
        try {
          this.detector.markOpened(opened.value.path, 'file')
          return {
            kind: 'file',
            source: opened.value.source,
            documentKey: FileViewer.panelKeyOf('plan', opened.value.path),
            title: opened.value.name,
          }
        } finally {
          this.viewer.release(TicketPlanOpener.ownerIdConst, opened.value.documentId)
        }
      }
    }
    return null
  }

  /** Completed plans move from `.aidocs/plans/` to `.aidocs/completed/plans/` while tickets keep the original link. */
  static planPathCandidates(raw: string): string[] {
    if (isAbsolute(raw)) {
      // An absolute plan path of a plan source: the archive copy is a fallback too.
      const normalized = raw.replaceAll('\\', '/')
      const at = normalized.lastIndexOf('/.aidocs/plans/')
      return at < 0 ? [raw] : [raw, `${normalized.slice(0, at)}/.aidocs/completed/plans/${normalized.slice(at + '/.aidocs/plans/'.length)}`]
    }
    const normalized = raw.replaceAll('\\', '/').replace(/^\.\//, '')
    if (normalized.startsWith('.aidocs/plans/'))
      return [raw, `.aidocs/completed/plans/${normalized.slice('.aidocs/plans/'.length)}`]
    return [raw]
  }

  private static uniqueRoots(roots: readonly string[]): string[] {
    const seen = new Set<string>()
    const unique: string[] = []
    for (const root of roots) {
      const key = PathCompare.comparable(resolve(root))
      if (seen.has(key)) continue
      seen.add(key)
      unique.push(root)
    }
    return unique
  }

  private static async existingFile(requested: string): Promise<string | null> {
    let resolved: string
    try { resolved = await realpath(requested) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if ((code === 'ENOENT' || code === 'ENOTDIR') && extname(requested) === '') {
        try { resolved = await realpath(`${requested}.md`) }
        catch { return null }
      } else return null
    }
    try { return (await stat(resolved)).isFile() ? resolved : null }
    catch { return null }
  }
}
