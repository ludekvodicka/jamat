import { z } from 'zod'

import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import type { AttentionQueue } from './attentionQueue'

/** The attention queue's debug view for the local CLI. */
export class AttentionOperations {
  private readonly queue: Pick<AttentionQueue, 'debugStatus'>

  constructor(queue: Pick<AttentionQueue, 'debugStatus'>) {
    this.queue = queue
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('attention.debugStatus', {
      kind: 'read',
      description: 'The attention queue (! N): its items, holding, origin, timers and its recent inputs and decisions.',
      input: z.strictObject({}),
      run: async () => ({ ok: true, value: this.queue.debugStatus() }),
    })
  }
}
