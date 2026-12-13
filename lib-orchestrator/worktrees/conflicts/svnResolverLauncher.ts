import { SvnResolverTiming } from './svnResolverTiming'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import type { SessionRecordSvnAction } from '../../sessionManager/worktreeSessionRecords'
import { SessionScriptDefinitions, type ScriptLogStore } from '../../sessionManager/worktreeSessionScripts'
import type { SvnActionKind } from '../../sessionManager/sessionManagerApi.types'
import type { RuntimeChannel } from '../../shared/configIdentity.types'
import { WorktreeAgentTasks, type WorktreeAgentTaskDraft } from '../worktreeAgentTasks'

/** What the resolver and the merger of an SVN action need beside the records: a place for their briefs, a read of their work, the CLI line a helper names. */
export interface SvnResolverPort {
  briefs: Pick<ScriptLogStore, 'briefPathOf' | 'writeBrief' | 'mergeBriefPathOf' | 'writeMergeBrief' | 'helpBriefPathOf' | 'writeHelpBrief' | 'pathOf'>
  /** The conflicted files that still hold a conflict marker line, hold binary content or cannot be read. */
  withMarkers(root: string, paths: readonly string[]): Promise<string[]>
  /** The line an agent runs this client's Jamat CLI with (`RunTools.agentCli`), named in the helper's brief. */
  cli(): { ok: true; command: string } | { ok: false; detail: string }
  /** This client's instance, which a helper's brief selects: the helper is not the session it names. */
  instance: { configIdentity: string; channel: RuntimeChannel }
}

/**
 * The resolver of the text conflicts an UPDATE of a main copy left, and what it is told: an agent
 * task (D8) that may write only the conflicted files and run no command. Jamat checks the markers,
 * marks the files resolved itself and shows the merge as a diff; the task's result is a claim.
 */
export class SvnResolverLauncher {
  static readonly limitMillisecondsConst = SvnResolverTiming.limitMillisecondsConst
  /** svn writes `<<<<<<< .mine`, `||||||| .r<N>`, `=======` and `>>>>>>> .r<N>`, each on a line of its own. */
  private static readonly markerConst = /^(?:<{7}|\|{7}|={7}|>{7})(?:[ \t\r]|$)/m

  /**
   * The resolver task without whom it runs on (the proposal adds that, D15): shell deny, writes only
   * the conflicted files, approvals asked, questions on, the brief's folder readable and the brief as
   * the prompt. A hand-off terminal keeps the resolver's run link and, for Claude, its accept-edits rights.
   */
  static draftOf(input: { parentId: string; root: string; paths: readonly string[]; brief: string; briefFile: string }): WorktreeAgentTaskDraft {
    return {
      kind: 'svn-resolver',
      title: `Resolve conflicts ${basename(input.root)}`,
      cwd: input.root,
      readableDirs: [dirname(input.briefFile)],
      prompt: `${input.brief}\nWhen every listed file is free of conflicts, report the paths you resolved and a short note for the person.\n`,
      questions: true,
      tools: [],
      policy: { shell: 'deny', writes: { paths: input.paths.map((path) => resolve(input.root, path)) }, approvals: 'ask' },
      result: { kind: WorktreeAgentTasks.svnResolutionKindConst },
      input: 'trusted',
      link: { parentSessionId: input.parentId,
        terminal: { scriptOf: SessionScriptDefinitions.linkOf(input.parentId, 'after', 'svn-resolve', 'resolver'), permission: 'accept-edits' } },
    }
  }

  /** The conflict list, the session and the rules, written beside the action's run logs. */
  static briefOf(input: { kind: SvnActionKind; title: string; root: string; paths: readonly string[] }): string {
    const mainCopy = SvnResolverLauncher.inMainCopy(input.kind)
    return [
      'SVN conflicts to resolve',
      '',
      `Session: ${input.title}`,
      `${mainCopy ? 'Main copy' : 'Working copy'}: ${input.root}`,
      '',
      ...mainCopy
        ? ['svn update brought other commits into this main copy, and they conflict with local changes',
          'Only these conflicts were created by this UPDATE. Leave every older conflict and every unlisted file for the person.',
          'Paths relative to the main copy:']
        : ['svn update brought other commits into this working copy, and they conflict with the changes of',
          'this session in these files (paths relative to the working copy):'],
      '',
      ...input.paths.map((path) => `- ${path}`),
      '',
      'Rules:',
      '- Settle every conflict block in each listed file: <<<<<<< .mine, ||||||| .r<base>, =======,',
      '  >>>>>>> .r<new>. Keep the intent of both sides where both are wanted; otherwise keep the',
      `  incoming change and make the ${mainCopy ? 'local change' : 'change of this session'} again on top of it.`,
      '- Remove every conflict marker line.',
      '- Edit only the files listed above. Create, delete or rename no file.',
      ...mainCopy
        ? ['- Run no command: no svn, no build, no tests. Jamat checks your work, marks the files resolved',
          '  and shows the merge as a diff of the resolved files.']
        : ['- Run no command: no svn, no build, no tests. Jamat checks your work, marks the files resolved,',
          '  runs the checks of the project and opens the commit review itself.'],
      '- Stop when every listed file is free of conflicts.',
      '',
    ].join('\n')
  }

  private static inMainCopy(kind: SvnActionKind): boolean {
    if (kind === 'update-main') return true
    else if (kind === 'finish' || kind === 'discard') return false
    else throw new Error(`Unknown SVN action kind: ${JSON.stringify(kind satisfies never)}`)
  }

  /** The resolver of a waiting action ran past its limit: it is stopped, and the person decides. */
  static overdue(action: SessionRecordSvnAction, now: number): boolean {
    return SvnResolverTiming.overdue(action, now)
  }

  /** A file that cannot be read or holds a NUL byte counts as unresolved: no marker can prove it clean. */
  static async markersIn(root: string, paths: readonly string[]): Promise<string[]> {
    const left: string[] = []
    for (const path of paths) {
      let content: Buffer
      try {
        content = await readFile(join(root, ...path.split('/')))
      } catch {
        left.push(path)
        continue
      }
      if (content.includes(0) || SvnResolverLauncher.markerConst.test(content.toString('utf8'))) left.push(path)
    }
    return left
  }
}
