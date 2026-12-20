import { basename, dirname, resolve } from 'node:path'

import { PathCompare } from '../../shared/pathCompare'
import type { SvnConflictKind, SvnConflictOption, SvnLogEntry } from '../../svn/svn.types'
import { SvnConflictShapes } from '../../svn/svnConflictShapes'
import type { SvnActionConflictEntry, SvnActionConflictSet } from '../../sessionManager/worktreeSessionRecords'
import { SessionScriptDefinitions } from '../../sessionManager/worktreeSessionScripts'
import { WorktreeAgentTasks, type WorktreeAgentTaskDraft } from '../worktreeAgentTasks'
import { WorkerResumePolicy } from '../worktreeState'
import { WorktreeStepLimits, type WorktreeStepLimit } from '../finish/worktreeStepLimits'
import { SvnConflictWords } from './svnConflictWords'

/** What a brief is written from: the session, its working copy, the set and the other commits. */
export interface SvnMergerBriefInput {
  title: string
  root: string
  set: SvnActionConflictSet
  /** The commits the update brought, oldest first. */
  log: readonly SvnLogEntry[]
}

/**
 * The merger of an SVN Finish: the agent task it runs as and what it is told (D16). It runs in the
 * worktree, decides each path the rules left and settles it with one `conflict_decide` call with its
 * reason; Jamat runs every svn write. The proposal forks the worker's conversation where its driver
 * takes the task (D15), so it knows why each change was made.
 */
export class SvnMergerLauncher {
  static readonly idleLimitMilliseconds = WorktreeStepLimits.limitOf('merger')

  /**
   * The longest gap between two looks of this client process that still continues the worker's idle
   * stretch. A hidden window looks every 15 s and a slow session queue later; a 10 s bound never let
   * the worker's time reach the merger while the window was hidden. A longer gap, or the first look of
   * a new client process (`lastLookAt` undefined), starts a new stretch.
   */
  static readonly lookGapMilliseconds = 60_000
  /** A merger whose Claude has not confirmed its conversation by then is held, by a startup dialog for example (008). */
  static readonly startLimitMilliseconds = WorktreeStepLimits.limitOf('merger-start')

  /**
   * Who works on the open conflicts and for how long, read from time stamps: `observedAt` starts the
   * current stretch and `milliseconds` holds the time before it. The worker counts idle time only, the
   * merger wall time since its start or its last settlement. `changed` is false while nothing but the
   * clock moved, so a drive writes the record only on a change (a write each poll rewrote the records
   * file every 2 s).
   */
  static fallback(state: import('../worktreeState').WorktreeLifecycle, idle: boolean, at: number, lastLookAt?: number, workerLost = false): {
    action: 'wait' | 'merger' | 'limit'; limit?: WorktreeStepLimit; progress: NonNullable<import('../worktreeState').WorktreeLifecycle['conflictProgress']>; changed: boolean
  } {
    const settled = state.syncConflictSet?.entries.filter((entry) => entry.state === 'settled').length ?? 0
    const generation = JSON.stringify([state.actionId, state.syncConflictSet?.baseRevision, state.syncConflictSet?.revision,
      state.syncConflictSet?.entries.map((entry) => entry.path).sort()])
    const merger = state.execution?.merger
    const previous = state.conflictProgress?.generation === generation ? state.conflictProgress : undefined
    // A live merger keeps its paths when a settlement adds new ones; only its end gives them back.
    const owner = merger !== undefined && merger.endedAt === undefined ? 'merger' as const : previous?.owner ?? 'worker' as const
    const continuous = lastLookAt !== undefined && at - lastLookAt <= SvnMergerLauncher.lookGapMilliseconds
    let progress: NonNullable<import('../worktreeState').WorktreeLifecycle['conflictProgress']>
    if (previous === undefined || previous.settled !== settled || previous.owner !== owner)
      progress = { generation, owner, settled, observedAt: at, idle, milliseconds: 0 }
    else if (owner === 'merger' || (!previous.idle && !idle) || (previous.idle && idle && continuous)) progress = previous
    else progress = { ...previous, observedAt: at, idle, milliseconds: previous.milliseconds + (previous.idle && continuous ? Math.max(0, at - previous.observedAt) : 0) }
    const changed = progress !== previous
    const elapsed = progress.milliseconds + (progress.owner === 'merger' || progress.idle ? Math.max(0, at - progress.observedAt) : 0)
    if (state.step !== 'worker-resolving' || !state.syncConflictSet?.entries.some((entry) => entry.state !== 'settled')) return { action: 'wait', progress, changed }
    if (progress.owner === 'worker') {
      if (workerLost || WorkerResumePolicy.isLost(state) || elapsed >= SvnMergerLauncher.idleLimitMilliseconds)
        return { action: 'merger', progress: { ...progress, owner: 'merger', observedAt: at, milliseconds: 0 }, changed: true }
      return { action: 'wait', progress, changed }
    }
    else if (progress.owner === 'merger') {
      const existing = state.execution?.limit
      if (existing?.role === 'merger-start' && existing.reachedAt !== undefined) return { action: 'wait', progress, changed }
      const startedAt = progress.observedAt - progress.milliseconds
      const baseLimit: WorktreeStepLimit = existing?.role === 'merger' && existing.startedAt === startedAt
        && (merger === undefined || existing.runId === merger.runId)
        ? existing
        : { role: 'merger', ...merger === undefined ? {} : { runId: merger.runId }, startedAt }
      if (WorktreeStepLimits.reached(baseLimit, at))
        return { action: 'limit', limit: { ...baseLimit, reachedAt: at }, progress, changed }
      return { action: 'wait', progress, changed }
    }
    else throw new Error(`Unknown conflict owner: ${JSON.stringify(progress.owner satisfies never)}`)
  }

