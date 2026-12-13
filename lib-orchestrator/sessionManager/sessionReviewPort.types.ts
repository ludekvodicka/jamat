import type { FinishEnding } from '../worktrees/worktreeExecution'
import type { SessionsOpResult } from './sessionManagerApi.types'

/** A stored proposal; `findings` are the review's hints on its text, none of which stops it. */
export interface SessionProposal { scopeRoot: string; findings?: string[] }

/**
 * The client's commit message proposals, bound after the commit manager is built.
 */
export interface SessionReviewPort {
  /** @deprecated Review runs are retired. Kept optional for existing client adapters. */
  open?(input: { sessionId: string; parentId: string; scopeRoot: string; proposal: string }): Promise<SessionsOpResult<{ commitSessionId: string }>>
  /** @deprecated No review run waits for a dialog. */
  known?(commitSessionId: string): boolean
  /**
   * Stores a worker's message for the SVN working copy that holds `directory`, under the worker's
   * session, and opens nothing. A message a person wrote there is never replaced (`message-edited`).
   * `actions` are the proposal's commit actions, checked by the client before anything is stored.
   */
  propose(input: { sessionId: string; directory: string; message: string; actions?: readonly unknown[]; ending?: FinishEnding }): Promise<SessionsOpResult<SessionProposal>>
  /**
   * Commit actions the session's Finish starts with, each checked, kept for the working copy that
   * holds `directory` until a proposal names their kind. Absent where the client runs no actions.
   */
  seed?(input: { sessionId: string; directory: string; actions: readonly unknown[] }): Promise<SessionsOpResult<{ seeded: number }>>
  /** Finish reads the proposal for each separately published repository mount. */
  proposalOf?(sessionId: string, scopeRoot: string): string | null
  /** Finish reads any worker-proposed ending for the review preselection (D10). */
  proposalEndingOf?(sessionId: string, scopeRoot: string): FinishEnding | null
  /**
   * A Finish committed the worktree, so the session's message for that scope has served; Keep leaves
   * it. `committed` names the revisions that scope received, with which its commit actions run, and
   * `finishRevisions` every revision of the Finish, with which a seeded action of a scope that
   * received none runs. `ending: 'continue'` defers seeded `ticket.close` until after testing (D11).
   */
  forgetProposal(sessionId: string, scopeRoot: string, committed?: { revisions: readonly string[]; finishRevisions?: readonly string[]; ending?: FinishEnding }): void
  /** A Finish landed only part of its commits: the proposal's actions are not run, and its message stays. */
  proposalUnproven?(sessionId: string, scopeRoot: string): void
}
