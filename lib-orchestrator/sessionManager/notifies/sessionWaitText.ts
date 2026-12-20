import { SessionLimits } from '../sessionLimits'
import type { AutomationState } from '../sessionManagerApi.types'
import type { SessionWaitTrigger } from './sessionWaits.types'

/**
 * Formats neutral, structured single-line wake messages for `SessionWaits` triggers.
 * Every line stays strictly within `SessionLimits.worktreeNotifyCharacters` (800 chars)
 * and never embeds untrusted tracker comment bodies.
 */
export class SessionWaitText {
  private static readonly ellipsisConst = '...'

  static forTicket(
    displayRef: string,
    url: string,
    revisions: readonly string[] | undefined,
    note: string | undefined,
  ): string {
    const cleanRef = SessionWaitText.clean(displayRef)
    const cleanUrl = SessionWaitText.clean(url)
    const cleanRevs = (revisions ?? []).map(SessionWaitText.clean).filter((value) => value.length > 0)
    const revPart = cleanRevs.length > 0 ? ` (${cleanRevs.join(', ')})` : ''
    const base = `[Jamat wake] Ticket ${cleanRef} is closed${revPart}: ${cleanUrl}`
    return SessionWaitText.joinWithNote(base, note)
  }

  static forSession(
    watchedLabel: string,
    reason: { kind: 'ended' } | { kind: 'state'; state: AutomationState },
    note: string | undefined,
  ): string {
    const cleanLabel = SessionWaitText.clean(watchedLabel)
    let detail: string
    if (reason.kind === 'ended') detail = 'ended'
    else if (reason.kind === 'state') detail = `entered state ${reason.state}`
    else throw new Error(`Unknown session wake reason: ${JSON.stringify(reason satisfies never)}`)
    const base = `[Jamat wake] Watched session ${cleanLabel} ${detail}.`
    return SessionWaitText.joinWithNote(base, note)
  }

  static forSvnRev(
    url: string,
    revision: number,
    afterRevision: number,
    note: string | undefined,
  ): string {
    const cleanUrl = SessionWaitText.clean(url)
    const base = `[Jamat wake] SVN ${cleanUrl} reached r${revision} (after r${afterRevision}).`
    return SessionWaitText.joinWithNote(base, note)
  }

  static forPlan(
    path: string,
    items: readonly string[] | undefined,
    note: string | undefined,
  ): string {
    const cleanPath = SessionWaitText.clean(path)
    const cleanItems = (items ?? []).map(SessionWaitText.clean).filter((value) => value.length > 0)
    const itemsPart = cleanItems.length > 0 ? ` (${cleanItems.join(', ')})` : ''
    const base = `[Jamat wake] Plan ${cleanPath}${itemsPart} settled.`
    return SessionWaitText.joinWithNote(base, note)
  }

  static forTimer(
    trigger: Extract<SessionWaitTrigger, { kind: 'timer' }>,
    attempt: number,
    note: string | undefined,
  ): string {
    let base: string
    if (trigger.mode === 'every') base = `[Jamat wake] Scheduled check (attempt ${attempt}/${trigger.maxAttempts}).`
    else if (trigger.mode === 'after' || trigger.mode === 'at') base = '[Jamat wake] Timer reached.'
    else throw new Error(`Unknown timer mode: ${JSON.stringify(trigger.mode satisfies never)}`)
    return SessionWaitText.joinWithNote(base, note)
  }

  private static joinWithNote(base: string, note: string | undefined): string {
    const max = SessionLimits.worktreeNotifyCharacters
    const cleanBase = SessionWaitText.clean(base)
    const cleanNote = note === undefined ? '' : SessionWaitText.clean(note)
    if (cleanBase.length >= max) return SessionWaitText.truncate(cleanBase, max)
    if (cleanNote.length === 0) return cleanBase
    const prefix = `${cleanBase} Note: `
    if (prefix.length >= max) return SessionWaitText.truncate(cleanBase, max)
    const remaining = max - prefix.length
    return `${prefix}${SessionWaitText.truncate(cleanNote, remaining)}`
  }

  private static truncate(value: string, max: number): string {
    if (value.length <= max) return value
    if (max <= SessionWaitText.ellipsisConst.length) return value.slice(0, max)
    return `${value.slice(0, max - SessionWaitText.ellipsisConst.length)}${SessionWaitText.ellipsisConst}`
  }

  private static clean(value: string): string {
    return value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  }
}
