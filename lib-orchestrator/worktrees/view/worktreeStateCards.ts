import { basename } from 'node:path'
import type {
  SessionAgentId,
  SessionLandingInfo,
  SessionLiveBrief,
  SessionWorkflowAction,
  SessionWorktreeOutcome,
  WorktreeCardChip,
  WorktreeCardPress,
  WorktreeCardState,
  WorktreeCardWho,
  WorktreeStateCard,
} from '../../sessionManager/sessionManagerApi.types'
import type { SessionRecordContinuation, SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import { SvnSetupDirectory } from '../../svn/svnSetupDirectory'
import { SvnMergerLauncher } from '../conflicts/svnMergerLauncher'
import { SvnActionStages } from '../finish/svnActionStages'
import { SvnRevisionLabels } from '../finish/svnRevisionLabels'
import { WorktreeStepLimits, type WorktreeStepLimit } from '../finish/worktreeStepLimits'
import { WorktreePublication } from '../worktreePublication'
import type { FinishStep, SvnStepKind, WorktreeLifecycle } from '../worktreeState'
import { WorktreeTransitions } from '../worktreeTransitions'
import { WorktreeCardCauses } from './worktreeCardCauses'
import { WorktreeVocabulary } from './worktreeVocabulary'
import { WorktreeWords, type WorktreeActionEndingOptions } from './worktreeWords'

export interface WorktreeCardSetupInput {
  kind: 'approval' | 'running' | 'failed'
  commands?: readonly string[]
  acknowledgeHash?: string
  stepTitle?: string
  stepIndex?: number
  stepCount?: number
  reason?: string
  canDiscard?: boolean
}

export interface WorktreeCardSyncRange {
  count: number
  from: number
  to: number
}

export interface WorktreeCardInput {
  title: string
  lifecycle?: WorktreeLifecycle
  action?: SessionRecordSvnAction
  outcome?: SessionWorktreeOutcome
  setup?: WorktreeCardSetupInput
  continuation?: SessionRecordContinuation
  landing?: SessionLandingInfo
  /** Actual running agent display name (WS-UI-18), e.g. `agy`, `Claude`, `Codex`. */
  agentName?: string
  /** Real incoming revision span during syncing, e.g. `{ count: 3, from: 10, to: 13 }`. */
  syncRange?: WorktreeCardSyncRange
  /** Candidate file count while preparing the review. */
  preparingFiles?: number
  /** True when the owner project declares an automatic setup/install step. */
  hasInstall?: boolean
  /** Repository URL fallback for auth/network causes whose svn stderr omitted the URL. */
  repoUrl?: string
  /** Repository display name while publishing. */
  repoName?: string
  /** Uncommitted changed file count in the worktree (for Discard confirmation). */
  changedFiles?: number
  /** Landed revision labels (e.g. `r2`) shown on UPDATE cards. */
  landedRevisions?: readonly string[]
  workerSessionId?: string
  endingOptions?: WorktreeActionEndingOptions
  liveSessions?: readonly SessionLiveBrief[]
  removableLanded?: boolean
  mainCopy?: boolean
}

interface CardSpec {
  title: string
  happened: string
  why: string
  details?: { label: string; text: string }
  primary: WorktreeCardPress | null
  alternatives?: readonly WorktreeCardPress[]
  more?: readonly WorktreeCardPress[]
  chipState: string
}

/**
 * Composes one bounded `WorktreeStateCard` per worktree state from an exhaustive table (D10, D12,
 * D13, D17). Every press label comes from `WorktreeVocabulary`, and `bounded` enforces layout A
 * (at most two alternatives, no primary on `jamat`/`agent` cards, no Discard after publication).
 */
export class WorktreeStateCards {
  static readonly alternativesMaxConst = 2

  static of(input: WorktreeCardInput): WorktreeStateCard | null {
    const state = WorktreeStateCards.stateOf(input)
    if (state === null) return null
    let card = WorktreeStateCards.rowOf(state, input)
    if (input.lifecycle?.facts.worker.lostAt !== undefined && input.lifecycle.wait?.kind !== 'worker-lost'
      && card.primary?.id !== 'resume-worker' && !card.alternatives.some((press) => press.id === 'resume-worker')
      && !card.more.some((press) => press.id === 'resume-worker'))
      card = { ...card, more: [...card.more, { id: 'resume-worker', label: WorktreeVocabulary.resumeWorkerConst, primary: false, place: 'step' }] }
    return WorktreeStateCards.bounded(card, WorktreeStateCards.published(input))
  }

  /** Maps a `SessionAgentId` to its display name so cards never hardcode `"Claude"` (WS-UI-18). */
  static agentLabelOf(agentId: SessionAgentId | undefined): string | undefined {
    if (agentId === undefined) return undefined
    switch (agentId) {
      case 'claude': return 'Claude'
      case 'codex': return 'Codex'
      case 'antigravity': return 'agy'
      default: throw new Error(`Unknown session agent id: ${JSON.stringify(agentId satisfies never)}`)
    }
  }

  /** Validates invariants directly on a composed card (D10, D17); exported for invariant tests. */
  static bounded(card: WorktreeStateCard, published: boolean): WorktreeStateCard {
    if (card.alternatives.length > WorktreeStateCards.alternativesMaxConst)
      throw new Error(`Card ${card.state} has more than two alternatives`)
    if ((card.who === 'jamat' || card.who === 'agent') && card.primary !== null)
      throw new Error(`Card ${card.state} goes on by itself`)
    if (published && [card.primary, ...card.alternatives, ...card.more].some((press) => press?.id === 'discard'))
      throw new Error(`Card ${card.state} offers Discard after publication`)
    return card
  }

  /** Derives `actions` for older readers and the CLI from the card's presses (D10, D14). */
  static legacyActions(card: WorktreeStateCard): SessionWorkflowAction[] {
    const all = [...card.primary === null ? [] : [card.primary], ...card.alternatives, ...card.more]
      .filter((press) => WorktreeVocabulary.legacyActionId(press.id))
      .map(({ localOnly: _localOnly, ...action }): SessionWorkflowAction => ({ ...action }))
    if (all.length > 0 && card.primary !== null && !WorktreeVocabulary.legacyActionId(card.primary.id))
      all[0] = { ...all[0], primary: true }
    return all
  }

  /** Strips desktop-only presses for paired peers and promotes the first alternative if primary left (D14). */
  static forRemote(card: WorktreeStateCard, options?: { conflicts?: boolean }): WorktreeStateCard {
    const keep = (press: WorktreeCardPress): boolean => {
      if (press.localOnly === true) return false
      if (press.id === 'open-in-vscode' || press.id === 'open-folder' || press.id === 'open-worker'
        || press.id === 'show-saved-copies' || press.id === 'solve-with-agent') return false
      if (press.id === 'resolve-in-editor' && options?.conflicts !== true) return false
      return true
    }
    let primary = card.primary !== null && keep(card.primary) ? card.primary : null
    const alternatives = card.alternatives.filter(keep)
    const more = card.more.filter(keep)
    if (primary === null && card.primary !== null && alternatives.length > 0) {
      const [promoted, ...rest] = alternatives
      primary = { ...promoted, primary: true }
      const chip: WorktreeCardChip = { ...card.chip, primary: primary.label }
      return { ...card, primary, alternatives: rest, more, chip }
    }
    const chip: WorktreeCardChip = primary === null
      ? { who: card.chip.who, state: card.chip.state }
      : { ...card.chip, primary: primary.label }
    return { ...card, primary, alternatives, more, chip }
  }

  static published(input: WorktreeCardInput): boolean {
    if (WorktreePublication.hasPublished(input.lifecycle)) return true
    return input.outcome?.revisions !== undefined && input.outcome.revisions.length > 0
  }

  private static stateOf(input: WorktreeCardInput): WorktreeCardState | null {
    if (input.setup !== undefined) {
      const kind = input.setup.kind
      switch (kind) {
        case 'approval': return 'setup-approval'
        case 'running': return 'setup-running'
        case 'failed': return 'setup-failed'
        default: throw new Error(`Unknown setup kind: ${JSON.stringify(kind satisfies never)}`)
      }
    }
    if (input.continuation !== undefined && input.continuation.delivered !== true)
      return input.continuation.failed !== undefined ? 'continue-failed' : 'continue-running'
    if (input.landing !== undefined && (input.landing.local !== undefined || input.landing.sparse !== undefined || input.landing.pin !== undefined))
      return 'landing-blocked'
    if (input.action?.kind === 'update-main' || input.action?.stage === 'main-update')
      return WorktreeStateCards.updateStateOf(input.action)
    const state = input.lifecycle
    if (state !== undefined) {
      if (state.unreadable !== undefined) return 'unreadable'
      if (state.execution?.limit?.reachedAt !== undefined && (state.phase === 'finishing' || state.phase === 'waiting'))
        return 'step-limit'
      const published = WorktreeStateCards.published(input)
      if (state.wait?.kind === 'discard-requested') return 'discard-requested'
      if (state.pendingSetupAgreement !== undefined) return 'checks-acknowledge'
      if (state.wait?.kind === 'install-failed') return 'install-failed'
      if (state.environment?.pending === true)
        return state.environment.checksPolicy !== undefined
          ? 'environment:policy'
          : input.hasInstall === true ? 'environment:install' : 'environment:no-install'
      if (state.wait?.kind === 'worker-lost') return published ? 'worker-lost:after' : 'worker-lost:before'
      if (state.wait?.kind === 'changed-outside') return published ? 'changed-outside:after' : 'changed-outside:before'
      if (state.wait?.kind === 'checks-failed') return 'checks-failed'
      if (state.wait?.kind === 'conflict-person') return 'conflict-person'
      if (state.wait?.kind === 'host-unhealthy') return 'host-unhealthy'
      if (state.wait?.kind === 'pinned-external') return 'pinned-external'
      if (state.wait?.kind === 'published-with-differences') return 'published-with-differences'
      if (state.wait?.kind === 'partially-landed') return 'partially-landed'
      if (state.wait?.kind === 'removal-blocked') {
        const unpublished = state.execution?.unpublished
        if (unpublished !== undefined && (unpublished.paths.length > 0 || unpublished.sessions.length > 0))
          return 'unpublished-files'
        return state.purpose === 'discard' ? 'discard-blocked' : 'removal-blocked'
      }
      if (state.wait?.kind === 'repository-busy') return 'repository-busy:limit'
      if (state.wait?.kind === 'worker-busy') return 'worker-busy'
      if (state.wait?.kind === 'auth') return 'auth'
      if (state.wait?.kind === 'locked') return input.mainCopy === true ? 'locked:main-copy' : 'locked:worktree'
      if (state.wait?.kind === 'svn-failed') {
        if (WorktreePublication.uncertain(state).length > 0) return 'commit-uncertain'
        const failure = state.wait.failure?.class ?? WorktreeCardCauses.fromReason(state.wait.reason, WorktreeStateCards.svnOpOf(state.step), { mainCopy: input.mainCopy }).failure
        if (failure === 'auth' || failure === 'forbidden') return 'auth'
        if (failure === 'locked') return input.mainCopy === true ? 'locked:main-copy' : 'locked:worktree'
        if (failure === 'other' && state.step !== undefined && !WorktreeCardCauses.hasRawOutput(state.wait.reason))
          return 'step-error'
        return 'svn-failed'
      }
      if (state.wait?.kind === 'review' && state.wait.reason.includes('Refused:')) return 'preparation-refused'
      if (state.step === 'reviewing') {
        if (state.knownIncoming !== undefined) return 'review:incoming'
        if (state.preparation?.checkedAt === undefined && (state.wait !== undefined || state.preparation !== undefined))
          return state.wait?.reason.includes('Refused:') ? 'preparation-refused' : 'review:changed'
        if (WorktreeWords.reviewReady(state))
          return (state.review?.selection.length ?? 0) === 0 ? 'review:empty' : 'review:ready'
        return 'preparing'
      }
      if (state.phase === 'active') return 'live'
      if (state.phase === 'kept') return published ? 'kept-published' : 'kept'
      if (state.phase === 'finishing') {
        if (state.purpose === 'discard') return 'discard-running'
        const step = state.step
        switch (step) {
          case 'syncing':
            if (state.awaitingIdleReason !== undefined) return 'worker-busy'
            if (state.execution === undefined) return 'syncing-worker'
            if (state.rebase !== undefined || (state.outOfDate > 0 && input.syncRange === undefined)) return 'repository-busy:retrying'
            return 'syncing'
          case 'worker-resolving':
            return state.execution?.merger !== undefined && state.execution.merger.endedAt === undefined
              ? 'merger-resolving'
              : 'worker-resolving'
          case 'checking':
            if (WorktreeWords.syncedOnly(state)) return 'live'
            if ((state.execution?.checks.length ?? 0) === 0 && !WorktreeStateCards.isInstallStep(state))
              return 'preparing'
            return 'checking'
          case 'awaiting-idle': return 'awaiting-idle'
          case 'committing': case 'verifying': case 'removing': case 'recording':
          case 'stopping-worker': case 'disposing':
            return 'publishing'
          case undefined: return 'live'
          default: throw new Error(`Unknown Finish step: ${JSON.stringify(step satisfies never)}`)
        }
      }
    }
    if (input.outcome !== undefined) {
      if (input.outcome.result === 'nothing') return 'nothing-to-publish'
      if (input.outcome.result === 'not-committed' && input.outcome.worktree === 'removed') return 'discarded'
      if (input.outcome.result === 'committed' && ((input.outcome.keptMine?.length ?? 0) > 0 || (input.landing?.keptMine?.length ?? 0) > 0))
        return 'landed-kept-mine'
      if (input.outcome.result === 'committed' && input.outcome.backup !== undefined && input.outcome.backup.files.length > 0)
        return 'landed-backup'
    }
    if ((input.landing?.keptMine?.length ?? 0) > 0) return 'landed-kept-mine'
    if (input.landing?.provenAt !== undefined) return 'landed-proven'
    return null
  }

  private static updateStateOf(action: SessionRecordSvnAction): WorktreeCardState {
    if (action.backupRefusal !== undefined) return 'update-backup-refused'
    if (action.needs !== undefined) {
      const need = action.needs.kind
      if (need === 'conflict' || need === 'resolver-failed') return 'update-conflicts'
      if (need === 'svn-failed' && /\bbackup\b/i.test(action.needs.reason)) return 'update-backup-refused'
      return 'update-failed'
    }
    if (action.limit?.reachedAt !== undefined) return 'step-limit'
    const stage = action.stage
    switch (stage) {
      case 'main-update': return 'update-pending'
      case 'updating': return action.queuedBehind !== undefined || action.retryAt !== undefined ? 'update-queued' : 'update-running'
      case 'resolving': case 'merging': return 'update-resolver'
      case 'verifying': case 'diffing': case 'cleaning': case 'fixing': case 'recording':
      case 'committing': case 'stopping': case 'evidence': case 'checks': case 'reviewing':
      case 'changes': case 'removing':
        return 'update-running'
      default:
        throw new Error(`Unknown UPDATE stage: ${JSON.stringify(stage satisfies never)}`)
    }
  }

  private static rowOf(cardState: WorktreeCardState, input: WorktreeCardInput): WorktreeStateCard {
    const lifecycle = input.lifecycle
    const published = WorktreeStateCards.published(input)
    const beforeCommit = lifecycle !== undefined && WorktreeTransitions.beforeCommit(lifecycle) && !published
    const discard = lifecycle === undefined
      ? WorktreeStateCards.plainDiscardPress(input.changedFiles)
      : WorktreeStateCards.discardPress(lifecycle, input.changedFiles)
    const removeAfter = lifecycle === undefined
      ? WorktreeStateCards.plainRemoveWorktreePress()
      : WorktreeStateCards.removeWorktreePress(lifecycle)
    const tail = (includeOpen = true): WorktreeCardPress[] => [
      ...includeOpen ? [WorktreeStateCards.openInVsCode()] : [],
      WorktreeStateCards.keepWorktree(),
      ...published ? [removeAfter] : [discard],
    ]
    switch (cardState) {
      case 'checks-failed': {
        const reason = lifecycle?.wait?.reason ?? ''
        const checkName = /The check (\S+) did not pass/.exec(reason)?.[1]
        const firstLine = /Last output: ([^.]+\.?)/.exec(reason)?.[1]
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Checks failed',
          happened: checkName === undefined ? 'A declared project check failed.' : `Check ${checkName} failed.${firstLine === undefined ? '' : ` ${firstLine}`}`,
          why: 'Finish publishes only changes whose checks pass.',
          ...reason.trim() === '' ? {} : { details: { label: 'Show log', text: reason } },
          primary: WorktreeStateCards.fixWithHelper(true, 'A helper agent fixes it in the worktree; Finish then runs the checks again by itself.'),
          alternatives: [
            { id: 'finish-again', label: WorktreeVocabulary.runChecksAgainConst, primary: false, place: 'step' },
            ...beforeCommit ? [WorktreeStateCards.backToWork(false, 'Sends the check log to the worker')] : [],
          ],
          more: [
            { id: 'override-checks', label: WorktreeVocabulary.publishDespiteFailedChecksConst, primary: false, overrideChecks: true, confirm: 'Continue despite the failed checks?' },
            ...tail(),
          ],
          chipState: 'checks failed',
        })
      }

      case 'install-failed': {
        const reason = lifecycle?.wait?.reason ?? ''
        const logIndex = reason.indexOf('. Log: ')
        const summary = (logIndex === -1 ? reason : reason.slice(0, logIndex)).trim()
        const stepName = lifecycle?.execution?.refresh?.steps[lifecycle.execution.refresh.cursor]?.name
        const fallback = stepName === undefined ? 'Install failed.' : `Install ${stepName} failed.`
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Install failed',
          happened: summary === '' ? fallback : summary,
          why: 'Fix the dependency or install error, then retry the install.',
          ...reason.trim() === '' ? {} : { details: { label: 'Show log', text: reason } },
          primary: WorktreeStateCards.fixWithHelper(true, 'A helper agent fixes the install error; Finish then retries the install.'),
          alternatives: [
            { id: 'finish-again', label: WorktreeVocabulary.retryConst, primary: false, place: 'step' },
            ...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          ],
          more: tail(),
          chipState: 'install failed',
        })
      }

      case 'step-limit': {
        const limit: WorktreeStepLimit = input.action?.kind === 'update-main' && input.action.limit !== undefined
          ? input.action.limit
          : lifecycle!.execution!.limit!
        const minutes = WorktreeStepLimits.minutesOf(limit)
        const role = limit.role
        let happened: string
        let stopWord: string
        switch (role) {
          case 'check': {
            const checkName = lifecycle?.execution?.checks[lifecycle.execution.checkCursor]?.name
            happened = checkName === undefined ? `Check runs for ${minutes} min.` : `Check ${checkName} runs for ${minutes} min.`
            stopWord = 'check'
            break
          }
          case 'install':
            happened = `Install runs for ${minutes} min.`
            stopWord = 'install'
            break
          case 'sync-hold':
            happened = `Sync runs for ${minutes} min.`
            stopWord = 'sync'
            break
          case 'commit':
            happened = `Publishing runs for ${minutes} min.`
            stopWord = 'publish'
            break
          case 'merger-start':
            happened = `The merger runs for ${minutes} min without confirming its start.`
            stopWord = 'merger'
            break
          case 'merger':
            happened = `The merger runs for ${minutes} min without settling a conflict.`
            stopWord = 'merger'
            break
          case 'resolver':
            happened = `The resolver runs for ${minutes} min.`
            stopWord = 'resolver'
            break
          case 'helper':
            happened = `The helper runs for ${minutes} min.`
            stopWord = 'helper'
            break
          default:
            throw new Error(`Unknown limited role: ${JSON.stringify(role satisfies never)}`)
        }
        const primary: WorktreeCardPress = {
          id: 'keep-waiting',
          label: WorktreeVocabulary.keepWaitingConst,
          primary: true,
          place: 'step',
          role,
        }
        const stopPress: WorktreeCardPress | null = role === 'resolver'
          ? (limit.runId === undefined ? null : { id: 'stop-agent', label: WorktreeVocabulary.stopOf(stopWord), primary: false, place: 'step', runId: limit.runId })
          : { id: 'stop-step', label: WorktreeVocabulary.stopOf(stopWord), primary: false, place: 'step', role, ...limit.runId === undefined ? {} : { runId: limit.runId } }
        const more: WorktreeCardPress[] = role === 'resolver'
          ? (limit.runId === undefined ? [] : [{ id: 'open-merger', label: WorktreeVocabulary.openMergerConst, primary: false, runId: limit.runId }])
          : role === 'commit'
            ? []
            : [...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [], ...tail()]
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Step limit reached',
          happened,
          why: role === 'commit'
            ? 'Jamat does not stop publishing by itself; stopping reconciles the commit against the server before any retry.'
            : 'Jamat does not stop a running step by itself; keep waiting or stop it.',
          primary,
          alternatives: stopPress === null ? [] : [stopPress],
          more,
          chipState: 'step limit',
        })
      }

      case 'checks-acknowledge': {
        const agreement = lifecycle!.pendingSetupAgreement!
        const list = agreement.commands.slice(0, 5).join('; ') + (agreement.commands.length > 5 ? '; …' : '')
        return WorktreeStateCards.build(cardState, 'you', {
          title: "The project's Finish checks changed",
          happened: list === ''
            ? "The project's Finish checks changed in .worktree.json."
            : `The project's Finish checks changed: ${list}.`,
          why: 'Review the updated commands before Jamat runs them in this worktree.',
          ...agreement.commands.length === 0 ? {} : { details: { label: 'Show commands', text: agreement.commands.join('\n') } },
          primary: {
            id: 'acknowledge-checks',
            label: WorktreeVocabulary.acknowledgeAndContinueConst,
            primary: true,
            place: 'step',
            acknowledgeSetup: agreement.hash,
          },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: tail(),
          chipState: 'acknowledge checks',
        })
      }

      case 'conflict-person': {
        const set = lifecycle?.syncConflictSet
        const openEntries = (set?.entries ?? []).filter((entry) => entry.state !== 'settled')
        const openCount = openEntries.length + (set?.more ?? 0)
        const hasOpenText = openEntries.some((entry) => entry.kind === 'text' && entry.shape !== 'binary' && entry.shape !== 'text-unreadable')
        const merger = lifecycle?.execution?.merger
        const canMerge = (merger === undefined || merger.endedAt !== undefined) && openEntries.some(SvnMergerLauncher.forAgent)
        const checkPress: WorktreeCardPress = { id: 'finish-again', label: WorktreeVocabulary.checkConflictsConst, primary: false, place: 'step' }
        let primary: WorktreeCardPress
        let alternatives: WorktreeCardPress[]
        if (hasOpenText) {
          primary = { id: 'resolve-in-editor', label: WorktreeVocabulary.resolveInEditorConst, primary: true, place: 'step' }
          alternatives = [checkPress, WorktreeStateCards.fixWithHelper(false)]
        } else if (openCount > 0) {
          primary = { ...WorktreeStateCards.openInVsCode(), primary: true, place: 'step' }
          alternatives = [checkPress, WorktreeStateCards.fixWithHelper(false)]
        } else {
          primary = { ...checkPress, primary: true }
          alternatives = [WorktreeStateCards.fixWithHelper(false), ...beforeCommit ? [WorktreeStateCards.backToWork(false)] : []]
        }
        const names = openEntries.slice(0, 5).map((entry) => entry.kind === 'text' ? entry.path : `${entry.path} (${entry.kind})`).join(', ')
        const happened = openCount === 0
          ? 'All recorded conflicts are settled.'
          : `${openCount} ${openCount === 1 ? 'conflict' : 'conflicts'} open${names === '' ? '' : `: ${names}`}${openEntries.length > 5 ? ', …' : ''}.`
        const more: WorktreeCardPress[] = [
          ...canMerge ? [{ id: 'resolve-with-agent' as const, label: WorktreeVocabulary.mergeWithAgentConst, primary: false, place: 'step' as const }] : [],
          ...merger === undefined ? [] : [{ id: 'open-merger' as const, label: WorktreeVocabulary.openMergerConst, primary: false, runId: merger.runId }],
          ...beforeCommit && !alternatives.some((press) => press.id === 'back-to-work') ? [WorktreeStateCards.backToWork(false)] : [],
          ...tail(primary.id !== 'open-in-vscode'),
        ]
        return WorktreeStateCards.build(cardState, 'you', {
          title: openCount === 0 ? 'Conflicts settled' : `${openCount} ${openCount === 1 ? 'conflict needs' : 'conflicts need'} your decision`,
          happened,
          why: openCount === 0 ? 'Check conflicts to continue Finish.' : 'The merger could not settle them without losing one side.',
          primary,
          alternatives,
          more,
          chipState: openCount === 0 ? 'conflicts settled' : `${openCount} ${openCount === 1 ? 'conflict' : 'conflicts'}`,
        })
      }

      case 'review:ready': {
        const count = lifecycle?.review?.selection.length ?? 0
        const checks = lifecycle?.preparation?.checks
        const checksText = checks === 'passed' ? 'checks passed' : checks === 'overridden' ? 'failed checks overridden' : 'no checks configured'
        const messageEmpty = !(lifecycle?.review?.message.trim())
          && !(lifecycle?.review?.repositories?.some((repo) => repo.message.trim().length > 0))
        const proposalReason = messageEmpty
          ? (lifecycle?.review?.proposalReason
            ?? (lifecycle !== undefined && lifecycle.actionId !== null && lifecycle.handoff?.key === `message:${lifecycle.actionId}` && lifecycle.handoff.state === 'expired'
              ? 'the worker did not answer the commit message request' : undefined))
          : undefined
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Ready to publish',
          happened: proposalReason === undefined
            ? `${count} ${count === 1 ? 'file' : 'files'} ready, ${checksText}.`
            : `${count} ${count === 1 ? 'file' : 'files'} ready; no commit message yet: ${proposalReason}.`,
          why: 'Publishing needs your review.',
          primary: { id: 'review-publish', label: WorktreeVocabulary.reviewAndPublishConst, primary: true, place: 'step' },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: [
            { id: 'refresh-preparation', label: WorktreeVocabulary.recheckFilesConst, primary: false, place: 'step', note: 'Only after you edit files in the worktree' },
            { id: 'prepare-worktree', label: WorktreeVocabulary.updateAndCheckAgainConst, primary: false, place: 'step', note: 'Only to take newer repository changes first' },
            ...tail(),
          ],
          chipState: 'ready to publish',
        })
      }

      case 'review:empty': {
        const dropped = lifecycle?.review?.droppedDecisions ?? []
        if (dropped.length > 0) {
          const merger = lifecycle?.execution?.merger
          const byLabel = dropped.every((d) => d.by === 'agent')
            ? (input.agentName ?? 'The worker')
            : dropped.every((d) => d.by === 'merger') ? 'The merger' : (input.agentName ?? 'The agent')
          const paths = dropped.slice(0, 5).map((d) => d.path).join(', ') + (dropped.length > 5 ? ', …' : '')
          const savedEntries = dropped.flatMap((d) => d.saved === undefined ? [] : [`${d.path}: ${d.saved}`])
          const detailsLines = dropped.map((d) => `${d.path} (${d.kind}): ${d.by} chose ${d.settledWith ?? 'take-incoming'}${d.saved === undefined ? '' : `; saved at ${d.saved}`}`)
          return WorktreeStateCards.build(cardState, 'you', {
            title: 'Review agent decision',
            happened: `${byLabel} took the incoming side; nothing of yours is left in ${paths}.`,
            why: savedEntries.length > 0
              ? `Inspect or override the decision before removing the worktree. Saved: ${savedEntries.join('; ')}.`
              : 'Inspect or override the decision before removing the worktree.',
            details: { label: 'Show decision details', text: detailsLines.join('\n') },
            primary: { id: 'review-publish', label: WorktreeVocabulary.reviewDecisionConst, primary: true, place: 'step' },
            alternatives: [
              ...merger === undefined ? [] : [{ id: 'open-merger' as const, label: WorktreeVocabulary.openMergerConst, primary: false, runId: merger.runId }],
              ...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
            ],
            more: [
              { id: 'finish-again', label: WorktreeVocabulary.completeWithoutCommitConst, primary: false, place: 'step', requiresCommit: true },
              ...tail(),
            ],
            chipState: 'review decision',
          })
        }
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Nothing to publish',
          happened: 'The review holds no file to publish.',
          why: 'Nothing to commit.',
          primary: { id: 'finish-again', label: WorktreeVocabulary.completeWithoutCommitConst, primary: true, place: 'step', requiresCommit: true },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: [
            { id: 'refresh-preparation', label: WorktreeVocabulary.recheckFilesConst, primary: false, place: 'step' },
            { id: 'prepare-worktree', label: WorktreeVocabulary.updateAndCheckAgainConst, primary: false, place: 'step' },
            ...tail(),
          ],
          chipState: 'nothing to publish',
        })
      }

      case 'review:changed':
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Files changed after the check',
          happened: WorktreeStateCards.plainOrFallback(lifecycle?.wait?.reason, 'Files changed in the worktree after the check.'),
          why: 'Finish publishes only checked files.',
          primary: { id: 'refresh-preparation', label: WorktreeVocabulary.recheckFilesConst, primary: true, place: 'step' },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: [
            { id: 'prepare-worktree', label: WorktreeVocabulary.updateAndCheckAgainConst, primary: false, place: 'step' },
            ...tail(),
          ],
          chipState: 'files changed',
        })

      case 'review:incoming': {
        const paths = lifecycle?.knownIncoming?.paths ?? []
        const list = paths.slice(0, 10).join(', ') + (paths.length > 10 ? ', …' : '')
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Incoming changes',
          happened: list === '' ? 'Newer revisions arrived in the repository.' : `Newer revisions touch your files: ${list}.`,
          why: 'They must be merged before publishing.',
          primary: { id: 'prepare-worktree', label: WorktreeVocabulary.updateAndCheckAgainConst, primary: true, place: 'step' },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: [
            { id: 'refresh-preparation', label: WorktreeVocabulary.recheckFilesConst, primary: false, place: 'step' },
            ...tail(),
          ],
          chipState: 'incoming changes',
        })
      }

      case 'preparation-refused': {
        const reason = lifecycle?.wait?.reason ?? ''
        const stripped = reason.replace(/^Refused:\s*/i, '').trim()
        const isExternalDefs = /^The external definitions of |^Conflicting external definitions /i.test(stripped)
        const isConflictGate = /conflict|marker|\.mine|\.r\d+/i.test(stripped)
        let title = 'Preparation refused'
        let happened = 'Preparation found unresolved conflict files or markers in the worktree.'
        let why = 'Delete leftover conflict files, remove markers and settle conflicted paths, then recheck.'
        if (isExternalDefs) {
          title = /^Conflicting/i.test(stripped) ? 'Conflicting external definitions' : 'External definitions changed'
          happened = stripped.split(/\r?\n/)[0] || stripped
          why = 'Inspect the svn:externals definitions, then recheck files or go back to work.'
        } else if (stripped !== '' && !isConflictGate) {
          happened = `Preparation refused: ${stripped}`
          why = 'Resolve the preparation problem, then recheck files.'
        }
        return WorktreeStateCards.build(cardState, 'you', {
          title,
          happened,
          why,
          ...reason.trim() !== '' ? { details: { label: 'Show details', text: reason } } : {},
          primary: { id: 'refresh-preparation', label: WorktreeVocabulary.recheckFilesConst, primary: true, place: 'step' },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: [
            { id: 'prepare-worktree', label: WorktreeVocabulary.updateAndCheckAgainConst, primary: false, place: 'step' },
            ...tail(),
          ],
          chipState: 'preparation refused',
        })
      }

      case 'environment:install':
      case 'environment:no-install': {
        const paths = (lifecycle?.environment?.paths ?? []).slice(0, 10).join(', ')
        const install = cardState === 'environment:install'
        const readyConfirm = 'Does the worktree environment match the listed dependency inputs? If a dependency changed, install it first. Automated checks run next.'
        return WorktreeStateCards.build(cardState, 'you', {
          title: install ? 'Dependency inputs changed' : 'Confirm worktree environment',
          happened: paths === '' ? 'Dependency inputs changed in the worktree.' : `Dependency inputs changed: ${paths}.`,
          why: install ? 'The install may be needed before the checks.' : 'Jamat cannot install; you confirm the environment.',
          primary: install
            ? { id: 'refresh-preparation', label: WorktreeVocabulary.installAndContinueConst, primary: true, place: 'step' }
            : { id: 'confirm-environment', label: WorktreeVocabulary.environmentIsReadyConst, primary: true, place: 'step', confirm: readyConfirm },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: [
            ...install ? [{ id: 'confirm-environment' as const, label: WorktreeVocabulary.environmentIsReadyConst, primary: false, place: 'step' as const, confirm: readyConfirm }] : [],
            { id: 'refresh-preparation', label: WorktreeVocabulary.readInputsAgainConst, primary: false },
            ...tail(),
          ],
          chipState: 'environment check',
        })
      }

      case 'environment:policy': {
        const paths = (lifecycle?.environment?.paths ?? []).slice(0, 10).join(', ')
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Checks policy changed',
          happened: paths === '' ? 'The worktree changed its checks configuration.' : `The worktree changed its checks: ${paths}.`,
          why: 'Finish keeps the main copy checks until you confirm.',
          primary: {
            id: 'confirm-environment',
            label: WorktreeVocabulary.confirmChecksPolicyConst,
            primary: true,
            place: 'step',
            confirm: 'Checks changed in the worktree. Continue using the main working copy checks? The new worktree checks will not run. Confirm that dependencies and the environment are also ready.',
          },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: [
            { id: 'refresh-preparation', label: WorktreeVocabulary.readInputsAgainConst, primary: false },
            ...tail(),
          ],
          chipState: 'checks policy',
        })
      }

      case 'changed-outside:before': {
        const reason = lifecycle?.wait?.reason ?? ''
        const outside = WorktreeStateCards.outsidePathsOf(reason)
        const happened = outside.length > 0
          ? `Files changed outside Finish: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ', …' : ''}.`
          : WorktreeStateCards.plainOrFallback(reason, 'Files changed in the worktree outside Finish.')
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Files changed outside Finish',
          happened,
          why: 'The checks no longer match the files on disk.',
          ...reason.trim() !== '' && outside.length > 0 ? { details: { label: 'Show details', text: reason.trim() } } : {},
          primary: { id: 'finish-again', label: WorktreeVocabulary.recheckFilesConst, primary: true, place: 'step' },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: tail(),
          chipState: 'changed outside',
        })
      }

      case 'changed-outside:after': {
        const reason = lifecycle?.wait?.reason ?? ''
        const outside = WorktreeStateCards.outsidePathsOf(reason)
        const list = outside.length > 0 ? `: ${outside.slice(0, 5).join(', ')}${outside.length > 5 ? ', …' : ''}` : ''
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Files changed after publication',
          happened: `Files changed outside Finish after ${WorktreeStateCards.publishedText(lifecycle!)} was published${list}.`,
          why: 'A published Finish does not check again; the changes stay in the worktree.',
          ...reason.trim() !== '' && outside.length > 0 ? { details: { label: 'Show details', text: reason.trim() } } : {},
          primary: { ...WorktreeStateCards.keepWorktree(), primary: true },
          alternatives: [],
          more: [WorktreeStateCards.openInVsCode(), removeAfter],
          chipState: 'changed outside',
        })
      }

      case 'worker-lost:before':
      case 'worker-lost:after':
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Worker stopped',
          happened: published
            ? `The worker stopped during ${lifecycle?.step ?? 'work'}; ${WorktreeStateCards.publishedText(lifecycle!)} is published.`
            : `The worker stopped during ${lifecycle?.step ?? 'work'}.`,
          why: WorktreeStateCards.plainOrFallback(lifecycle?.wait?.reason, 'Finish needs the worker running to continue.'),
          primary: { id: 'resume-worker', label: WorktreeVocabulary.resumeWorkerConst, primary: true, place: 'step' },
          alternatives: [],
          more: published ? [WorktreeStateCards.openInVsCode(), WorktreeStateCards.keepWorktree(), removeAfter] : tail(),
          chipState: 'worker stopped',
        })

      case 'host-unhealthy': {
        const stopRefused = lifecycle?.execution?.stopRefusedRunId
        const activeRunId = stopRefused ?? lifecycle?.execution?.runId
        const check = lifecycle?.execution?.checks[lifecycle.execution.checkCursor]
        const cmd = check?.commands[0]?.command
        const happened = check !== undefined
          ? `Jamat lost track of ${check.name}${cmd === undefined ? '' : ` (${cmd})`}.`
          : WorktreeStateCards.plainOrFallback(lifecycle?.wait?.reason, 'Jamat lost track of a Finish run.')
        const confirmStoppedPress: WorktreeCardPress | null = activeRunId === undefined ? null : {
          id: 'confirm-stopped',
          label: WorktreeVocabulary.confirmStoppedConst,
          primary: stopRefused !== undefined,
          runId: activeRunId,
          confirm: 'Confirm that this run and all its child processes have stopped.',
        }
        const primary: WorktreeCardPress = stopRefused !== undefined && confirmStoppedPress !== null
          ? confirmStoppedPress
          : { id: 'finish-again', label: WorktreeVocabulary.retryConst, primary: true, place: 'step' }
        const alternatives: WorktreeCardPress[] = [
          ...stopRefused !== undefined ? [{ id: 'finish-again' as const, label: WorktreeVocabulary.retryConst, primary: false, place: 'step' as const }]
            : confirmStoppedPress !== null ? [confirmStoppedPress] : [],
          ...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
        ]
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Processes may still run',
          happened,
          why: 'It may still run and hold files in the worktree.',
          ...lifecycle?.wait?.reason ? { details: { label: 'Show details', text: lifecycle.wait.reason } } : {},
          primary,
          alternatives,
          more: published ? [WorktreeStateCards.openInVsCode(), WorktreeStateCards.keepWorktree(), removeAfter] : tail(),
          chipState: 'processes may run',
        })
      }

      case 'pinned-external': {
        const pinned = lifecycle?.execution?.pinnedExternal
        const happened = pinned !== undefined
          ? WorktreeWords.pinnedExternalReason(pinned.mount, pinned.pinRevision)
          : WorktreeStateCards.plainOrFallback(lifecycle?.wait?.reason, 'A pinned external has edits in this worktree.')
        const dropPress: WorktreeCardPress[] = pinned === undefined ? [] : [{
          id: 'drop-external-edits',
          label: WorktreeVocabulary.dropExternalEditsConst,
          primary: false,
          place: 'step',
          external: pinned.mount,
          confirm: WorktreeWords.dropExternalEditsConfirm(pinned.mount, pinned.paths),
        }]
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Pinned external edited',
          happened,
          why: 'Publishing would not move the pin: commit the external in its own working copy and move the pin, then recheck files.',
          primary: { ...WorktreeStateCards.openInVsCode(), primary: true },
          alternatives: [
            { id: 'refresh-preparation', label: WorktreeVocabulary.recheckFilesConst, primary: false, place: 'step' },
            ...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          ],
          more: [...dropPress, ...tail(false)],
          chipState: 'pinned external',
        })
      }

      case 'auth': {
        const reason = lifecycle?.wait?.reason ?? ''
        const failure = lifecycle?.wait?.failure
        const operation = failure?.operation ?? WorktreeStateCards.svnOpOf(lifecycle?.step)
        const repoUrl = failure?.url ?? WorktreeCardCauses.urlOf(reason) ?? input.repoUrl
        const failureClass = failure?.class === 'forbidden' ? 'forbidden' : 'auth'
        const authCause = WorktreeCardCauses.of(failureClass, operation, {
          url: repoUrl,
          mainCopy: input.mainCopy,
        })
        const trimmed = reason.trim()
        const details = trimmed.length === 0 ? undefined : { label: WorktreeCardCauses.svnOutputLabelConst, text: trimmed }
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'SVN sign-in needed',
          happened: authCause.happened,
          why: authCause.why,
          details,
          primary: { id: 'finish-again', label: WorktreeVocabulary.retryAfterSignInConst, primary: true, place: 'step' },
          alternatives: [],
          more: [...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [], ...tail()],
          chipState: 'sign-in needed',
        })
      }

      case 'locked:worktree':
      case 'locked:main-copy': {
        const reason = lifecycle?.wait?.reason ?? ''
        const mainCopy = cardState === 'locked:main-copy'
        const cause = WorktreeCardCauses.of('locked', WorktreeStateCards.svnOpOf(lifecycle?.step), { mainCopy })
        return WorktreeStateCards.build(cardState, 'you', {
          title: mainCopy ? 'Main copy is locked' : 'Worktree is locked',
          happened: cause.happened,
          why: cause.why,
          ...reason.trim() === '' ? {} : { details: { label: WorktreeCardCauses.svnOutputLabelConst, text: reason.trim() } },
          primary: {
            id: cause.primary === 'repair-and-retry' ? 'repair-and-retry' : 'finish-again',
            label: cause.primary === 'repair-and-retry' ? WorktreeVocabulary.repairAndRetryConst : WorktreeVocabulary.retryConst,
            primary: true,
            place: 'step',
          },
          alternatives: [],
          more: [...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [], ...tail()],
          chipState: 'locked',
        })
      }

      case 'svn-failed': {
        const reason = lifecycle?.wait?.reason ?? ''
        const failure = lifecycle?.wait?.failure
        const operation = failure?.operation ?? WorktreeStateCards.svnOpOf(lifecycle?.step)
        const { cause, details } = failure !== undefined
          ? {
            cause: failure.class === 'other' && /\bE165001\b|blocked by pre-commit hook/i.test(reason)
              ? { ...WorktreeCardCauses.of('other', operation, { mainCopy: input.mainCopy }), happened: `svn ${operation} failed: rejected by a repository pre-commit hook.` }
              : WorktreeCardCauses.of(failure.class, operation, {
                url: failure.url ?? WorktreeCardCauses.urlOf(reason) ?? input.repoUrl,
                path: failure.path,
                user: failure.user,
                mainCopy: input.mainCopy,
              }),
            details: reason.trim() === '' ? undefined : { label: WorktreeCardCauses.svnOutputLabelConst, text: reason.trim() },
          }
          : WorktreeCardCauses.fromReason(reason, operation, { url: input.repoUrl, mainCopy: input.mainCopy })
        const failureClass = failure?.class ?? WorktreeCardCauses.fromReason(reason, operation, { url: input.repoUrl, mainCopy: input.mainCopy }).failure
        const isLockedByUser = failureClass === 'locked-by-user'
        return WorktreeStateCards.build(cardState, 'you', {
          title: isLockedByUser ? 'File locked by another user' : 'SVN step failed',
          happened: cause.happened,
          why: cause.why,
          details,
          primary: { id: 'finish-again', label: WorktreeVocabulary.retryConst, primary: true, place: 'step' },
          alternatives: isLockedByUser ? [] : [WorktreeStateCards.fixWithHelper(false)],
          more: [...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [], ...tail()],
          chipState: isLockedByUser ? 'locked by user' : 'svn failed',
        })
      }

      case 'step-error': {
        const reason = lifecycle?.wait?.reason ?? ''
        const step: FinishStep = lifecycle?.step ?? 'syncing'
        const cause = WorktreeCardCauses.stepError(step, reason)
        const primary: WorktreeCardPress = cause.primary === 'retry'
          ? { id: 'finish-again', label: WorktreeVocabulary.retryConst, primary: true, place: 'step' }
          : { ...WorktreeStateCards.openInVsCode(), primary: true, place: 'step' }
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Finish step stopped',
          happened: cause.happened,
          why: cause.why,
          ...reason.trim() === '' ? {} : { details: { label: 'Show details', text: reason.trim() } },
          primary,
          alternatives: [WorktreeStateCards.fixWithHelper(false)],
          more: [...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [], ...tail(primary.id !== 'open-in-vscode')],
          chipState: 'step error',
        })
      }

      case 'commit-uncertain': {
        const candidates = WorktreePublication.uncertain(lifecycle!)
        const reason = lifecycle?.wait?.reason ?? ''
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Commit outcome unknown',
          happened: `A commit was interrupted; candidate revisions: ${candidates.join(', ')}.`,
          why: 'A blind retry could publish twice; inspect the candidates first.',
          ...reason.trim() === '' ? {} : { details: { label: WorktreeCardCauses.svnOutputLabelConst, text: reason.trim() } },
          primary: {
            id: 'finish-again',
            label: WorktreeVocabulary.retryUncertainConst,
            primary: true,
            place: 'step',
            confirm: `Candidate revisions may already hold this commit: ${candidates.join(', ')}. Retry anyway?`,
          },
          alternatives: [WorktreeStateCards.keepWorktree()],
          more: [WorktreeStateCards.openInVsCode()],
          chipState: 'commit uncertain',
        })
      }

      case 'repository-busy:limit': {
        const rounds = Math.min(WorktreeTransitions.outOfDateRoundsConst, Math.max(1, lifecycle?.outOfDate ?? 1))
        const syncRounds = lifecycle?.execution?.rounds?.incoming ?? 0
        const isSyncLimit = syncRounds >= WorktreeTransitions.outOfDateRoundsConst && (lifecycle?.outOfDate ?? 0) === 0
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Repository keeps changing',
          happened: isSyncLimit
            ? `The repository changed during ${syncRounds} rounds.`
            : `The repository changed ${rounds} ${rounds === 1 ? 'time' : 'times'} during publishing.`,
          why: 'Your change must be synced and checked again before publishing.',
          primary: { id: 'finish-again', label: WorktreeVocabulary.syncAndCheckAgainConst, primary: true, place: 'step' },
          alternatives: beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
          more: tail(),
          chipState: 'out of date',
        })
      }

      case 'published-with-differences': {
        const diffs = lifecycle?.differences && lifecycle.differences.length > 0
          ? lifecycle.differences
          : WorktreeStateCards.differencePathsOf(lifecycle?.wait?.reason ?? '')
        const list = diffs.slice(0, 5).join(', ') + (diffs.length > 5 ? ', …' : '')
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Published with differences',
          happened: list === ''
            ? `Published ${WorktreeStateCards.publishedText(lifecycle!)}, but some files differ from the review.`
            : `Published ${WorktreeStateCards.publishedText(lifecycle!)}, ${list} differ from the review.`,
          why: 'Verify the published revision or review a corrective change.',
          primary: { id: 'finish-again', label: WorktreeVocabulary.verifyAgainConst, primary: true },
          alternatives: [],
          more: [
            { id: 'review-correction', label: WorktreeVocabulary.reviewCorrectiveChangesConst, primary: false, confirm: 'Sync and review a corrective publication while retaining the original revision?' },
            WorktreeStateCards.openInVsCode(),
            WorktreeStateCards.keepWorktree(),
          ],
          chipState: 'verify publication',
        })
      }

      case 'partially-landed': {
        const rows = lifecycle?.publishRows
        const reason = lifecycle?.wait?.reason ?? ''
        let happened: string
        if (rows !== undefined && rows.length > 0) {
          const rowName = (row: NonNullable<WorktreeLifecycle['publishRows']>[number]): string =>
            row.mount !== '' ? row.mount : (row.repository !== '' ? basename(row.repository) : 'owner')
          const committed = rows
            .filter((row) => row.state === 'committed')
            .map((row) => `${rowName(row)}${row.revision === undefined ? '' : ` r${row.revision}`}`)
          const open = rows
            .filter((row) => row.state !== 'committed')
            .map((row) => {
              const name = rowName(row)
              if (row.state === 'unknown') return `${name} outcome unknown`
              if (row.state === 'failed') {
                const detail = row.failure?.detail ?? reason
                const cause = detail.trim() === ''
                  ? 'did not publish.'
                  : WorktreeCardCauses.fromReason(detail, 'commit', { mainCopy: input.mainCopy }).cause.happened
                return `${name} failed: ${cause}`
              }
              return `${name} pending`
            })
          const left = committed.length === 0 ? WorktreeStateCards.publishedText(lifecycle!) : committed.join(', ')
          happened = open.length === 0 ? `Published ${left}.` : `Published ${left}; ${open.join('; ')}`
        } else {
          const failedRoot = lifecycle?.execution?.roots?.[lifecycle.execution.rootCursor]
          const failedName = failedRoot === undefined ? 'another repository' : failedRoot.own === '' ? 'owner' : failedRoot.own
          const failedCause = reason.trim() === ''
            ? 'did not publish.'
            : WorktreeCardCauses.fromReason(reason, 'commit', { mainCopy: input.mainCopy }).cause.happened
          happened = `Published ${WorktreeStateCards.publishedText(lifecycle!)}; ${failedName} failed: ${failedCause}`
        }
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Published part of the worktree',
          happened,
          why: 'Nothing of yours is lost; publish the remaining repository.',
          ...reason ? { details: { label: WorktreeCardCauses.svnOutputLabelConst, text: reason } } : {},
          primary: { id: 'finish-again', label: WorktreeVocabulary.publishTheRestConst, primary: true, place: 'step' },
          alternatives: [],
          more: [WorktreeStateCards.openInVsCode(), WorktreeStateCards.keepWorktree(), removeAfter],
          chipState: 'partly published',
        })
      }

      case 'unpublished-files': {
        const unpublished = lifecycle?.execution?.unpublished
        const paths = unpublished?.paths ?? []
        const sessions = unpublished?.sessions ?? []
        const happened = WorktreeWords.unpublishedFilesText(paths, sessions)
        const primary: WorktreeCardPress = { ...WorktreeStateCards.keepWorktree(), primary: true }
        const alternatives: WorktreeCardPress[] = sessions.length > 0 ? [] : [{
          id: 'remove-worktree',
          label: WorktreeVocabulary.removeWorktreeConst,
          primary: false,
          confirmUnpublished: paths,
          confirm: WorktreeWords.removeUnpublishedConfirm(paths),
        }]
        const more: WorktreeCardPress[] = [
          ...(lifecycle?.verified?.length ?? 0) > 0 ? [{ id: 'update-main' as const, label: WorktreeVocabulary.updateMainCopyConst, primary: false, confirmLive: [] }] : [],
          WorktreeStateCards.openFolder(),
          WorktreeStateCards.openInVsCode(),
        ]
        return WorktreeStateCards.build(cardState, 'you', {
          title: sessions.length > 0 ? 'Another live session uses this worktree' : 'Unpublished files in worktree',
          happened,
          why: sessions.length > 0
            ? 'Close or finish the other live session before removing this worktree.'
            : 'Removal never deletes unpublished files without your confirmation.',
          ...paths.length > 5 ? { details: { label: 'Show files', text: paths.join('\n') } } : {},
          primary,
          alternatives,
          more,
          chipState: sessions.length > 0 ? 'live session' : 'unpublished files',
        })
      }

      case 'removal-blocked':
      case 'discard-blocked': {
        const holders = (lifecycle?.execution?.removalHolders ?? [])
          .filter((holder): holder is typeof holder & { startedAt: number } => holder.startedAt !== null)
        const stopHolders = holders.map((holder) => ({ pid: holder.pid, startedAt: holder.startedAt }))
        const plainReason = WorktreeStateCards.plainOrFallback(lifecycle?.wait?.reason, '')
        const holderText = holders.length > 0
          ? `${holders[0].name} (PID ${holders[0].pid}) still runs from the worktree.`
          : plainReason !== ''
            ? plainReason
            : 'The worktree folder is held by another program or refused removal.'
        const primary: WorktreeCardPress = stopHolders.length > 0
          ? { id: 'stop-holders', label: WorktreeVocabulary.stopHoldersOf(holders.map((h) => h.name)), primary: true, place: 'step', stopHolders }
          : { id: 'finish-again', label: WorktreeVocabulary.tryRemovalAgainConst, primary: true, place: 'step' }
        const alternatives: WorktreeCardPress[] = stopHolders.length > 0
          ? [{ id: 'finish-again', label: WorktreeVocabulary.tryRemovalAgainConst, primary: false, place: 'step' }, WorktreeStateCards.keepWorktree()]
          : [WorktreeStateCards.keepWorktree()]
        const more: WorktreeCardPress[] = [
          ...(lifecycle?.verified?.length ?? 0) > 0 ? [{ id: 'update-main' as const, label: WorktreeVocabulary.updateMainCopyConst, primary: false, confirmLive: [] }] : [],
          WorktreeStateCards.fixWithHelper(false),
          WorktreeStateCards.openFolder(),
          WorktreeStateCards.openInVsCode(),
          ...published ? [removeAfter] : [discard],
        ]
        return WorktreeStateCards.build(cardState, 'you', {
          title: cardState === 'discard-blocked' ? 'Discard blocked' : published ? 'Published, removal blocked' : 'Removal blocked',
          happened: published
            ? `${WorktreeStateCards.publishedText(lifecycle!)} is published. The worktree cannot be removed yet.${holders.length === 0 && plainReason !== '' ? ` ${plainReason}` : ''}`
            : `The worktree cannot be removed yet.${holders.length === 0 && plainReason !== '' ? ` ${plainReason}` : ''}`,
          why: `${holderText} Jamat also retries removal in the background.`,
          ...lifecycle?.wait?.reason ? { details: { label: 'Show details', text: lifecycle.wait.reason } } : {},
          primary,
          alternatives,
          more,
          chipState: cardState === 'discard-blocked' ? 'discard blocked' : 'removal blocked',
        })
      }

      case 'discard-requested':
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Discard requested',
          happened: `The worker asks to discard this worktree: ${lifecycle?.wait?.reason ?? ''}`.trim(),
          why: 'Only you can discard a worktree with changes.',
          primary: published ? { ...WorktreeStateCards.keepWorktree(), primary: true } : { ...discard, primary: true },
          alternatives: published
            ? [{ id: 'prepare-worktree', label: WorktreeVocabulary.finishConst, primary: false }]
            : [WorktreeStateCards.keepWorktree()],
          more: published ? [] : [{ id: 'prepare-worktree', label: WorktreeVocabulary.finishConst, primary: false }],
          chipState: 'discard requested',
        })

      case 'unreadable':
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Saved state needs a newer Jamat',
          happened: 'The saved worktree record was written by an incompatible client.',
          why: 'Inspect the preserved worktree before recovery.',
          primary: { ...WorktreeStateCards.openInVsCode(), primary: true },
          alternatives: [],
          more: [],
          chipState: 'unreadable state',
        })

      case 'setup-approval':
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Approve setup commands',
          happened: 'This project declares setup commands to run in the worktree.',
          why: 'Review the commands before Jamat runs them.',
          primary: {
            id: 'agree-setup',
            label: WorktreeVocabulary.agreeAndRunConst,
            primary: true,
            place: 'step',
            ...input.setup?.acknowledgeHash === undefined ? {} : { acknowledgeSetup: input.setup.acknowledgeHash },
          },
          alternatives: [
            { id: 'cancel-setup', label: WorktreeVocabulary.discardWorktreeConst, primary: false, place: 'step', confirm: WorktreeWords.discardConfirm([]) },
          ],
          more: [],
          chipState: 'approve setup',
        })

      case 'setup-running': {
        const stepTitle = input.setup?.stepTitle
        const countSuffix = input.setup?.stepIndex !== undefined && input.setup.stepCount !== undefined && input.setup.stepCount > 0
          ? ` (${input.setup.stepIndex} of ${input.setup.stepCount})` : ''
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: stepTitle ?? 'Setting up worktree',
          happened: stepTitle === undefined ? `Preparing the new worktree${countSuffix}.` : `Running ${stepTitle}${countSuffix}.`,
          why: 'The worker starts automatically once setup finishes.',
          primary: null,
          alternatives: [],
          more: [],
          chipState: 'setting up',
        })
      }

      case 'setup-failed': {
        const stepTitle = input.setup?.stepTitle ?? 'Setup'
        const reason = input.setup?.reason
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Setup failed',
          happened: reason === undefined ? `${stepTitle} did not finish.` : `${stepTitle} failed: ${reason}`,
          why: 'Fix the setup problem and retry, or discard the unused worktree.',
          primary: { id: 'retry-setup', label: WorktreeVocabulary.retrySetupConst, primary: true },
          alternatives: input.setup?.canDiscard === true
            ? [{ id: 'discard', label: WorktreeVocabulary.discardWorktreeConst, primary: false, confirm: WorktreeWords.discardConfirm([]) }]
            : [],
          more: [WorktreeStateCards.openInVsCode()],
          chipState: 'setup failed',
        })
      }

      case 'live': {
        const syncedOnly = lifecycle !== undefined
          && (WorktreeWords.syncedOnly(lifecycle) || (lifecycle.phase === 'active' && lifecycle.actionId === null && lifecycle.facts.syncedAt !== undefined))
        return WorktreeStateCards.build(cardState, null, {
          title: syncedOnly ? 'Worktree synced; Finish not started' : 'Worktree active',
          happened: syncedOnly ? 'Worktree synced; Finish not started.' : 'Ready to finish when your work is done.',
          why: 'Finish updates the worktree, runs checks and opens the commit review.',
          primary: { id: 'prepare-worktree', label: WorktreeVocabulary.finishConst, primary: true },
          alternatives: [],
          more: [WorktreeStateCards.openInVsCode(), WorktreeStateCards.openFolder(), ...published ? [] : [discard]],
          chipState: syncedOnly ? 'synced' : 'active',
        })
      }

      case 'kept': {
        const conflicts = WorktreeStateCards.openConflictsOf(lifecycle)
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Worktree kept',
          happened: conflicts > 0
            ? `Worktree kept with ${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'}.`
            : 'The worktree and its changes are kept on disk.',
          why: 'Start Finish when ready, or discard the worktree.',
          primary: { id: 'prepare-worktree', label: WorktreeVocabulary.finishConst, primary: true },
          alternatives: [],
          more: [WorktreeStateCards.openInVsCode(), WorktreeStateCards.openFolder(), discard],
          chipState: 'kept',
        })
      }

      case 'kept-published':
        return WorktreeStateCards.build(cardState, null, {
          title: 'Worktree kept',
          happened: `${lifecycle === undefined ? 'Published revisions are' : `${WorktreeStateCards.publishedText(lifecycle)} is`} published; the worktree is kept on disk.`,
          why: 'Start another Finish for further changes, or open the worktree.',
          primary: { id: 'prepare-worktree', label: WorktreeVocabulary.finishConst, primary: true },
          alternatives: [],
          more: [WorktreeStateCards.openInVsCode(), WorktreeStateCards.openFolder()],
          chipState: 'kept',
        })

      case 'discard-running':
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: 'Discarding worktree',
          happened: 'Removing the worktree and its uncommitted changes.',
          why: 'The session closes automatically once removal finishes.',
          primary: null,
          alternatives: [],
          more: [],
          chipState: 'discarding',
        })

      case 'syncing': {
        const range = input.syncRange
        const happened = range === undefined
          ? 'Checking the repository and bringing in newer revisions.'
          : `Bringing in ${range.count} newer ${range.count === 1 ? 'revision' : 'revisions'} (r${range.from} to r${range.to}).`
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: 'Syncing with HEAD',
          happened,
          why: 'Checks run automatically once the worktree is up to date.',
          primary: null,
          alternatives: [],
          more: [],
          chipState: 'syncing',
        })
      }

      case 'syncing-worker':
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: 'Syncing worktree',
          happened: 'Bringing in newer revisions for the worker.',
          why: 'The worker continues automatically once sync completes.',
          primary: null,
          alternatives: [],
          more: [],
          chipState: 'syncing',
        })

      case 'repository-busy:retrying': {
        const repo = lifecycle?.rebase?.repository
          ?? input.repoName
          ?? (lifecycle?.execution?.roots?.[lifecycle.execution.rootCursor]?.own || undefined)
          ?? 'the repository'
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: 'Syncing newer commits',
          happened: `Someone committed to ${repo} during publishing (round ${Math.max(1, lifecycle?.outOfDate ?? 1)} of ${WorktreeTransitions.outOfDateRoundsConst}).`,
          why: 'Jamat syncs and runs checks again automatically.',
          primary: null,
          alternatives: [],
          more: [...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [], ...tail()],
          chipState: 'syncing',
        })
      }

      case 'checking': {
        const checks = lifecycle?.execution?.checks ?? []
        const cursor = lifecycle?.execution?.checkCursor ?? 0
        const current = checks[cursor]
        const runId = lifecycle?.execution?.runId
        const install = lifecycle !== undefined && WorktreeStateCards.isInstallStep(lifecycle)
        const happened = install
          ? 'Installing dependencies in the worktree.'
          : checks.length > 0 && current !== undefined
            ? `Running check ${current.name} (${cursor + 1} of ${checks.length}).`
            : 'Running project checks.'
        const stopLabel = WorktreeVocabulary.stopOf(install ? 'install' : 'check')
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: install ? 'Installing dependencies' : 'Running checks',
          happened,
          why: 'Finish opens the review automatically once checks pass.',
          primary: null,
          alternatives: [],
          more: [
            ...runId === undefined ? [] : [{ id: 'stop-run' as const, label: stopLabel, primary: false, runId, place: 'step' as const }],
            ...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
            ...tail(),
          ],
          chipState: install ? 'installing' : 'checking',
        })
      }

      case 'worker-resolving': {
        const agent = input.agentName ?? 'The worker'
        const openCount = WorktreeStateCards.openConflictsOf(lifecycle)
        return WorktreeStateCards.build(cardState, 'agent', {
          title: 'Worker resolving conflicts',
          happened: openCount > 0
            ? `${agent} is resolving ${openCount} ${openCount === 1 ? 'conflict' : 'conflicts'} in the worktree.`
            : `${agent} is settling conflicts in the worktree.`,
          why: 'Jamat checks the conflicts automatically once the worker finishes.',
          primary: null,
          alternatives: input.workerSessionId === undefined
            ? []
            : [{ id: 'open-worker', label: WorktreeVocabulary.openWorkerConst, primary: false, localOnly: true }],
          more: [...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [], ...tail()],
          chipState: 'resolving',
        })
      }

      case 'merger-resolving': {
        const agent = input.agentName ?? 'The merger'
        const runId = lifecycle?.execution?.merger?.runId
        const set = lifecycle?.syncConflictSet
        const openCount = WorktreeStateCards.openConflictsOf(lifecycle)
        const rulesSettled = (set?.entries.filter((entry) => entry.state === 'settled' && entry.by === 'jamat').length ?? 0)
        return WorktreeStateCards.build(cardState, 'agent', {
          title: 'Merging conflicts',
          happened: set !== undefined
            ? `Merger resolves ${openCount} ${openCount === 1 ? 'conflict' : 'conflicts'}; rules settled ${rulesSettled}.`
            : `${agent} is settling conflicts in the worktree.`,
          why: 'Jamat checks the conflicts automatically once the merger finishes.',
          primary: null,
          alternatives: runId === undefined
            ? []
            : [{ id: 'open-merger', label: WorktreeVocabulary.openMergerConst, primary: false, runId }],
          more: [
            ...runId === undefined ? [] : [{ id: 'stop-agent' as const, label: WorktreeVocabulary.stopOf('merger'), primary: false, runId, place: 'step' as const }],
            ...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
            ...tail(),
          ],
          chipState: 'merging',
        })
      }

      case 'preparing': {
        const files = input.preparingFiles ?? lifecycle?.execution?.preparingFiles
        const noChecks = (lifecycle?.execution?.checks.length ?? 0) === 0
        const happened = files !== undefined && files > 0
          ? `Preparing the review of ${files} ${files === 1 ? 'file' : 'files'}${noChecks ? '; no checks declared' : ''}.`
          : noChecks
            ? 'Preparing the review; no checks declared.'
            : 'Preparing the review.'
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: 'Preparing review',
          happened,
          why: noChecks
            ? 'No checks are declared; the review opens automatically once preparation completes.'
            : 'The review opens automatically once preparation completes.',
          primary: null,
          alternatives: [],
          more: [...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [], ...tail()],
          chipState: 'preparing',
        })
      }

      case 'worker-busy': {
        const detail = lifecycle?.awaitingIdleReason
          ?? WorktreeStateCards.plainOrFallback(lifecycle?.wait?.reason, 'active turn in progress')
        return WorktreeStateCards.build(cardState, 'agent', {
          title: 'Waiting for worker',
          happened: `The worker is still working: ${detail}`,
          why: 'Sync starts automatically once the worker is idle, or you can sync now.',
          primary: null,
          alternatives: [],
          more: [
            { id: 'finish-again', label: WorktreeVocabulary.syncNowConst, primary: false, place: 'step', confirmWorking: true, confirm: `Sync although ${detail}?` },
            ...beforeCommit ? [WorktreeStateCards.backToWork(false)] : [],
            ...tail(),
          ],
          chipState: 'waiting for worker',
        })
      }

      case 'awaiting-idle': {
        const detail = lifecycle?.awaitingIdleReason ?? 'active turn in progress'
        return WorktreeStateCards.build(cardState, 'agent', {
          title: 'Waiting for idle worker',
          happened: `Waiting until the worker stops writing: ${detail}`,
          why: 'Publishing starts automatically once the worker is idle, or you can publish now.',
          primary: null,
          alternatives: [],
          more: [
            { id: 'finish-again', label: WorktreeVocabulary.publishNowConst, primary: false, place: 'step', confirmWorking: true, confirm: `Publish although ${detail}?` },
            ...tail(),
          ],
          chipState: 'waiting for worker',
        })
      }

      case 'publishing': {
        const step = lifecycle?.step
        const activeRoot = lifecycle?.execution?.roots?.[lifecycle.execution.rootCursor]
        const repo = input.repoName
          ?? (activeRoot?.bounds?.repository ? basename(activeRoot.bounds.repository) : undefined)
          ?? (activeRoot?.own && activeRoot.own !== '' ? activeRoot.own : undefined)
          ?? (lifecycle?.execution?.root ? basename(lifecycle.execution.root) : undefined)
          ?? 'SVN'
        let title = 'Publishing changes'
        let happened = `Publishing to ${repo}.`
        let chipState = 'publishing'
        if (step === 'verifying') {
          title = 'Verifying publication'
          happened = 'Checking the published revision in the repository and worktree.'
          chipState = 'verifying'
        } else if (step === 'removing') {
          title = 'Removing worktree'
          happened = 'Removing the published worktree from disk.'
          chipState = 'removing'
        } else if (step === 'recording') {
          title = 'Recording result'
          happened = 'Saving the published worktree outcome.'
        } else if (step === 'stopping-worker') {
          title = 'Stopping worker'
          happened = 'Stopping the worker before removal.'
        } else if (step === 'disposing') {
          title = 'Cleaning up'
          happened = 'Reverting setup changes before ending.'
        }
        return WorktreeStateCards.build(cardState, 'jamat', {
          title,
          happened,
          why: 'Jamat finishes the remaining steps automatically.',
          primary: null,
          alternatives: [],
          more: [],
          chipState,
        })
      }

      case 'continue-running': {
        const step = input.continuation!.step
        let happened: string
        switch (step) {
          case 'awaiting-update': happened = 'Waiting for the main copy update to finish cleanly.'; break
          case 'converting': happened = 'Converting the session to run in the main copy.'; break
          case 'moving': happened = 'Moving the conversation to the main copy.'; break
          case 'resuming': happened = 'Resuming the conversation in the main copy.'; break
          case 'delivering': happened = 'Delivering the testing prompt to the resumed session.'; break
          default: throw new Error(`Unknown continuation step: ${JSON.stringify(step satisfies never)}`)
        }
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: 'Continuing in main copy',
          happened,
          why: 'Jamat switches you to the main copy session automatically.',
          primary: null,
          alternatives: [],
          more: [],
          chipState: 'continuing',
        })
      }

      case 'continue-failed': {
        const failed = input.continuation!.failed!
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Continue in main copy failed',
          happened: `Continue in main copy stopped at ${failed.step}: ${failed.reason}`,
          why: 'Your published revision is safe; retry continuation or start a linked session in the main copy.',
          primary: { id: 'continue-main', label: WorktreeVocabulary.continueInMainCopyConst, primary: true },
          alternatives: failed.fallback === 'linked-session'
            ? [{ id: 'start-linked-session', label: WorktreeVocabulary.startLinkedSessionConst, primary: false, note: 'Opens a new session in the main copy linked to this worktree summary.' }]
            : [],
          more: [],
          chipState: 'continue failed',
        })
      }

      case 'update-pending': {
        const live = input.liveSessions ?? []
        const names = live.map((session) => session.title).join(', ')
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Update main copy',
          happened: live.length > 0
            ? `${live.length} live ${live.length === 1 ? 'session runs' : 'sessions run'} in the main copy: ${names}.`
            : 'Your published revision is ready to pull into the main copy.',
          why: live.length > 0
            ? 'Updating changes files under those sessions.'
            : 'Your main copy does not have the published revision yet.',
          primary: {
            id: 'update-main',
            label: WorktreeVocabulary.updateMainCopyConst,
            primary: true,
            confirmLive: live.map((session) => session.sessionId),
          },
          alternatives: [{ id: 'later', label: WorktreeVocabulary.laterConst, primary: false }],
          more: input.removableLanded === true
            ? [{ id: 'remove-row', label: WorktreeVocabulary.endSessionConst, primary: false, confirm: 'Remove this landed row? The published revision stays in SVN.' }]
            : [],
          chipState: 'update main copy',
        })
      }

      case 'update-queued': {
        const behind = input.action?.queuedBehind
        const whoText = behind === undefined ? null : (behind.title || behind.sessionId)
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: 'Update queued',
          happened: whoText === null
            ? 'Waiting for another SVN operation in the main copy to finish.'
            : `Waiting for the update of session ${whoText}.`,
          why: whoText === null
            ? 'Jamat starts the update automatically once the main copy is free.'
            : 'Jamat starts this update automatically once that update finishes.',
          primary: null,
          alternatives: [],
          more: [{
            id: 'later',
            label: WorktreeVocabulary.laterConst,
            primary: false,
            ...behind === undefined ? {} : { deferQueued: true as const },
          }],
          chipState: 'update queued',
        })
      }

      case 'update-running': {
        const fallback = input.action?.updateScopeFallback === true
        const count = input.action?.updateLandedCount
        const happened = fallback
          ? 'Updating the whole main copy because the landed scope could not be built.'
          : count !== undefined && count > 0
            ? `Updating ${count} landed ${count === 1 ? 'path' : 'paths'} of the main copy.`
            : 'Running svn update in the main copy.'
        return WorktreeStateCards.build(cardState, 'jamat', {
          title: 'Updating main copy',
          happened,
          why: 'Jamat verifies the landing automatically once the update completes.',
          primary: null,
          alternatives: [],
          more: [],
          chipState: 'updating',
        })
      }

      case 'update-resolver': {
        const agent = input.agentName ?? 'The agent'
        const runId = input.action?.runId
        return WorktreeStateCards.build(cardState, 'agent', {
          title: 'Resolving update conflicts',
          happened: `${agent} is settling conflicts in the main copy.`,
          why: 'Jamat verifies the resolution automatically once the agent finishes.',
          primary: null,
          alternatives: runId === undefined
            ? []
            : [{ id: 'open-merger', label: WorktreeVocabulary.openMergerConst, primary: false, runId }],
          more: runId === undefined
            ? []
            : [{ id: 'stop-agent', label: WorktreeVocabulary.stopOf('merger'), primary: false, runId, place: 'step' }],
          chipState: 'resolving',
        })
      }

      case 'update-conflicts': {
        const set = input.action?.conflictSet
        const openEntries = (set?.entries ?? []).filter((entry) => entry.state !== 'settled')
        const openCount = openEntries.length + (set?.more ?? 0)
        const hasOpenText = openEntries.some((entry) => entry.kind === 'text' && entry.shape !== 'binary' && entry.shape !== 'text-unreadable')
        const hasSaved = (input.action?.updateProtection?.saved.length ?? 0) > 0
        const primary: WorktreeCardPress = hasOpenText
          ? { id: 'resolve-in-editor', label: WorktreeVocabulary.resolveInEditorConst, primary: true, place: 'step' }
          : { id: 'finish-again', label: WorktreeVocabulary.checkConflictsConst, primary: true, place: 'step' }
        const alternatives: WorktreeCardPress[] = hasOpenText
          ? [
            { id: 'resolve-with-agent', label: WorktreeVocabulary.mergeWithAgentConst, primary: false, place: 'step' },
            WorktreeStateCards.fixWithHelper(false),
          ]
          : [WorktreeStateCards.fixWithHelper(false)]
        const more: WorktreeCardPress[] = [
          ...hasSaved ? [{ id: 'show-saved-copies' as const, label: WorktreeVocabulary.showSavedCopiesConst, primary: false, localOnly: true as const }] : [],
          ...hasOpenText ? [{ id: 'finish-again' as const, label: WorktreeVocabulary.checkConflictsConst, primary: false, place: 'step' as const }] : [],
          WorktreeStateCards.openInVsCode(),
        ]
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Update conflicts',
          happened: openCount > 0
            ? `The update brought ${openCount} ${openCount === 1 ? 'conflict' : 'conflicts'} with local edits.`
            : 'The update brought conflicts with local edits.',
          why: 'Settle the conflicts so the main copy update can complete.',
          primary,
          alternatives,
          more,
          chipState: 'update conflicts',
        })
      }

      case 'update-backup-refused': {
        const reason = input.action?.needs?.reason ?? ''
        const refusal = input.action?.backupRefusal
        const details = reason.trim() === '' ? undefined : { label: WorktreeCardCauses.svnOutputLabelConst, text: reason.trim() }
        const alternatives: WorktreeCardPress[] = [{ id: 'later', label: WorktreeVocabulary.laterConst, primary: false }]
        const more: WorktreeCardPress[] = [WorktreeStateCards.openFolder(), WorktreeStateCards.openInVsCode()]
        if (refusal !== undefined) {
          const kind = refusal.kind
          switch (kind) {
            case 'over-limit':
              return WorktreeStateCards.build(cardState, 'you', {
                title: 'Backup refused',
                happened: `${refusal.path} is ${SvnSetupDirectory.formatBytes(refusal.bytes)}, over the ${SvnSetupDirectory.formatBytes(refusal.limit)} backup limit.`,
                why: 'Exclude it from backups to update without copying that folder, or clean it up first.',
                details,
                primary: { id: 'leave-out-of-backups', label: WorktreeVocabulary.leaveOutOfBackupsConst, primary: true, pattern: refusal.path },
                alternatives,
                more,
                chipState: 'backup refused',
              })
            case 'link':
              return WorktreeStateCards.build(cardState, 'you', {
                title: 'Backup refused',
                happened: `${refusal.path} cannot be saved before the update: it is a link or junction${refusal.target ? ` to ${refusal.target}` : ''}.`,
                why: 'Jamat never follows links when backing up local files. Exclude it to update without saving it.',
                details,
                primary: { id: 'leave-out-of-backups', label: WorktreeVocabulary.leaveOutOfBackupsConst, primary: true, pattern: refusal.path },
                alternatives,
                more,
                chipState: 'backup refused',
              })
            case 'metadata':
              return WorktreeStateCards.build(cardState, 'you', {
                title: 'Backup refused',
                happened: `${refusal.path} cannot be saved before the update: repository metadata folder.`,
                why: 'Jamat does not copy nested repository metadata into backups. Exclude it to continue the update.',
                details,
                primary: { id: 'leave-out-of-backups', label: WorktreeVocabulary.leaveOutOfBackupsConst, primary: true, pattern: refusal.path },
                alternatives,
                more,
                chipState: 'backup refused',
              })
            case 'changing':
              return WorktreeStateCards.build(cardState, 'you', {
                title: 'Backup refused',
                happened: `${refusal.path} cannot be saved before the update: file changed during the backup copy.`,
                why: 'Another program wrote to that file during the copy. Exclude it or pause that program, then retry.',
                details,
                primary: { id: 'leave-out-of-backups', label: WorktreeVocabulary.leaveOutOfBackupsConst, primary: true, pattern: refusal.path },
                alternatives,
                more,
                chipState: 'backup refused',
              })
            case 'copy-failed':
              return WorktreeStateCards.build(cardState, 'you', {
                title: 'Backup failed',
                happened: `Saving your changes failed: ${refusal.path} (${refusal.code}).`,
                why: 'The main copy was not touched. Free disk space or fix permissions, then retry.',
                details,
                primary: {
                  id: 'update-main',
                  label: WorktreeVocabulary.retryConst,
                  primary: true,
                  confirmLive: (input.liveSessions ?? []).map((session) => session.sessionId),
                },
                alternatives,
                more,
                chipState: 'backup failed',
              })
            default:
              throw new Error(`Unknown backup refusal kind: ${JSON.stringify(kind satisfies never)}`)
          }
        }
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Backup refused',
          happened: WorktreeStateCards.plainOrFallback(reason, 'Jamat could not back up overlapping local changes before updating.'),
          why: 'Move or commit those local changes yourself, then retry.',
          details,
          primary: {
            id: 'update-main',
            label: WorktreeVocabulary.retryConst,
            primary: true,
            confirmLive: (input.liveSessions ?? []).map((session) => session.sessionId),
          },
          alternatives,
          more,
          chipState: 'backup refused',
        })
      }

      case 'update-failed': {
        const reason = input.action?.needs?.reason ?? ''
        const failure = input.action?.needs?.failure
        const operation = failure?.operation ?? 'update'
        const classified = failure !== undefined
          ? {
            failure: failure.class,
            cause: WorktreeCardCauses.of(failure.class, operation, {
              url: failure.url ?? WorktreeCardCauses.urlOf(reason) ?? input.repoUrl,
              path: failure.path,
              user: failure.user,
              mainCopy: true,
            }),
            details: reason.trim() === '' ? undefined : { label: WorktreeCardCauses.svnOutputLabelConst, text: reason.trim() },
          }
          : WorktreeCardCauses.fromReason(reason, operation, { url: input.repoUrl, mainCopy: true })
        const revs = input.landedRevisions !== undefined && input.landedRevisions.length > 0
          ? ` (${input.landedRevisions.join(', ')})` : ''
        const isAuth = classified.failure === 'auth' || classified.failure === 'forbidden'
        return WorktreeStateCards.build(cardState, 'you', {
          title: isAuth ? `SVN sign-in needed${revs}` : `Update failed${revs}`,
          happened: classified.cause.happened,
          why: classified.cause.why,
          details: classified.details,
          primary: {
            id: 'update-main',
            label: isAuth ? WorktreeVocabulary.retryAfterSignInConst : WorktreeVocabulary.retryConst,
            primary: true,
            confirmLive: (input.liveSessions ?? []).map((session) => session.sessionId),
          },
          alternatives: [{ id: 'later', label: WorktreeVocabulary.laterConst, primary: false }],
          more: [WorktreeStateCards.openInVsCode()],
          chipState: isAuth ? 'sign-in needed' : 'update failed',
        })
      }

      case 'landing-blocked': {
        const landing = input.landing!
        const revs = (input.landedRevisions !== undefined && input.landedRevisions.length > 0
          ? input.landedRevisions
          : landing.newest.map((entry) => /r\d+$/.exec(entry)?.[0] ?? entry)).join(', ') || 'The published revision'
        const acceptPress: WorktreeCardPress = {
          id: 'accept-landed',
          label: WorktreeVocabulary.acceptAsLandedConst,
          primary: false,
          confirm: 'Accept this row as landed without proving it in the main copy? The worktree result stays recorded as published, not proven in the main copy.',
        }
        if (landing.pin !== undefined)
          return WorktreeStateCards.build(cardState, 'you', {
            title: 'Landing cannot be proven',
            happened: `${landing.pin.mount} is pinned at r${landing.pin.pinned} in the main copy (published r${landing.pin.published}).`,
            why: 'Update the external pin in the main copy, or choose Accept as landed; the worktree result stays.',
            primary: { ...WorktreeStateCards.openInVsCode(), primary: true },
            alternatives: [acceptPress],
            more: [WorktreeStateCards.openFolder()],
            chipState: 'landing blocked',
          })
        if (landing.sparse !== undefined)
          return WorktreeStateCards.build(cardState, 'you', {
            title: 'Landing cannot be proven',
            happened: `${revs} cannot be proven: ${landing.sparse} is sparse or switched in the main copy.`,
            why: 'An SVN update does not change a sparse depth or switched URL. To accept it, choose Accept as landed; the worktree result stays.',
            primary: { ...WorktreeStateCards.openInVsCode(), primary: true },
            alternatives: [acceptPress],
            more: [WorktreeStateCards.openFolder()],
            chipState: 'landing blocked',
          })
        const local = landing.local!
        if (local.blocker !== undefined)
          return WorktreeStateCards.build(cardState, 'you', {
            title: 'Landing cannot be proven',
            happened: `${revs} deleted ${local.path}; it is still there (${local.blocker}).`,
            why: 'Move that entry away; Jamat checks the landing again by itself. To accept it, choose Accept as landed; the worktree result stays.',
            primary: { ...WorktreeStateCards.openFolder(), primary: true },
            alternatives: [acceptPress],
            more: [WorktreeStateCards.openInVsCode()],
            chipState: 'landing blocked',
          })
        return WorktreeStateCards.build(cardState, 'you', {
          title: 'Landing cannot be proven',
          happened: local.summary,
          why: 'An SVN update does not clear this local state in the main copy.',
          primary: { ...WorktreeStateCards.openInVsCode(), primary: true },
          alternatives: [acceptPress],
          more: [WorktreeStateCards.openFolder()],
          chipState: 'landing blocked',
        })
      }

      case 'landed-proven': {
        const landing = input.landing!
        const revs = (input.landedRevisions !== undefined && input.landedRevisions.length > 0
          ? input.landedRevisions
          : (input.outcome?.revisions ?? landing.newest).map((entry) => /r\d+$/.exec(entry)?.[0] ?? entry)).join(', ') || 'the update'
        const since = WorktreeStateCards.clockTimeOf(landing.provenAt!)
        const leftover = landing.leftover?.removable === true ? landing.leftover : undefined
        const more: WorktreeCardPress[] = [
          { id: 'open-review-readonly', label: WorktreeVocabulary.openReviewReadOnlyConst, primary: false, localOnly: true },
          ...leftover === undefined ? [] : [{
            id: 'delete-leftover' as const,
            label: WorktreeVocabulary.deleteLeftoverConst,
            primary: false,
            path: leftover.path,
            confirmPaths: [leftover.path],
            confirm: `Delete excluded leftover ${leftover.path} in the main copy? Jamat verifies again that only backup-excluded content or empty directories remain before deleting it.`,
          }],
        ]
        return WorktreeStateCards.build(cardState, null, {
          title: 'Published and landed',
          happened: `Published ${revs}, in the main copy since ${since}.`,
          why: leftover === undefined
            ? 'The published revisions are in the main copy.'
            : `An excluded leftover remains at ${leftover.path}; you can delete it from More or close this row.`,
          primary: { id: 'close-landed', label: WorktreeVocabulary.closeConst, primary: true },
          alternatives: [],
          more,
          chipState: 'published',
        })
      }

      case 'landed-kept-mine': {
        const keptMine = (input.landing?.keptMine?.length ?? 0) > 0 ? input.landing!.keptMine! : input.outcome!.keptMine!
        const backup = input.outcome?.backup
        const leftover = input.landing?.leftover?.removable === true ? input.landing.leftover : undefined
        const revs = (input.landedRevisions !== undefined && input.landedRevisions.length > 0
          ? input.landedRevisions
          : (input.outcome?.revisions ?? input.landing?.newest ?? []).map((entry) => /r\d+$/.exec(entry)?.[0] ?? entry)).join(', ') || 'the update'
        const more: WorktreeCardPress[] = [
          { id: 'open-review-readonly', label: WorktreeVocabulary.openReviewReadOnlyConst, primary: false, localOnly: true },
          ...backup !== undefined && backup.files.length > 0 ? [
            WorktreeStateCards.openFolder(),
            {
              id: 'restore-backup' as const,
              label: WorktreeVocabulary.restoreSavedChangesConst,
              primary: false,
              ...backup.actionId === undefined ? {} : { actionId: backup.actionId },
              confirm: 'Restore your saved changes to the main copy? Files edited after the update will be kept.',
            },
          ] : [],
          ...leftover === undefined ? [] : [{
            id: 'delete-leftover' as const,
            label: WorktreeVocabulary.deleteLeftoverConst,
            primary: false,
            path: leftover.path,
            confirmPaths: [leftover.path],
            confirm: `Delete excluded leftover ${leftover.path} in the main copy? Jamat verifies again that only backup-excluded content or empty directories remain before deleting it.`,
          }],
        ]
        return WorktreeStateCards.build(cardState, null, {
          title: 'Published and landed',
          happened: `Published ${revs}; your version of ${keptMine.join(', ')} kept in the main copy.`,
          why: backup !== undefined && backup.files.length > 0
            ? `The main copy is at the published revision with your local version kept; backup saved in ${backup.directory}.`
            : 'The main copy is at the published revision with your local version kept.',
          primary: { id: 'close-landed', label: WorktreeVocabulary.closeConst, primary: true },
          alternatives: [],
          more,
          chipState: 'published',
        })
      }

      case 'landed-backup': {
        const backup = input.outcome!.backup!
        const proven = input.landing?.provenAt !== undefined
        const leftover = input.landing?.leftover?.removable === true ? input.landing.leftover : undefined
        const count = backup.files.length
        const revs = (input.landedRevisions !== undefined && input.landedRevisions.length > 0
          ? input.landedRevisions
          : input.outcome!.revisions.map((entry) => /r\d+$/.exec(entry)?.[0] ?? entry)).join(', ') || 'the update'
        return WorktreeStateCards.build(cardState, null, {
          title: 'Published and updated',
          happened: `Published ${revs}; ${count} of your ${count === 1 ? 'change' : 'changes'} saved in ${backup.directory}.`,
          why: 'The saved backup stays until you remove this result.',
          primary: { id: proven ? 'close-landed' : 'remove-row', label: WorktreeVocabulary.closeConst, primary: true },
          alternatives: [],
          more: [
            WorktreeStateCards.openFolder(),
            {
              id: 'restore-backup',
              label: WorktreeVocabulary.restoreSavedChangesConst,
              primary: false,
              ...backup.actionId === undefined ? {} : { actionId: backup.actionId },
              confirm: 'Restore your saved changes to the main copy? Files edited after the update will be kept.',
            },
            ...proven ? [{ id: 'open-review-readonly' as const, label: WorktreeVocabulary.openReviewReadOnlyConst, primary: false, localOnly: true as const }] : [],
            ...leftover === undefined ? [] : [{
              id: 'delete-leftover' as const,
              label: WorktreeVocabulary.deleteLeftoverConst,
              primary: false,
              path: leftover.path,
              confirmPaths: [leftover.path],
              confirm: `Delete excluded leftover ${leftover.path} in the main copy? Jamat verifies again that only backup-excluded content or empty directories remain before deleting it.`,
            }],
          ],
          chipState: 'published',
        })
      }

      case 'nothing-to-publish': {
        const outside = input.outcome?.labelled?.filter((entry) => entry.label === 'inferred') ?? []
        const revs = outside.map((entry) => `r${entry.revision}`).join(', ')
        return WorktreeStateCards.build(cardState, null, {
          title: 'Nothing to publish',
          happened: revs === ''
            ? 'Nothing to publish; the worktree had no changes.'
            : `Published ${revs} outside Finish, nothing left to publish.`,
          why: revs === '' ? 'The worktree has been closed.' : 'The worktree has been closed; the revision stays in the landing obligation.',
          primary: { id: 'remove-row', label: 'Close', primary: true },
          alternatives: [],
          more: [],
          chipState: 'nothing to publish',
        })
      }

      case 'discarded':
        return WorktreeStateCards.build(cardState, null, {
          title: 'Worktree discarded',
          happened: 'The worktree and its uncommitted changes were discarded.',
          why: 'Nothing was published to SVN.',
          primary: null,
          alternatives: [],
          more: [],
          chipState: 'discarded',
        })

      default:
        throw new Error(`Unknown card state: ${JSON.stringify(cardState satisfies never)}`)
    }
  }

  private static build(state: WorktreeCardState, who: WorktreeCardWho | null, spec: CardSpec): WorktreeStateCard {
    const chip: WorktreeCardChip = spec.primary === null
      ? { who, state: spec.chipState }
      : { who, state: spec.chipState, primary: spec.primary.label }
    return {
      state,
      who,
      title: spec.title,
      happened: spec.happened,
      why: spec.why,
      ...spec.details === undefined ? {} : { details: spec.details },
      primary: spec.primary,
      alternatives: spec.alternatives ?? [],
      more: spec.more ?? [],
      chip,
    }
  }

  private static fixWithHelper(primary: boolean, note?: string): WorktreeCardPress {
    return { id: 'solve-with-agent', label: WorktreeVocabulary.fixWithHelperConst, primary, localOnly: true, ...note === undefined ? {} : { note } }
  }

  private static backToWork(primary: boolean, note?: string): WorktreeCardPress {
    return { id: 'back-to-work', label: WorktreeVocabulary.backToWorkConst, primary, ...note === undefined ? {} : { note } }
  }

  private static keepWorktree(): WorktreeCardPress {
    return { id: 'keep', label: WorktreeVocabulary.keepWorktreeConst, primary: false }
  }

  private static openInVsCode(): WorktreeCardPress {
    return { id: 'open-in-vscode', label: WorktreeVocabulary.openInVsCodeConst, primary: false, localOnly: true }
  }

  private static openFolder(): WorktreeCardPress {
    return { id: 'open-folder', label: WorktreeVocabulary.openFolderConst, primary: false, localOnly: true }
  }

  private static plainDiscardPress(changedFiles?: number): WorktreeCardPress {
    return { id: 'discard', label: WorktreeVocabulary.discardWorktreeConst, primary: false, confirm: WorktreeWords.discardConfirm([], { changedFiles }) }
  }

  private static discardPress(state: WorktreeLifecycle, changedFiles?: number): WorktreeCardPress {
    const conflicts = WorktreeStateCards.openConflictsOf(state)
    return {
      id: 'discard',
      label: WorktreeVocabulary.discardWorktreeConst,
      primary: false,
      confirm: WorktreeWords.discardConfirm(WorktreePublication.uncertain(state), { changedFiles, conflicts }),
    }
  }

  private static plainRemoveWorktreePress(): WorktreeCardPress {
    return { id: 'remove-worktree', label: WorktreeVocabulary.removeWorktreeConst, primary: false }
  }

  private static removeWorktreePress(_state: WorktreeLifecycle): WorktreeCardPress {
    return { id: 'remove-worktree', label: WorktreeVocabulary.removeWorktreeConst, primary: false }
  }

  private static openConflictsOf(lifecycle: WorktreeLifecycle | undefined): number {
    if (lifecycle === undefined) return 0
    const set = lifecycle.syncConflictSet
    if (set !== undefined) {
      const open = set.entries.filter((entry) => entry.state !== 'settled').length + set.more
      if (open > 0) return open
    }
    return lifecycle.conflictMemory?.paths.length ?? 0
  }

  private static outsidePathsOf(reason: string): string[] {
    const lines = reason.split(/\r?\n/).slice(1)
    const paths: string[] = []
    for (const raw of lines) {
      const line = raw.trim()
      if (line === '' || /^svn:/i.test(line)) continue
      const match = /^([^:]+):/.exec(line)
      if (match !== null) paths.push(match[1].trim())
    }
    return paths
  }

  private static differencePathsOf(reason: string): string[] {
    const afterColon = /:\s*(.+)$/.exec(reason.split(/\r?\n/)[0] ?? '')?.[1]
    if (afterColon !== undefined) {
      const candidates = afterColon.split(/,\s*/).map((part) => part.trim()).filter((part) => part.length > 0 && !/\s/.test(part))
      if (candidates.length > 0) return candidates
    }
    return WorktreeStateCards.outsidePathsOf(reason)
  }

  private static publishedText(state: WorktreeLifecycle): string {
    const revisions = WorktreePublication.retain(state).publication?.revisions ?? []
    if (revisions.length === 0) return 'the published revision'
    const mounts = WorktreePublication.mountsOf(state)
    return revisions.map((entry) => SvnRevisionLabels.nameOf(entry, mounts)).join(', ')
  }

  private static clockTimeOf(at: number): string {
    const date = new Date(at)
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  }

  private static plainOrFallback(text: string | undefined, fallback: string): string {
    if (text === undefined) return fallback
    const trimmed = text.trim()
    if (trimmed === '' || WorktreeCardCauses.hasRawOutput(trimmed)) return fallback
    return trimmed
  }

  private static svnOpOf(step: FinishStep | undefined): SvnStepKind {
    switch (step) {
      case 'committing': return 'commit'
      case 'syncing': case 'worker-resolving': return 'update'
      case 'verifying': case 'reviewing': case 'checking': case 'awaiting-idle':
      case 'disposing': case 'stopping-worker': case 'removing': case 'recording': case undefined:
        return 'status'
      default: throw new Error(`Unknown Finish step: ${JSON.stringify(step satisfies never)}`)
    }
  }

  /** Checks if an install command is active on the checking step. */
  static isInstallStep(lifecycle: WorktreeLifecycle): boolean {
    return lifecycle.execution !== undefined && SvnActionStages.installOf(lifecycle.execution) !== null
  }
}
