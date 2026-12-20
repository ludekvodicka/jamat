import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { SessionRecord } from '../../../lib-orchestrator/sessionManager/records/sessionRecord.types.js'
import { ClientStatePaths } from '../../../lib-orchestrator/shared/clientStatePaths.js'
import type { RuntimeChannel } from '../../../lib-orchestrator/shared/configIdentity.types.js'
import { OrchestratorPaths } from '../../../lib-orchestrator/shared/orchestratorPaths.js'
import type { WtScenarioHarness } from '../../smoke/svnWorktreeHarness.js'
import type { WtSetupHarness } from './setupHarness.js'

export interface StateSeedSource {
  readonly recordsFile: string
  readonly logsDir?: string
  readonly resultsDir?: string
  readonly reviewDraftsFile?: string
  readonly commitMessagesFile?: string
  readonly setupTrustFile?: string
}

export interface ValidatedStateSeed {
  readonly sessionIds: readonly string[]
  readonly rawText: string
}

/**
 * Seam `state-seed`: transfers the kept test directory of an H test into an isolated client profile.
 * Refuses any seed whose worker record is live, so only waiting states at rest are seeded (D5, U16).
 */
export class StateSeed {
  static fromHarness(
    harness: WtScenarioHarness,
    extra: Partial<Pick<StateSeedSource, 'reviewDraftsFile' | 'commitMessagesFile' | 'setupTrustFile'>> = {},
  ): StateSeedSource {
    const defaultTrust = join(harness.root, 'setup-trust.json')
    return {
      recordsFile: harness.recordsFile,
      logsDir: harness.logsDir,
      resultsDir: `${harness.logsDir}-results`,
      ...(existsSync(defaultTrust) ? { setupTrustFile: defaultTrust } : {}),
      ...extra,
    }
  }

  static fromSetupHarness(
    setup: WtSetupHarness,
    extra: Partial<Pick<StateSeedSource, 'reviewDraftsFile' | 'commitMessagesFile' | 'setupTrustFile'>> = {},
  ): StateSeedSource {
    const defaultTrust = join(setup.root, 'setup-trust.json')
    return {
      recordsFile: setup.recordsFile,
      logsDir: setup.logsDir,
      ...(existsSync(defaultTrust) ? { setupTrustFile: defaultTrust } : {}),
      ...extra,
    }
  }

  static async validate(source: StateSeedSource): Promise<ValidatedStateSeed> {
    if (!existsSync(source.recordsFile))
      throw new Error(`StateSeed records file does not exist: ${source.recordsFile}`)
    const rawText = await readFile(source.recordsFile, 'utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      throw new Error(`StateSeed records file is not valid JSON: ${source.recordsFile}`)
    }
    const records = StateSeed.extractRecords(parsed, source.recordsFile)
    if (records.length === 0)
      throw new Error(`StateSeed records file holds no sessions: ${source.recordsFile}`)
    for (const record of records) {
      if (record.worktree !== undefined && record.life === 'live')
        throw new Error(`StateSeed refuses a seed whose worker record is live: ${record.sessionId}`)
    }
    return { sessionIds: records.map((record) => record.sessionId), rawText }
  }

