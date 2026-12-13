import { existsSync } from 'node:fs'
import { dirname } from 'node:path'

import { AtomicJsonFile } from '../../../lib-orchestrator/shared/atomicJsonFile'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import type { SessionGroupsOperations } from './sessionGroupsOperations'

export type TicketsGroupTitleResult = { ok: true; outcome: 'renamed' | 'kept' | 'absent' | 'done-before' } | { ok: false; detail: string }

export interface TicketsGroupTitleDeps {
  sections: Pick<SessionGroupsOperations, 'retitleTickets'>
  /** `OrchestratorPaths.ticketsGroupTitledFile`: present once this profile's list was handled. */
  markerFile: string
  log(message: string): void
  report(message: string): void
}

/**
 * Transition (dormant register): the tickets section took plan and task sessions on 2026-12-08 and its default title
 * became "Tickets & Plans". A stored list whose tickets section is still titled exactly "Tickets" gets the new title
 * once; a title the person chose stays, and a removed section stays removed. Retire it once every profile has its
 * marker file. A failed save writes no marker, so the next start tries again.
 */
export class TicketsGroupTitle {
  private readonly deps: TicketsGroupTitleDeps

  constructor(deps: TicketsGroupTitleDeps) { this.deps = deps }

  async start(): Promise<void> {
    try {
      const result = await this.run()
      if (!result.ok) this.deps.report(`Tickets section title stopped, the next start tries again: ${result.detail}`)
      else if (result.outcome === 'renamed') this.deps.log('tickets section title: renamed Tickets to Tickets & Plans in the stored session groups')
    } catch (error) {
      this.deps.report(`Tickets section title failed, the next start tries again: ${ErrorText.of(error)}`)
    }
  }

  async run(): Promise<TicketsGroupTitleResult> {
    if (existsSync(this.deps.markerFile)) return { ok: true, outcome: 'done-before' }
    const result = await this.deps.sections.retitleTickets('Tickets', 'Tickets & Plans')
    if (!result.ok) return { ok: false, detail: result.detail }
    await AtomicJsonFile.ensureDirectoryAsync(dirname(this.deps.markerFile))
    await AtomicJsonFile.writeAsync(this.deps.markerFile, { outcome: result.outcome, at: new Date().toISOString() })
    return { ok: true, outcome: result.outcome }
  }
}
