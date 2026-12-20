import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { AgentTaskSpec } from '../../../lib-orchestrator/agentTasks/agentTasksApi.types.js'
import type { SessionRecordsStore } from '../../../lib-orchestrator/sessionManager/worktreeSessionRecords.js'
import type { SmokeSvnActions, SmokeTaskOutcome } from '../../smoke/svnWorktreeHarness.js'
import type { WtScenarioContext } from '../wtScenarioRegistry.js'

export type ScriptedAgentMode =
  | 'take-incoming'
  | 'keep-mine'
  | 'quota'
  | 'hang'
  | 'leaves-markers'
  | 'edits-outside-set'
  | 'edits-main-copy'
  | 'deletes-test'
  | 'prompt-wait'
  | 'long-turn'

export interface AgentModeTaskOptions {
  readonly actions: SmokeSvnActions
  readonly records: SessionRecordsStore
  readonly paths?: readonly string[]
  readonly partialEdit?: { readonly relativePath: string; readonly content: string }
  readonly quotaReason?: string
  readonly confirmed?: boolean
  readonly outsidePath?: string
  readonly mainCopyPath?: string
  readonly testPath?: string
  readonly onModeRun?: (spec: AgentTaskSpec, runId: string) => Promise<void>
}

/**
 * Seam `scripted-agent-modes`: stand-in merger, resolver, helper and worker modes.
 * Every test using a mode records it on its scenario context via `AgentModes.record`.
 */
export class AgentModes {
  static readonly allModesConst: readonly ScriptedAgentMode[] = [
    'take-incoming',
    'keep-mine',
    'quota',
    'hang',
    'leaves-markers',
    'edits-outside-set',
    'edits-main-copy',
    'deletes-test',
    'prompt-wait',
    'long-turn',
  ]

  static record(t: WtScenarioContext, mode: ScriptedAgentMode): void {
    t.agent('scripted-agent', mode)
  }

  /** Interactive prompt screen lines that read as waiting for user input without an active turn. */
  static promptWaitScreen(agent: 'claude' | 'codex' | 'antigravity'): string[] {
    switch (agent) {
      case 'antigravity':
        return [
          '  Do you trust the contents of this project?',
          '  > 1. Yes, I trust this folder',
          '    2. No, exit',
          '  ↑/↓ Navigate · enter Confirm',
        ]
      case 'claude':
        return [
          '  Do you want to proceed?',
          '  ❯ 1. Yes',
          '    2. No',
          '  Esc to cancel',
        ]
      case 'codex':
        return [
          '  Do you trust the contents of this directory?',
          '  › 1. Yes, continue',
          '    2. No, quit',
        ]
      default:
        throw new Error(`Unknown agent: ${JSON.stringify(agent satisfies never)}`)
    }
  }

  /** Creates a `SmokeSvnActions.onTask` handler for the given scripted agent mode. */
  static taskHandler(
    mode: ScriptedAgentMode,
    options: AgentModeTaskOptions,
  ): (spec: AgentTaskSpec, runId: string) => Promise<SmokeTaskOutcome> {
    return async (spec, runId) => {
      await options.onModeRun?.(spec, runId)
      const parentId = spec.link.parentSessionId
      if (parentId === null) throw new Error('Scripted agent task requires a parentSessionId')
      switch (mode) {
        case 'take-incoming': {
          const targets = options.paths ?? AgentModes.openTextPaths(options.records, parentId)
          for (const path of targets) {
            const settled = await options.actions.flow.resolveConflict(parentId, {
              path,
              option: 'take-incoming',
              confirm: false,
              requestedBy: 'cli',
              by: 'merger',
            })
            if (!settled.ok) throw new Error(`take-incoming refused for ${path}: ${settled.detail}`)
          }
          return { verdict: { kind: 'succeeded' }, settleMerged: false }
        }
        case 'keep-mine': {
          const targets = options.paths ?? AgentModes.openTextPaths(options.records, parentId)
          for (const path of targets) {
            const settled = await options.actions.flow.resolveConflict(parentId, {
              path,
              option: 'keep-mine',
              confirm: false,
              requestedBy: 'cli',
              by: 'merger',
            })
            if (!settled.ok) throw new Error(`keep-mine refused for ${path}: ${settled.detail}`)
          }
          return { verdict: { kind: 'succeeded' }, settleMerged: false }
        }
        case 'quota': {
          if (options.partialEdit !== undefined) {
            const full = join(spec.cwd, options.partialEdit.relativePath)
            await mkdir(dirname(full), { recursive: true })
            await writeFile(full, options.partialEdit.content, 'utf8')
          }
          return {
            verdict: { kind: 'failed', reason: options.quotaReason ?? 'claude quota exceeded (429 usage limit reached)' },
            confirmed: options.confirmed ?? true,
            settleMerged: false,
          }
        }
        case 'hang':
          return { stayLive: true, confirmed: true }
        case 'leaves-markers': {
          const targets = options.paths ?? AgentModes.openTextPaths(options.records, parentId)
          for (const path of targets)
            await writeFile(join(spec.cwd, path), '<<<<<<< .mine\nworker line\n=======\nincoming line\n>>>>>>> .r2\n', 'utf8')
          return { verdict: { kind: 'succeeded' }, settleMerged: false }
        }
        case 'edits-outside-set': {
          const target = join(spec.cwd, options.outsidePath ?? 'delete.txt')
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, 'edited outside conflict set\n', 'utf8')
          return { verdict: { kind: 'succeeded' }, settleMerged: false }
        }
        case 'edits-main-copy': {
          if (options.mainCopyPath === undefined) throw new Error('edits-main-copy mode requires options.mainCopyPath')
          await writeFile(options.mainCopyPath, 'stray edit in main copy\n', 'utf8')
          return { verdict: { kind: 'succeeded' }, settleMerged: false }
        }
        case 'deletes-test': {
          const target = join(spec.cwd, options.testPath ?? 'a.test.ts')
          await rm(target, { force: true })
          return { verdict: { kind: 'succeeded' }, settleMerged: false }
        }
        case 'prompt-wait':
          return { stayLive: true, confirmed: false }
        case 'long-turn':
          return { stayLive: true, confirmed: true }
        default:
          throw new Error(`Unknown scripted agent mode: ${JSON.stringify(mode satisfies never)}`)
      }
    }
  }

  private static openTextPaths(records: SessionRecordsStore, parentId: string): string[] {
    const entries = records.get(parentId)?.worktreeLifecycle?.syncConflictSet?.entries ?? []
    return entries
      .filter((entry) => entry.state !== 'settled' && (entry.kind === 'text' || entry.kind === 'diverged'))
      .map((entry) => entry.path)
  }
}
