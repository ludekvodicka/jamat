import type { FinishEnding } from '../../../lib-orchestrator/worktrees/worktreeExecution'
import type { SessionProposal, SessionReviewPort } from '../../../lib-orchestrator/sessionManager/sessionReviewPort.types'
import type { SessionsOpErrorCode, SessionsOpResult } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import type { VersioningCommitManager, VersioningCommitProposeResult } from './versioningCommitManager'

/** The session proposal contract over the client's commit drafts. */
export class SessionReviewPortAdapter implements SessionReviewPort {
  private readonly commits: Pick<VersioningCommitManager, 'propose' | 'seed' | 'forgetProposal' | 'proposalOf' | 'proposalEndingOf' | 'proposalUnproven'>

  constructor(commits: Pick<VersioningCommitManager, 'propose' | 'seed' | 'forgetProposal' | 'proposalOf' | 'proposalEndingOf' | 'proposalUnproven'>) {
    this.commits = commits
  }

  async propose(input: { sessionId: string; directory: string; message: string; actions?: readonly unknown[]; ending?: FinishEnding }): Promise<SessionsOpResult<SessionProposal>> {
    const result = input.ending === undefined
      ? await this.commits.propose(input.sessionId, input.directory, input.message, input.actions)
      : await this.commits.propose(input.sessionId, input.directory, input.message, input.actions, input.ending)
    if (result.ok) return { ok: true, value: { scopeRoot: result.scopeRoot, ...(result.findings === undefined ? {} : { findings: result.findings }) } }
    return { ok: false, code: SessionReviewPortAdapter.codeOf(result.code), detail: result.detail }
  }

  async seed(input: { sessionId: string; directory: string; actions: readonly unknown[] }): Promise<SessionsOpResult<{ seeded: number }>> {
    const result = this.commits.seed(input.sessionId, input.directory, input.actions)
    return result.ok ? { ok: true, value: { seeded: result.seeded } } : { ok: false, code: 'invalid-spec', detail: result.detail }
  }

  forgetProposal(sessionId: string, scopeRoot: string, committed?: { revisions: readonly string[]; finishRevisions?: readonly string[]; ending?: FinishEnding }): void {
    this.commits.forgetProposal(sessionId, scopeRoot, committed)
  }

  proposalUnproven(sessionId: string, scopeRoot: string): void {
    this.commits.proposalUnproven(sessionId, scopeRoot)
  }

  proposalOf(sessionId: string, scopeRoot: string): string | null {
    return this.commits.proposalOf(sessionId, scopeRoot)
  }

  proposalEndingOf(sessionId: string, scopeRoot: string): FinishEnding | null {
    return this.commits.proposalEndingOf(sessionId, scopeRoot)
  }

  private static codeOf(code: Extract<VersioningCommitProposeResult, { ok: false }>['code']): SessionsOpErrorCode {
    if (code === 'message-empty' || code === 'message-too-long' || code === 'invalid-actions') return 'invalid-spec'
    else if (code === 'no-working-copy') return 'not-a-repo'
    else if (code === 'message-edited') return 'message-edited'
    else if (code === 'message-prefix') return 'message-unchecked'
    else if (code === 'busy') return 'already-running'
    else throw new Error(`Unknown proposal refusal: ${JSON.stringify(code satisfies never)}`)
  }
}
