import type { SessionFinishPress, SessionsOpResult } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types.js'
import type { WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'

export type SecondClientCaller = 'window' | 'cli' | 'peer'

/**
 * Seam `second-client`: dispatches concurrent or interleaved Finish presses from different callers
 * (`window`, `cli`, `peer`) onto one harness (never two drivers over one records file).
 */
export class SecondClient {
  private readonly harness: WtScenarioHarness

  constructor(harness: WtScenarioHarness) {
    this.harness = harness
  }

  async press(
    caller: SecondClientCaller,
    sessionId: string,
    press: Omit<SessionFinishPress, 'requestedBy'>,
  ): Promise<SessionsOpResult<{ actionId: string | null; joined?: true }>> {
    return this.harness.actions.flow.start(sessionId, { ...press, requestedBy: caller })
  }

  async concurrentStart(
    sessionId: string,
    left: SecondClientCaller,
    right: SecondClientCaller,
    press: Omit<SessionFinishPress, 'requestedBy'> = { choice: 'commit' },
  ): Promise<[SessionsOpResult<{ actionId: string | null; joined?: true }>, SessionsOpResult<{ actionId: string | null; joined?: true }>]> {
    const results = await Promise.all([
      this.press(left, sessionId, press),
      this.press(right, sessionId, press),
    ])
    await this.harness.actions.settled()
    return results
  }
}