  static async install(
    source: StateSeedSource,
    stateRoot: string,
    configIdentity: string,
    channel: RuntimeChannel = 'development',
  ): Promise<ValidatedStateSeed> {
    const validated = await StateSeed.validate(source)
    const previous = process.env.JAMAT_V3_LOCAL_STATE_DIR
    process.env.JAMAT_V3_LOCAL_STATE_DIR = stateRoot
    try {
      const targetRecords = OrchestratorPaths.sessionRecordsFile(configIdentity, channel)
      await mkdir(dirname(targetRecords), { recursive: true })
      await writeFile(targetRecords, validated.rawText, 'utf8')
      if (source.logsDir !== undefined && existsSync(source.logsDir)) {
        const targetLogs = OrchestratorPaths.scriptLogsDirectory(configIdentity, channel)
        await mkdir(targetLogs, { recursive: true })
        await cp(source.logsDir, targetLogs, { recursive: true, force: true })
      }
      if (source.resultsDir !== undefined && existsSync(source.resultsDir)) {
        const targetResults = OrchestratorPaths.worktreeResultsDirectory(configIdentity, channel)
        await mkdir(targetResults, { recursive: true })
        await cp(source.resultsDir, targetResults, { recursive: true, force: true })
      }
      if (source.reviewDraftsFile !== undefined && existsSync(source.reviewDraftsFile)) {
        const targetDrafts = join(ClientStatePaths.directory(configIdentity, channel), 'commit-reviews.json')
        await mkdir(dirname(targetDrafts), { recursive: true })
        await cp(source.reviewDraftsFile, targetDrafts, { force: true })
      }
      if (source.commitMessagesFile !== undefined && existsSync(source.commitMessagesFile)) {
        const targetMessages = ClientStatePaths.commitMessagesFile(configIdentity, channel)
        await mkdir(dirname(targetMessages), { recursive: true })
        await cp(source.commitMessagesFile, targetMessages, { force: true })
      }
      if (source.setupTrustFile !== undefined && existsSync(source.setupTrustFile)) {
        const targetTrust = OrchestratorPaths.setupTrustFile(configIdentity, channel)
        await mkdir(dirname(targetTrust), { recursive: true })
        await cp(source.setupTrustFile, targetTrust, { force: true })
      }
    } finally {
      if (previous === undefined) delete process.env.JAMAT_V3_LOCAL_STATE_DIR
      else process.env.JAMAT_V3_LOCAL_STATE_DIR = previous
    }
    return validated
  }

  /** One session record as the seeded client holds it now, read from its own records file. */
  static async readRecord(stateRoot: string, configIdentity: string, sessionId: string, channel: RuntimeChannel = 'development'): Promise<SessionRecord | null> {
    const previous = process.env.JAMAT_V3_LOCAL_STATE_DIR
    process.env.JAMAT_V3_LOCAL_STATE_DIR = stateRoot
    let file: string
    try {
      file = OrchestratorPaths.sessionRecordsFile(configIdentity, channel)
    } finally {
      if (previous === undefined) delete process.env.JAMAT_V3_LOCAL_STATE_DIR
      else process.env.JAMAT_V3_LOCAL_STATE_DIR = previous
    }
    const records = StateSeed.extractRecords(JSON.parse(await readFile(file, 'utf8')) as unknown, file)
    return records.find((record) => record.sessionId === sessionId) ?? null
  }

  static async installSetupTrust(
    setupTrustFile: string,
    stateRoot: string,
    configIdentity: string,
    channel: RuntimeChannel = 'development',
  ): Promise<void> {
    if (!existsSync(setupTrustFile)) return
    const previous = process.env.JAMAT_V3_LOCAL_STATE_DIR
    process.env.JAMAT_V3_LOCAL_STATE_DIR = stateRoot
    try {
      const targetTrust = OrchestratorPaths.setupTrustFile(configIdentity, channel)
      await mkdir(dirname(targetTrust), { recursive: true })
      await cp(setupTrustFile, targetTrust, { force: true })
    } finally {
      if (previous === undefined) delete process.env.JAMAT_V3_LOCAL_STATE_DIR
      else process.env.JAMAT_V3_LOCAL_STATE_DIR = previous
    }
  }

  private static extractRecords(parsed: unknown, filePath: string): SessionRecord[] {
    if (Array.isArray(parsed)) return parsed as SessionRecord[]
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>
      if (Array.isArray(record.sessions)) return record.sessions as SessionRecord[]
      if (Array.isArray(record.records)) return record.records as SessionRecord[]
    }
    throw new Error(`StateSeed could not find a session list in ${filePath}`)
  }
}