  /**
   * What a drive does with a live merger: stop one that has no path an agent may settle left (the
   * worker or the person settled them), or ask the person once it never confirmed its conversation
   * within the start limit (D20). Null leaves it working; its idle limit stays with `fallback`.
   */
  static supervise(
    set: SvnActionConflictSet | undefined,
    merger: { startedAt: number; runId?: string },
    confirmed: boolean,
    at: number,
    existingLimit?: WorktreeStepLimit,
  ): 'spent' | 'unstarted' | null {
    if (!(set?.entries ?? []).some((entry) => entry.state === 'agent')) return 'spent'
    if (!confirmed) {
      const baseLimit: WorktreeStepLimit = existingLimit?.role === 'merger-start'
        && (merger.runId === undefined || existingLimit.runId === merger.runId)
        ? existingLimit
        : { role: 'merger-start', ...merger.runId === undefined ? {} : { runId: merger.runId }, startedAt: merger.startedAt }
      if (WorktreeStepLimits.reached(baseLimit, at)) return 'unstarted'
    }
    return null
  }

  /** The other commits' messages the brief quotes; the rest is counted. */
  private static readonly logEntriesConst = 20
  /** Lines of one message the brief quotes. */
  private static readonly messageLinesConst = 12

  /**
   * The merger task without whom it runs on (the proposal adds that, D15): shell deny, writes only the
   * paths an agent may settle, `conflict_decide` and questions, the brief's folder and the action's
   * saved copies readable, the brief file named in the prompt. A hand-off terminal keeps the merger's
   * run link and, for Claude, its merger rights.
   */
  static draftOf(input: { parentId: string; root: string; set: SvnActionConflictSet; briefFile: string; savedDir: string; cwd?: string }): WorktreeAgentTaskDraft {
    const comparableRoot = PathCompare.comparable(input.root)
    const cwd = input.cwd !== undefined && PathCompare.isInside(input.root, input.cwd) ? input.cwd : input.root
    const paths = [...new Set(input.set.entries
      .filter((entry) => SvnMergerLauncher.forAgent(entry) && entry.kind !== 'property')
      .filter((entry) => {
        const normalized = entry.path.replace(/\\/g, '/')
        if (normalized === '.' || normalized === '' || normalized === '.svn' || normalized.startsWith('.svn/') || normalized.includes('/.svn/'))
          return false
        const target = resolve(input.root, entry.path)
        return PathCompare.comparable(target) !== comparableRoot && PathCompare.isInside(input.root, target)
      })
      .map((entry) => resolve(input.root, entry.path)))]
    return {
      kind: 'svn-merger',
      title: `Merge conflicts ${basename(input.root)}`,
      cwd,
      readableDirs: [dirname(input.briefFile), input.savedDir],
      prompt: SvnMergerLauncher.promptOf(input.briefFile),
      questions: true,
      tools: ['conflict_decide'],
      policy: { shell: 'deny', writes: paths.length === 0 ? 'none' : { paths }, approvals: 'ask' },
      result: { kind: WorktreeAgentTasks.svnMergeSummaryKindConst },
      input: 'trusted',
      link: { parentSessionId: input.parentId,
        terminal: { scriptOf: SessionScriptDefinitions.linkOf(input.parentId, 'after', 'svn-merge', 'merger'), permission: 'merger' } },
    }
  }

