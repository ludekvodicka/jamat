import type { PlatformSettingsValue } from '../projectSetup/projectSetup.types'
import { SetupFamilies } from '../projectSetup/setupFamilies'
import type { FinishEnding } from '../worktrees/worktreeExecution'

/**
 * How this machine installs a worktree's dependencies and how Finish ends by default: the middle of
 * the three tiers, under whatever a project declares in its own `.worktree.json` and over every
 * family's built-in default.
 *
 * It lived in `<configDir>/platforms.json` until 2026-08-28, a file with a reader and no writer that
 * nothing ever created. The registered decision beside it said the fold into `config.json` waits for
 * that first writer, and this is it: `ConfigStore` already owns the latch, the snapshot ring and the
 * atomic write, so a second file with a second writer would buy only the race the section registry
 * exists to settle. Nothing was on disk, so nothing was migrated.
 *
 * The shape is the library's - `ProjectSetupManager` reads the platform half - and `coerce` /
 * `isValid` / `problem` are the client's, the same split `versioningSettings` makes.
 */
export type WorktreeSettingsValue = PlatformSettingsValue & {
  finishEnding: FinishEnding
  continuePrompt: string
  /**
   * Glob patterns, relative to the working copy root, of content that the backup before a main copy
   * UPDATE and the setup output hashes leave out. A match leaves out its whole subtree.
   */
  backupExcludes: string[]
}

export type WorktreeSettingsSaveResult =
  | { ok: true }
  | { ok: false; code: 'config-latched' | 'invalid-section'; detail: string }

export class WorktreeSettings {
  private static readonly sectionNameConst = 'worktrees'
  static readonly finishEndingsConst: readonly FinishEnding[] = ['remove', 'keep', 'continue']
  static readonly continuePromptPlaceholdersConst: readonly string[] = ['revisions', 'path']
  static readonly defaultContinuePromptConst =
    'Your work is committed in {revisions}. You now run in the main copy at {path}. '
    + 'Show the result, open a report or test guide in the split view (tabs open-file --self) and guide the person through testing. '
    + 'Check for running servers before starting one, and edit only paths related to this work. '
    + 'If this session has a pending ticket close, run jamat-cli tickets close --self only after the person confirms the test.'

  /**
   * Disposable logs and outputs (`.tmp`) can be gigabytes, and `svn update` never deletes unversioned
   * files. `.aidocs/temp` is their legacy place, kept while working copies still hold it.
   */
  static readonly defaultBackupExcludesConst: readonly string[] = ['**/.tmp', '**/.aidocs/temp']

  static defaultValue(): WorktreeSettingsValue {
    return {
      ...SetupFamilies.defaultPlatformSettings(),
      finishEnding: 'remove',
      continuePrompt: WorktreeSettings.defaultContinuePromptConst,
      backupExcludes: [...WorktreeSettings.defaultBackupExcludesConst],
    }
  }

  /**
   * Reading is total: an absent section, a damaged one and an unusable flag all answer with the
   * default, because refusing to read would leave a session with no way to install anything. Keys
   * this build does not know are kept, so a newer version's option survives an older one saving.
   */
  static coerce(value: unknown, report: (message: string) => void): WorktreeSettingsValue {
    if (value === undefined) return WorktreeSettings.defaultValue()
    if (!WorktreeSettings.isObject(value)) {
      report(`The ${WorktreeSettings.sectionNameConst} section of config.json is not an object; `
        + 'installing with the plain command of every family')
      return WorktreeSettings.defaultValue()
    }
    return {
      ...value,
      node: WorktreeSettings.coerceNode(value.node, report),
      finishEnding: WorktreeSettings.coerceFinishEnding(value.finishEnding, report),
      continuePrompt: WorktreeSettings.coerceContinuePrompt(value.continuePrompt, report),
      backupExcludes: WorktreeSettings.coerceBackupExcludes(value.backupExcludes, report),
    }
  }

  /** Writing is strict, which is what keeps the file readable by the next version that reads it. */
  static isValid(value: unknown): value is WorktreeSettingsValue {
    return WorktreeSettings.problem(value) === null
  }

