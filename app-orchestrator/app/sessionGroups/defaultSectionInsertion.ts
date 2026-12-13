import { existsSync } from 'node:fs'
import { dirname } from 'node:path'

import { AtomicJsonFile } from '../../../lib-orchestrator/shared/atomicJsonFile'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import type { SessionGroup } from '../../../lib-orchestrator/clientApi/sessionsGroupsState'
import type { SessionGroupsOperations } from './sessionGroupsOperations'

export type DefaultSectionInsertionResult =
  | { ok: true; outcome: 'inserted' | 'present' | 'full' | 'done-before' }
  | { ok: false; detail: string }

export interface DefaultSectionInsertionDeps {
  sections: Pick<SessionGroupsOperations, 'insertDefault'>
  /** One of `SessionsGroupsState.defaultsConst`. */
  section: SessionGroup
  /** Its own file in `OrchestratorPaths`: present once this profile's list was handled. */
  markerFile: string
  log(message: string): void
  report(message: string): void
}

/**
 * Transition (dormant register): a section that joined the defaults later (Tickets, Scheduled sessions)
 * enters a stored `sessionGroups` list once, right above Pinned. The marker file makes it once: a person
 * who removes the section afterwards hides it for good, and adding a section under its title brings it
 * back. A computer on the defaults already has it and only gets the marker. A failed save writes no
 * marker, so the next start tries again.
 */
export class DefaultSectionInsertion {
  private readonly deps: DefaultSectionInsertionDeps

  constructor(deps: DefaultSectionInsertionDeps) { this.deps = deps }

  async start(): Promise<void> {
    try {
      const result = await this.run()
      if (!result.ok)
        this.deps.report(`Session section ${this.deps.section}: insertion stopped, the next start tries again: ${result.detail}`)
      else if (result.outcome === 'inserted')
        this.deps.log(`session section ${this.deps.section}: added above Pinned in the stored session groups`)
      else if (result.outcome === 'full')
        this.deps.log(`session section ${this.deps.section}: not added, the stored session groups are full`)
    } catch (error) {
      this.deps.report(`Session section ${this.deps.section}: insertion failed, the next start tries again: ${ErrorText.of(error)}`)
    }
  }

  async run(): Promise<DefaultSectionInsertionResult> {
    if (existsSync(this.deps.markerFile)) return { ok: true, outcome: 'done-before' }
    const result = await this.deps.sections.insertDefault(this.deps.section)
    if (!result.ok) return { ok: false, detail: result.detail }
    await AtomicJsonFile.ensureDirectoryAsync(dirname(this.deps.markerFile))
    await AtomicJsonFile.writeAsync(this.deps.markerFile, { outcome: result.outcome, at: new Date().toISOString() })
    return { ok: true, outcome: result.outcome }
  }
}