  static promptOf(briefFile: string): string {
    return `svn update in this working copy stopped on conflicts that Jamat's rules could not settle. Read ${briefFile} `
      + 'and settle every path it gives you, each with one conflict_decide call and your reason. You cannot run commands; '
      + 'Jamat runs every svn write. When every path is settled, report a short summary.'
  }

  /** Whether an agent may settle the entry: it is open, Jamat can run one of its options, and its shape admits an agent. */
  static forAgent(entry: SvnActionConflictEntry): boolean {
    return entry.state !== 'settled' && entry.options.length > 0 && SvnConflictShapes.agentOf(entry.shape)
  }

  /**
   * Per path: what each side did, what Jamat did and saved where, what is left and the one call that
   * settles it; then the other commits' messages and the rules.
   */
  static briefOf(input: SvnMergerBriefInput): string {
    const settled = input.set.entries.filter((entry) => entry.state === 'settled')
    const agent = input.set.entries.filter(SvnMergerLauncher.forAgent)
    const person = input.set.entries.filter((entry) => entry.state !== 'settled' && !SvnMergerLauncher.forAgent(entry))
    const lines = [
      `# Merge the conflicts of ${input.title}`,
      '',
      `Working copy: \`${input.root}\``,
      '',
      `svn update took this working copy from r${input.set.baseRevision} to r${input.set.revision}, and the commits it brought `
        + `conflict with the changes of this session. ${SvnConflictWords.summaryOf(input.set)}.`,
      '',
      '## What Jamat already did',
      '',
      ...settled.length === 0 ? ['Nothing yet.'] : settled.map(SvnMergerLauncher.settledLineOf),
      '',
      '## What is left for you',
      '',
      ...agent.length === 0 ? ['Nothing.', ''] : agent.flatMap((entry) => SvnMergerLauncher.agentBlockOf(entry,
        input.set.entries.some((other) => other !== entry && other.path === entry.path))),
      ...person.length === 0 ? [] : [
        '## Left for the person',
        '',
        'Do not touch these; the person settles them in the workflow.',
        '',
        ...person.map(SvnMergerLauncher.personLineOf),
        '',
      ],
      ...input.set.more > 0 ? [`${input.set.more} more conflicts are not listed here; the person settles them.`, ''] : [],
      '## What the other commits say',
      '',
      ...input.log.length === 0 ? ['svn log named no commit.'] : SvnMergerLauncher.logLinesOf(input.log),
      '',
      '## Rules',
      '',
      '- You cannot run commands: no svn, no build, no tests. Jamat runs every svn write itself.',
      '- Edit only the files listed under "What is left for you". Create, delete or rename no other file.',
      '- Settle each path with exactly one `conflict_decide` call once its file is as it should be, with a short reason. Each call',
      '  answers how many are left; after the last one Jamat ends your task and goes on with the Finish.',
      '- Every listed option is yours, Keep mine and Take incoming too: Jamat saved both sides first, and the person sees each decision',
      '  with its reason, may choose the other side of a file, and reviews the result before the commit. Keep what both sides meant',
      '  wherever the files allow it.',
      '- When a choice depends on what the person meant, ask them with `operator_ask`.',
      '',
    ]
    return lines.join('\n')
  }

