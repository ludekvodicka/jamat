import { z } from 'zod'

import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import type {
  SessionNotifier,
  SessionNotifyPort,
} from '../../../lib-orchestrator/sessionManager/sessionManager'

export class SessionNotifyOperations {
  private readonly notifier: Pick<SessionNotifier, 'blockedOf' | 'dismiss' | 'deliverNow'>
  private readonly delivery: Pick<SessionNotifyPort, 'readDraft' | 'clearDraft'>

  constructor(
    notifier: Pick<SessionNotifier, 'blockedOf' | 'dismiss' | 'deliverNow'>,
    delivery: Pick<SessionNotifyPort, 'readDraft' | 'clearDraft'>,
  ) {
    this.notifier = notifier
    this.delivery = delivery
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('sessions.notifyAction', {
      kind: 'write',
      description: 'Read a blocking draft, deliver a blocked wake now, or dismiss a blocked wake.',
      input: z.strictObject({
        sessionId: RemoteControlZod.text(),
        id: RemoteControlZod.text(),
        action: z.enum(['read-draft', 'send-now', 'dismiss']),
        clearDraft: z.string().optional(),
      }),
      run: async (body) => {
        if (body.action === 'read-draft') {
          const exists = this.notifier.blockedOf(body.sessionId).some((entry) => entry.id === body.id)
          if (!exists) return { ok: false, error: { code: 'not-found', detail: 'Blocked wake not found' } }
          const read = await this.delivery.readDraft(body.sessionId)
          if (!read.ok) return { ok: false, error: { code: read.code, detail: read.detail } }
          return { ok: true, value: { ok: true, draft: read.draft } }
        } else if (body.action === 'dismiss') {
          const outcome = await this.notifier.dismiss(body.sessionId, body.id)
          if (outcome === 'not-found') return { ok: false, error: { code: 'not-found', detail: 'Blocked wake not found' } }
          else if (outcome === 'dismissed') return { ok: true, value: { ok: true, outcome: 'dismissed' } }
          else throw new Error(`Unknown dismiss outcome: ${JSON.stringify(outcome satisfies never)}`)
        } else if (body.action === 'send-now') {
          // Verify the wake still exists before erasing a draft so a stale click never clears user text.
          const exists = this.notifier.blockedOf(body.sessionId).some((entry) => entry.id === body.id)
          if (!exists) return { ok: false, error: { code: 'not-found', detail: 'Blocked wake not found' } }
          if (body.clearDraft !== undefined) {
            const cleared = await this.delivery.clearDraft(body.sessionId, body.clearDraft)
            if (!cleared.ok) return { ok: false, error: { code: cleared.code, detail: cleared.detail } }
          }
          const outcome = await this.notifier.deliverNow(body.sessionId, body.id)
          if (outcome === 'not-found') return { ok: false, error: { code: 'not-found', detail: 'Blocked wake not found' } }
          else if (outcome === 'delivered' || outcome === 'typed' || outcome === 'deferred' || outcome === 'gone')
            return { ok: true, value: { ok: true, outcome } }
          else throw new Error(`Unknown deliverNow outcome: ${JSON.stringify(outcome satisfies never)}`)
        } else throw new Error(`Unknown notifyAction: ${JSON.stringify(body.action satisfies never)}`)
      },
    })
  }
}
