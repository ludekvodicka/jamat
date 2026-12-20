import { basename } from 'node:path'

import type { SessionRecord, SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import type { SessionWorkflowInfo, SvnActionNeed } from '../../sessionManager/sessionManagerApi.types'
import { LaunchPlanner } from '../../sessionManager/worktreeSessionRuntime'
import { PathCompare } from '../../shared/pathCompare'
import { SvnWorktreeManager } from '../../svn/svnWorktreeManager'
import { SvnActionStages } from '../finish/svnActionStages'
import type { WorktreeStepLimit } from '../finish/worktreeStepLimits'
import type { WorktreeLifecycle } from '../worktreeState'
import { WorktreeVocabulary } from '../view/worktreeVocabulary'
import { SvnMergerLauncher } from './svnMergerLauncher'

/** What a helper brief is written from: the session, its waiting action, the workflow so far and where things are. */
export interface SvnWaitHelperBriefInput {
  title: string
  sessionId: string
  action: SessionRecordSvnAction
  need: NonNullable<SessionRecordSvnAction['needs']>
  workflow: SessionWorkflowInfo | null
  /** The saved log of each run step, by run id. */
  logOf: (runId: string) => string
  /** The command line of this client's Jamat CLI, `RunTools.agentCli`. */
  cli: string
}

/**
 * The visible helper terminal the person starts on a waiting SVN action (Solve with agent). It runs
 * as a `worker` child terminal beside the waiting action in the same worktree, with the person's
 * ordinary agent settings and the SVN write shim. After fixing what it can, the agent reports its
 * four answers with `jamat-v3 sessions helper-done`, and Jamat repeats the waiting step itself.
 */
export class SvnWaitHelper {
  static readonly answerFieldOrderConst = ['cause', 'changed', 'nextPress', 'avoidance'] as const

  /** Active time limit of a live Fix-with-helper terminal, or null once the helper ended or reported done (D20). */
  static limitOf(state: WorktreeLifecycle, helperRecord: SessionRecord | null): WorktreeStepLimit | null {
    const helperId = state.waitHelper?.sessionId
    if (helperId === undefined || state.waitHelper?.processed === true) return null
    if (helperRecord === null || (helperRecord.life !== 'live' && helperRecord.life !== 'starting')) return null
    if (state.execution?.limit?.role === 'helper' && state.execution.limit.runId === helperId)
      return state.execution.limit
    return { role: 'helper', runId: helperId, startedAt: helperRecord.createdAt }
  }

  /**
   * Whether Solve with agent is offered: a Finish or Discard that waits for the person, or an UPDATE
   * whose background conflict resolver failed. On a Finish conflict wait where the merger may still
   * settle entries and has not yet failed, Resolve with agent is offered instead; once the merger
   * failed or ended leaving conflicts, Solve with agent is offered too.
   */
  static offered(action: SessionRecordSvnAction): boolean {
    if (action.needs === undefined) return false
    const kind = action.kind
    switch (kind) {
      case 'finish': {
        if (action.needs.kind !== 'conflict' || !SvnActionStages.resumesAtFixing(action)) return true
        const mergerFailed = action.mergerFailed === true || action.merger?.endedAt !== undefined
        return mergerFailed || !(action.conflictSet?.entries ?? []).some(SvnMergerLauncher.forAgent)
      }
      case 'discard': return true
      case 'update-main':
        return action.needs.kind === 'resolver-failed' || (action.needs.kind === 'conflict' && action.resolverSpent === true)
      default: throw new Error(`Unknown SVN action kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }

  static titleOf(root: string): string {
    return `Solve ${basename(root)}`
  }

  /** Sorted paths whose status or hash was added, removed, or modified between before and after helper snapshots (WS-CHK-06, V12). */
  static diffChanged(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): string[] {
    const paths = new Set([...Object.keys(before), ...Object.keys(after)])
    const changed: string[] = []
    for (const path of paths)
      if ((before[path] ?? null) !== (after[path] ?? null)) changed.push(path)
    return changed.sort()
  }

  /**
   * The worker's directory when it lies in the worktree, so the helper can fork its conversation
   * (it forks only in the directory the worker ran in); else the worktree. A nested worktree below
   * the root is another session's.
   */
  static cwdOf(parent: SessionRecord, root: string): string {
    const cwd = parent.transcriptCwd ?? LaunchPlanner.cwdOf(parent)
    const below = PathCompare.normalized(cwd).slice(PathCompare.normalized(root).length).split('/')
    return PathCompare.isInside(root, cwd) && !below.includes(SvnWorktreeManager.worktreesDirConst) ? cwd : root
  }

  static reportCommandOf(cli: string, sessionId: string, actionId: string, waitAt: number): string {
    return `${cli} sessions helper-done --session-id ${sessionId} --action-id ${actionId} --wait-at ${waitAt} `
      + '--cause "<cause>" --changed "<changed>" --next-press "<nextPress>" --avoidance "<avoidance>"'
  }

  static promptOf(briefFile: string): string {
    return `Jamat's SVN Finish of this worktree stopped and waits for the person. Read ${briefFile}, find why it waits, `
      + 'fix what you can in this worktree within its rules, then run the exact `sessions helper-done` command in its last section '
      + 'with your four answers so Jamat repeats the waiting step. '
      + 'SVN writes are blocked by the worktree shim; use Jamat settlement commands and preserve the person-owned Finish.'
  }

  static followUpPromptOf(briefFile: string, need: SvnActionNeed, kind: SessionRecordSvnAction['kind']): string {
    return `The waiting SVN ${SvnWaitHelper.kindWordOf(kind)} changed and now waits on ${need}. Read the updated brief at ${briefFile}, `
      + 'fix what you can in this worktree within its rules, then run the exact `sessions helper-done` command in its last section '
      + 'with your four answers so Jamat repeats the waiting step.'
  }

  static briefOf(input: SvnWaitHelperBriefInput): string {
    const { action, need } = input
    // Inside a Jamat terminal session, JAMAT_V3_SESSION_CONTROLLER and JAMAT_V3_SESSION_CHANNEL
    // select this instance automatically; omitting --config-identity also works when JAMAT_V3_CONFIG_DIR is set.
    const target = `--session-id ${input.sessionId}`
    const reportCommand = SvnWaitHelper.reportCommandOf(input.cli, input.sessionId, action.actionId, need.at)
    const runs = (input.workflow?.rounds ?? []).flatMap((round) => round.steps)
      .flatMap((step) => 'runId' in step.target && step.target.kind === 'run' ? [`- ${step.title}: \`${input.logOf(step.target.runId)}\``] : [])
    return [
      `# Why the ${SvnWaitHelper.kindWordOf(action.kind)} of ${input.title} waits`,
      '',
      `Worktree: \`${action.root}\``,
      `Session: \`${input.sessionId}\``,
      '',
      `It waits on **${need.kind}**: ${need.reason}`,
      '',
      '## What to do',
      '',
      ...SvnWaitHelper.environmentTaskOf(input.workflow) ?? SvnWaitHelper.taskOf(need.kind, input.cli, target),
      '',
      '## The workflow so far',
      '',
      ...SvnWaitHelper.stepLinesOf(input.workflow),
      '',
      ...runs.length === 0 ? [] : ['## Logs of its runs', '', ...runs, ''],
      '## Rules',
      '',
      '- Never run `svn commit`, `svn update`, `svn revert`, `svn switch`, `svn resolve` or `svn delete`, and never remove the worktree. '
        + 'Jamat runs every svn write of the Finish itself, and the person commits in its review.',
      '- Read-only svn is fine: `svn status`, `svn info`, `svn log`, `svn diff`, `svn cat`.',
      '- Never press the Finish yourself (`jamat-v3 sessions finish-worktree`); the person does.',
      `- \`${input.cli} sessions worktree ${target}\` shows the action as it stands now.`,
      '',
      '## Report done',
      '',
      'When your repair is ready, run this exact command once (replacing the four quoted placeholders with your answers):',
      '',
      '```',
      reportCommand,
      '```',
      '',
      'Jamat records your answers in Session actions and repeats the waiting step itself. '
        + 'If the repeated step passes, Finish continues to the review; if it fails again, Finish keeps waiting and you may repair more and run the same command again.',
      '',
      'The four fields:',
      '',
      ...SvnWaitHelper.answerLinesOf(),
      '',
    ].join('\n')
  }

  /** One line per field of the report-done answers, in order. */
  static answerLinesOf(): string[] {
    const fields: Record<(typeof SvnWaitHelper.answerFieldOrderConst)[number], string> = {
      cause: 'What made it wait.',
      changed: 'What you changed, each file and why, or "nothing".',
      nextPress: 'Which button the person presses next in the Workflow pane, or what they must do outside Jamat first.',
      avoidance: '**How Jamat could avoid this wait**: a concrete change to the SVN Finish (a rule, a check, a step or a clearer message), '
        + 'or "nothing" when the wait was right. If it looks like a bug of Jamat itself, say so and name the message that shows it.',
    }
    return SvnWaitHelper.answerFieldOrderConst.map((name, index) => `${index + 1}. \`${name}\`: ${fields[name]}`)
  }

  /**
   * A Finish that waits for the person to confirm its environment: every `review` wait projects as an
   * interrupted review, which sent agy after a review that never ran (AiAssistant #11, 2026-12-14).
   * Null for every other wait.
   */
  private static environmentTaskOf(workflow: SessionWorkflowInfo | null): string[] | null {
    const inputs = workflow?.validation?.environmentInputs
    const confirm = workflow?.actions.find((action) => action.id === 'confirm-environment')
    if (inputs === undefined || confirm === undefined) return null
    return [
      `Jamat read changed dependency inputs and waits until the person confirms that the worktree environment matches them: ${inputs.length === 0 ? 'the setup commands changed' : inputs.join(', ')}.`,
      '- Read what each input changed (`svn diff <input>`). When the change needs an install or a dependency build, run it in this worktree; '
        + 'when it changes nothing the environment uses (a script line, a version, a comment), nothing needs to run.',
      '- Say whether the environment now matches the inputs, and why.',
      `- The person then presses ${confirm.label}, or Read inputs again after a further change of the inputs.`,
    ]
  }

  /** What the agent does for each wait: the person's next press is part of it. `target` selects the session and this instance. */
  private static taskOf(need: SvnActionNeed, cli: string, target: string): string[] {
    switch (need) {
      case 'incoming':
        return [
          'svn update brought in other commits that changed the same project. Nothing conflicted, but nothing checked that both changes still fit.',
          '- Read those commits (`svn log -v` and `svn diff -c <revision>` of each) and compare them with what this session changed (`svn status`, `svn diff`).',
          '- Run the project\'s build, typecheck and tests where it has them, and fix what the combination broke, in the worktree.',
          `- The person then presses ${WorktreeVocabulary.retryConst}.`,
        ]
      case 'check-failed':
        return [
          'A check the project declares failed. Its log is listed below.',
          '- Read the log, fix the cause in the worktree and run the check again yourself.',
          `- The person then presses ${WorktreeVocabulary.runChecksAgainConst}.`,
        ]
      case 'conflict':
        return [
          'svn update left conflicts that Jamat\'s rules and its merger may not settle; the person settles them in the conflict list.',
          `- \`${cli} sessions conflicts ${target}\` lists them with their options.`,
          '- Look at each path, edit the files where a merged result is needed, and tell the person which option to choose for each path.',
          `- The person then presses ${WorktreeVocabulary.checkConflictsConst}.`,
        ]
      case 'resolver-failed':
        return [
          'The conflict resolver did not finish its work: conflict markers are left, or it could not start or ran too long.',
          '- Find the files that still hold `<<<<<<<`, `=======` or `>>>>>>>` lines, merge them by the intent of both sides and remove every marker line.',
          '- The person then presses the action\'s button again.',
        ]
      case 'out-of-date':
        return [
          'Newer commits arrived while the review was open, twice. Usually nothing is wrong with the change itself.',
          `- Check that nothing in the worktree is broken, and tell the person to press ${WorktreeVocabulary.syncAndCheckAgainConst}.`,
        ]
      case 'review-cancelled':
      case 'review-interrupted':
      case 'partial':
        return [
          'The review ended without committing everything.',
          '- List what is still changed (`svn status`) and say whether each change belongs to this session\'s work or should be reverted by the person.',
          `- The person then presses ${need === 'partial' ? WorktreeVocabulary.publishTheRestConst : WorktreeVocabulary.retryConst} to review the rest.`,
        ]
      case 'pinned-external':
        return [
          'A changed external is pinned to a revision, so the review cannot commit it.',
          '- Name the external and the pin, and give the person the exact steps: commit the external in its own working copy, then move the pin.',
          `- The person then presses ${WorktreeVocabulary.retryConst}.`,
        ]
      case 'locked':
        return [
          'The working copy is locked by an svn process that ended or still runs.',
          '- Find what holds it. When no svn process works in it, `svn cleanup` in the worktree is allowed.',
          '- The person then presses the action\'s button again.',
        ]
      case 'svn-failed':
        return [
          'An svn command of the Finish failed, or Jamat could not read what svn answered.',
          '- Run the read-only svn command the message names yourself and compare what it prints with what the message expects.',
          '- If svn itself fails, fix the working copy where the rules allow it. If svn works and Jamat misread it, that is a bug of Jamat: say so.',
          '- The person then presses the action\'s button again.',
        ]
      case 'removal-blocked':
        return ['Removal kept the worktree because its content could not be preserved or changed after the check.',
          '- Inspect the named paths and copies, then ask the person to retry or keep the worktree.']
      case 'not-stopped':
        return [
          'The worktree\'s session did not stop in time.',
          '- Find which process still works in the worktree and tell the person how to stop it.',
          '- The person then presses the action\'s button again.',
        ]
      case 'worker-busy':
        return [
          'The Finish waits because the worker session is still working.',
          `- Tell the person whether the worker is close to done. The person presses ${WorktreeVocabulary.syncNowConst}, or ${WorktreeVocabulary.backToWorkConst} to end this Finish.`,
        ]
      default: throw new Error(`Unknown SVN action need: ${JSON.stringify(need satisfies never)}`)
    }
  }

  private static stepLinesOf(workflow: SessionWorkflowInfo | null): string[] {
    const rounds = workflow?.rounds ?? []
    if (rounds.length === 0) return ['No step was recorded.']
    return rounds.flatMap((round) => [
      ...rounds.length > 1 ? [`${round.title}:`] : [],
      ...round.steps.map((step) => `- [${step.state}] ${step.title}${step.detail === '' ? '' : `: ${step.detail}`}`),
    ])
  }

  private static kindWordOf(kind: SessionRecordSvnAction['kind']): string {
    switch (kind) {
      case 'finish': return 'Finish'
      case 'discard': return 'Discard'
      case 'update-main': return 'UPDATE'
      default: throw new Error(`Unknown SVN action kind: ${JSON.stringify(kind satisfies never)}`)
    }
  }
}