  private static settledLineOf(entry: SvnActionConflictEntry): string {
    const description = SvnConflictWords.descriptionOf(entry)
    const how = entry.settledWith === undefined ? 'settled' : `settled with ${SvnConflictWords.optionWordOf(entry.settledWith)}`
    const by = entry.by === undefined ? 'svn' : SvnConflictWords.actorOf(entry.by, 'the person')
    const saved = entry.saved === undefined ? '' : `; what it replaced or moved aside is saved at \`${entry.saved}\``
    return `- \`${entry.path}\` (${entry.kind}): ${description} ${by} ${how}${saved}.`
  }

  /** `named`: the path holds another conflict too, so the call names this one's kind. */
  private static agentBlockOf(entry: SvnActionConflictEntry, named: boolean): string[] {
    const options = entry.options
    const info = SvnConflictWords.infoOf(entry)
    const word = (option: SvnConflictOption): string => info.options.find((candidate) => candidate.id === option)?.note ?? ''
    const left = SvnMergerLauncher.leftOf(entry)
    return [
      `### \`${entry.path}\` (${entry.kind})`,
      '',
      SvnConflictWords.descriptionOf(entry),
      '',
      left,
      '',
      ...options.length === 1 ? ['Settle it with:', ''] : ['Settle it with one of:', ''],
      ...options.flatMap((option) => [
        `- ${SvnConflictWords.optionWordOf(option)}: ${word(option)}`,
        '',
        '  ```',
        `  ${SvnMergerLauncher.decideOf(entry.path, option, named ? entry.kind : undefined)}`,
        '  ```',
        '',
      ]),
    ]
  }

  /** What is left on the path, in the merger's terms. */
  private static leftOf(entry: SvnActionConflictEntry): string {
    const kind = entry.kind
    const name = basename(entry.path)
    const revision = entry.facts.incomingRevision === undefined ? 'the other commit' : `r${entry.facts.incomingRevision}`
    switch (kind) {
      case 'text':
        return 'Left: the file holds svn\'s conflict blocks (`<<<<<<< .mine`, `||||||| .r<base>`, `=======`, `>>>>>>> .r<new>`). '
          + 'Edit it to the text that keeps the intent of both sides, with no marker line left, then settle it as merged.'
      case 'diverged':
        return `Left: ${name} exists on both sides: ${revision}'s in the working copy, yours at \`${entry.saved ?? 'the saved folder'}\`. `
          + 'Merge yours into the working-copy file, then settle it as merged.'
      case 'property':
        return `Left: the properties ${(entry.facts.properties ?? []).join(', ') || 'of this path'} conflict. You cannot set a property `
          + 'without svn, so choose the option whose result is right; merged keeps the working-copy value as it stands.'
      case 'tree':
        return 'Left: svn could not apply the other commit\'s change to this path. Choose the option whose result is right; '
          + 'make any file edits it needs first.'
      default: throw new Error(`Unknown conflict kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  private static personLineOf(entry: SvnActionConflictEntry): string {
    const outside = entry.shape === 'name-unsafe' ? ' It is fixed outside Jamat, in an SVN client; no call settles it here.' : ''
    return `- \`${entry.path}\` (${entry.kind}): ${SvnConflictWords.descriptionOf(entry)}${outside}`
  }

  private static logLinesOf(log: readonly SvnLogEntry[]): string[] {
    const shown = log.slice(-SvnMergerLauncher.logEntriesConst)
    const rest = log.length - shown.length
    return [
      ...rest > 0 ? [`${rest} older commits are not quoted.`, ''] : [],
      ...shown.flatMap((entry) => {
        const message = entry.message.replace(/\r\n?/g, '\n').trim().split('\n')
        const quoted = message.slice(0, SvnMergerLauncher.messageLinesConst)
        return [
          `- r${entry.revision}${entry.author === null ? '' : ` by ${entry.author}`}:`,
          ...quoted.map((line) => `  > ${line}`),
          ...message.length > quoted.length ? [`  > (${message.length - quoted.length} more lines)`] : [],
        ]
      }),
    ]
  }

  /** The exact `conflict_decide` input that settles the path; the reason is the merger's own. */
  static decideOf(path: string, option: SvnConflictOption, kind?: SvnConflictKind): string {
    return `conflict_decide ${JSON.stringify({ path, ...kind === undefined ? {} : { kind }, option, reason: '<why>' })}`
  }
}
