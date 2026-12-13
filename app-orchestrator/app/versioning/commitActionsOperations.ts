import { z } from 'zod'

import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import type { CommitActionsRunner } from './commitActionsRunner'
import type { VersioningCommitMessageStore } from './versioningCommitMessageStore'

/**
 * The local operations the reviews and Session actions use for commit actions. They stay off the
 * peer protocol and off the review draft, which older peers validate strictly.
 */
export class CommitActionsOperations {
  private readonly messages: Pick<VersioningCommitMessageStore, 'actionsOf' | 'setChecked' | 'setChoice'>
  private readonly runner: Pick<CommitActionsRunner, 'runs' | 'retry' | 'choicesOf'>
  private readonly changed: () => void

  constructor(messages: Pick<VersioningCommitMessageStore, 'actionsOf' | 'setChecked' | 'setChoice'>,
    runner: Pick<CommitActionsRunner, 'runs' | 'retry' | 'choicesOf'>, changed: () => void) {
    this.messages = messages
    this.runner = runner
    this.changed = changed
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    const text = z.string().min(1).max(32_768)
    op('commitActions.read', { kind: 'read', description: "Read a session's commit actions: its proposal's for one root, and their runs.",
      input: z.strictObject({ sessionId: text, scopeRoot: text.optional() }),
      run: async (body) => ({ ok: true, value: {
        proposal: body.scopeRoot === undefined ? [] : await Promise.all(this.messages.actionsOf(body.sessionId, body.scopeRoot).map(async (entry) => {
          const choices = await this.runner.choicesOf(entry).catch(() => undefined)
          return { id: entry.action.id, kind: entry.action.kind, title: entry.action.title, checked: entry.checked,
            ...(choices === undefined ? {} : { choices }) }
        })),
        runs: this.runner.runs(body.sessionId, body.scopeRoot),
      } }) })
    op('commitActions.check', { kind: 'write', description: 'Check or uncheck one commit action of a proposal before its commit.',
      input: z.strictObject({ sessionId: text, scopeRoot: text, actionId: text, checked: z.boolean() }),
      run: async (body) => {
        if (!this.messages.setChecked(body.sessionId, body.scopeRoot, body.actionId, body.checked))
          return { ok: false, error: { code: 'not-found', detail: 'The proposal no longer has this commit action' } }
        this.changed()
        return { ok: true, value: { checked: body.checked } }
      } })
    op('commitActions.checkChoice', { kind: 'write', description: 'Check or uncheck one sub-choice of a commit action before its commit.',
      input: z.strictObject({ sessionId: text, scopeRoot: text, actionId: text, choiceId: z.string().min(1).max(64), checked: z.boolean() }),
      run: async (body) => {
        if (!this.messages.setChoice(body.sessionId, body.scopeRoot, body.actionId, body.choiceId, body.checked))
          return { ok: false, error: { code: 'not-found', detail: 'The proposal no longer has this commit action' } }
        this.changed()
        return { ok: true, value: { checked: body.checked } }
      } })
    op('commitActions.retry', { kind: 'write', description: 'Run one failed, skipped or unknown commit action again.',
      input: z.strictObject({ runId: text, actionId: text }),
      run: async (body) => {
        const answer = this.runner.retry(body.runId, body.actionId)
        return answer.ok ? { ok: true, value: { started: true } } : { ok: false, error: { code: 'conflict', detail: answer.detail } }
      } })
  }
}