  static problem(value: unknown): string | null {
    if (!WorktreeSettings.isObject(value)) return 'worktrees must be an object'
    if (!WorktreeSettings.isObject(value.node)) return 'worktrees.node must be an object'
    if (!WorktreeSettings.isObject(value.node.pnpm)) return 'worktrees.node.pnpm must be an object'
    if (typeof value.node.pnpm.globalVirtualStore !== 'boolean')
      return 'worktrees.node.pnpm.globalVirtualStore must be a boolean'
    if (!WorktreeSettings.isFinishEnding(value.finishEnding))
      return 'worktrees.finishEnding must be remove, keep or continue'
    if (typeof value.continuePrompt !== 'string' || value.continuePrompt.trim() === '')
      return 'worktrees.continuePrompt must be a non-empty string'
    const unknown = WorktreeSettings.unknownPlaceholders(value.continuePrompt)
    if (unknown.length > 0)
      return `Unknown placeholder ${unknown.map((name) => `{${name}}`).join(', ')} in worktrees.continuePrompt`
    if (!WorktreeSettings.isPatternList(value.backupExcludes))
      return 'worktrees.backupExcludes must be a list of non-empty patterns without surrounding spaces'
    return null
  }

  private static isPatternList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((pattern) => typeof pattern === 'string' && pattern !== '' && pattern.trim() === pattern)
  }

  static isFinishEnding(value: unknown): value is FinishEnding {
    return value === 'remove' || value === 'keep' || value === 'continue'
  }

  static unknownPlaceholders(text: string): string[] {
    const unknown: string[] = []
    for (const match of text.matchAll(/\{([^{}\s]+)\}/g)) {
      const name = match[1]
      if (!WorktreeSettings.continuePromptPlaceholdersConst.includes(name) && !unknown.includes(name))
        unknown.push(name)
    }
    return unknown
  }

  private static coerceFinishEnding(value: unknown, report: (message: string) => void): FinishEnding {
    if (WorktreeSettings.isFinishEnding(value)) return value
    if (value !== undefined)
      report(`${WorktreeSettings.sectionNameConst}.finishEnding is not remove, keep or continue `
        + `(${JSON.stringify(value)}); defaulting to remove`)
    return 'remove'
  }

  private static coerceContinuePrompt(value: unknown, report: (message: string) => void): string {
    if (typeof value === 'string') return value.trim() === '' ? WorktreeSettings.defaultContinuePromptConst : value
    if (value !== undefined)
      report(`${WorktreeSettings.sectionNameConst}.continuePrompt is not a string `
        + `(${JSON.stringify(value)}); using the default continue prompt`)
    return WorktreeSettings.defaultContinuePromptConst
  }

  private static coerceBackupExcludes(value: unknown, report: (message: string) => void): string[] {
    if (WorktreeSettings.isPatternList(value)) return value
    if (value !== undefined)
      report(`${WorktreeSettings.sectionNameConst}.backupExcludes is not a list of patterns `
        + `(${JSON.stringify(value)}); using the default ${JSON.stringify(WorktreeSettings.defaultBackupExcludesConst)}`)
    return [...WorktreeSettings.defaultBackupExcludesConst]
  }

  private static coerceNode(
    value: unknown,
    report: (message: string) => void,
  ): WorktreeSettingsValue['node'] {
    if (value === undefined) return WorktreeSettings.defaultValue().node
    if (!WorktreeSettings.isObject(value)) {
      report(`The ${WorktreeSettings.sectionNameConst}.node section of config.json is not an `
        + 'object; installing with a plain pnpm install')
      return WorktreeSettings.defaultValue().node
    }
    return { ...value, pnpm: WorktreeSettings.coercePnpm(value.pnpm, report) }
  }

  private static coercePnpm(
    value: unknown,
    report: (message: string) => void,
  ): WorktreeSettingsValue['node']['pnpm'] {
    if (value === undefined) return WorktreeSettings.defaultValue().node.pnpm
    if (!WorktreeSettings.isObject(value)) {
      report(`The ${WorktreeSettings.sectionNameConst}.node.pnpm section of config.json is not an `
        + 'object; installing with a plain pnpm install')
      return WorktreeSettings.defaultValue().node.pnpm
    }
    const flag = value.globalVirtualStore
    if (typeof flag === 'boolean') return { ...value, globalVirtualStore: flag }
    if (flag !== undefined)
      report(`${WorktreeSettings.sectionNameConst}.node.pnpm.globalVirtualStore is not a boolean `
        + `(${JSON.stringify(flag)}); installing with a plain pnpm install`)
    return { ...value, globalVirtualStore: false }
  }

  private static isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value)
  }
}

/**
 * A project's OWN tier, the `setup` array of its `.worktree.json`. `setup: null` is a project that
 * declares nothing and is not the same answer as `setup: []`, which is a project saying out loud
 * that it needs nothing installed.
 *
 * A damaged file answers with its problem and never with a value: `WorktreeConfig.save` refuses to
 * write over a document it could not parse, so an editor that offered one would offer a write the
 * writer is going to refuse.
 */
export type ProjectSetupRead =
  | { ok: true; setup: string[] | null }
  | { ok: false; problem: string }

export type ProjectSetupWrite = { ok: true } | { ok: false; problem: string }
