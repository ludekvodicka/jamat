import { ServiceIpcBase } from '../../../lib-orchestrator/clientApi/serviceIpcBase'
import type { AttentionQueue } from './attentionQueue'

export class ServiceAttentionIpc extends ServiceIpcBase<typeof ServiceAttentionIpc.channelsConst> {
  static readonly channelsConst = {
    'attention:get': true,
    'attention:next': true,
    'attention:submitted': true,
  } as const
  private readonly queue: Pick<AttentionQueue, 'snapshot' | 'next' | 'promptSent'>

  constructor(queue: Pick<AttentionQueue, 'snapshot' | 'next' | 'promptSent'>) {
    super()
    this.queue = queue
  }

  initialize(): void {
    this.register('attention:get', () => this.queue.snapshot())
    this.register('attention:next', () => this.queue.next())
    this.register('attention:submitted', () => this.queue.promptSent())
    this.assertComplete(ServiceAttentionIpc.channelsConst)
  }
}
