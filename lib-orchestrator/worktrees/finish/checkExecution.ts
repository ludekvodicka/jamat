import { readFile } from 'node:fs/promises'
import { ScriptLogText, ScriptRunRecords, SessionScriptDefinitions } from '../../sessionManager/worktreeSessionScripts'
import type { ChecksStep } from './checksStep'
import type { FinishDriverDeps } from './finishDriver.types'
import type { FinishState } from './finishState'
import type { PreparationStep } from './preparationStep'
import { WorktreeStepLimits, type WorktreeLimitedRole, type WorktreeStepLimit } from './worktreeStepLimits'

export class CheckExecution {
  private readonly deps: Pick<FinishDriverDeps, 'commands' | 'newId' | 'now' | 'records' | 'runs' | 'stopRun' | 'awaitExit'>
  private readonly state: Pick<FinishState, 'changedHashes' | 'write' | 'writeWithRun' | 'retainAttempt' | 'keepAttempt'>
  private readonly checks: Pick<ChecksStep, 'recordChanges' | 'complete'>
  private readonly preparation: Pick<PreparationStep, 'begin' | 'checked' | 'withoutChecks' | 'refreshed' | 'refreshFailed'>
  private readonly prepareRoots?: (sessionId: string) => Promise<void>

  constructor(deps: CheckExecution['deps'], state: CheckExecution['state'], checks: CheckExecution['checks'], preparation: CheckExecution['preparation'], prepareRoots?: (sessionId: string) => Promise<void>) {
    this.deps = deps
    this.state = state
    this.checks = checks
    this.preparation = preparation
    this.prepareRoots = prepareRoots
  }

  async runChecks(sessionId: string): Promise<boolean> {
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
    const execution = state.execution!
    const root = execution.root
    if (execution.runId !== undefined && execution.verdict === undefined) {
      const role: WorktreeLimitedRole = execution.refresh !== undefined && execution.refresh.endedAt === undefined ? 'install' : 'check'
      const started = execution.checkStartedAt ?? this.deps.records.get(execution.runId)?.createdAt ?? execution.startedAt
      const limit: WorktreeStepLimit = execution.limit?.role === role && execution.limit.runId === execution.runId
        ? execution.limit
        : { role, runId: execution.runId, startedAt: started }
      const now = this.deps.now()
      if (WorktreeStepLimits.reached(limit, now))
        await this.state.write(sessionId, (current) => ({ ...current, execution: { ...current.execution!, limit: { ...limit, reachedAt: now } } }))
      return false
    }
    if (execution.refresh !== undefined && execution.refresh.endedAt === undefined) return this.refresh(sessionId)
    if (state.preparation === undefined) {
      if (execution.runId !== undefined && execution.verdict !== undefined) {
        await this.state.retainAttempt(sessionId, { runId: execution.runId, title: execution.checks[execution.checkCursor]?.name ?? 'Checks before preparation upgrade' })
        await this.state.write(sessionId, (current) => ({ ...current,
          execution: { ...current.execution!, runId: undefined, verdict: undefined, limit: undefined, checkBefore: undefined, checkCursor: 0 } }))
      }
      return this.preparation.begin(sessionId)
    }
    // An owner without declared checks runs none: no baseline of check outputs and no third read of
    // the assembly, which cost Mirabia 44-105 s per preparation (D15).
    if (execution.checks.length === 0) {
      await this.preparation.withoutChecks(sessionId)
      await this.checks.complete(sessionId, { passed: true, logPath: '', at: this.deps.now() })
      if (this.deps.records.get(sessionId)?.worktreeLifecycle?.step === 'awaiting-idle' && this.prepareRoots !== undefined)
        await this.prepareRoots(sessionId)
      return true
    }
    if (execution.checkBefore === undefined) {
      await this.deps.commands.verify(root)
      const before = await this.state.changedHashes(root)
      await this.state.write(sessionId, (current) => ({ ...current, execution: { ...current.execution!, checkBefore: before } }))
    }
    if (execution.verdict !== undefined && execution.runId !== undefined) {
      // From the verdict, judged before the gate confirmed the stop; the record may be gone by now.
      const stopped = execution.verdict.kind === 'failed' && execution.verdict.stopped === true
      const logPath = await this.state.keepAttempt(sessionId, { runId: execution.runId, title: execution.checks[execution.checkCursor].name })
      // A check whose record and log are gone leaves no evidence to judge, so it runs again.
      if (logPath === null) {
        await this.state.write(sessionId, (latest) => ({ ...latest, execution: { ...latest.execution!, runId: undefined, verdict: undefined, limit: undefined, checkBefore: undefined } }))
        return true
      }
      const current = this.deps.records.get(sessionId)!.worktreeLifecycle!
      await this.checks.recordChanges(sessionId, current.execution!.checkBefore!, await this.state.changedHashes(root))
      await this.deps.commands.accept(root)
      if (execution.verdict.kind === 'failed') {
        const lastLine = await CheckExecution.lastOutputLineOf(logPath)
        await this.checks.complete(sessionId, { passed: false, logPath, at: this.deps.now() },
          { check: execution.checks[execution.checkCursor].name, reason: execution.verdict.reason, stopped, lastLine })
        return false
      }
      await this.state.write(sessionId, (latest) => ({ ...latest, execution: { ...latest.execution!, checkCursor: execution.checkCursor + 1, runId: undefined, verdict: undefined, limit: undefined, checkLogPath: logPath } }))
      return true
    }
    const current = this.deps.records.get(sessionId)!.worktreeLifecycle!
    if (current.execution!.checkCursor >= current.execution!.checks.length) {
      await this.checks.recordChanges(sessionId, current.execution!.checkBefore!, await this.state.changedHashes(root))
      await this.deps.commands.accept(root)
      if (!await this.preparation.checked(sessionId)) return this.deps.records.get(sessionId)!.worktreeLifecycle!.phase === 'finishing'
      await this.checks.complete(sessionId, { passed: true, logPath: current.execution!.checkLogPath ?? '', at: this.deps.now() })
      if (this.deps.records.get(sessionId)?.worktreeLifecycle?.step === 'awaiting-idle' && this.prepareRoots !== undefined)
        await this.prepareRoots(sessionId)
      return true
    }
    const step = current.execution!.checks[current.execution!.checkCursor]
    const runId = this.deps.newId()
    const now = this.deps.now()
    const run = ScriptRunRecords.shellRun({ runId, operationId: this.deps.newId(), now,
      link: SessionScriptDefinitions.linkOf(sessionId, 'after', 'checks', step.name, step.key), title: ScriptRunRecords.titleOf(step, root), commands: step.commands })
    await this.state.writeWithRun(sessionId, run, (latest) => ({ ...latest, execution: { ...latest.execution!, runId, checkStartedAt: now,
      limit: { role: 'check', runId, startedAt: now } } }))
    await this.deps.runs.launch(run)
    return false
  }

  /** The install a preparation asked for, one run per step, before the checks; its failure waits for the person. */
  private async refresh(sessionId: string): Promise<boolean> {
    const execution = this.deps.records.get(sessionId)!.worktreeLifecycle!.execution!
    const refresh = execution.refresh!
    const root = execution.root
    if (execution.runId !== undefined && execution.verdict !== undefined) {
      const verdict = execution.verdict
      const stepName = refresh.steps[refresh.cursor]?.name ?? 'setup'
      const logPath = await this.state.keepAttempt(sessionId, { runId: execution.runId, title: stepName })
      await this.deps.commands.accept(root)
      if (verdict.kind === 'succeeded') {
        await this.state.write(sessionId, (latest) => ({ ...latest, execution: { ...latest.execution!, runId: undefined, verdict: undefined, limit: undefined,
          refresh: { ...refresh, cursor: refresh.cursor + 1 } } }))
        return true
      }
      else if (verdict.kind === 'failed') {
        const firstLine = logPath === null ? null : await CheckExecution.firstErrorLineOf(logPath)
        await this.preparation.refreshFailed(sessionId, stepName, verdict.reason, logPath, firstLine)
        return false
      }
      else throw new Error(`Unknown run verdict: ${JSON.stringify(verdict satisfies never)}`)
    }
    if (refresh.cursor >= refresh.steps.length) { await this.preparation.refreshed(sessionId); return true }
    if (refresh.cursor === 0) await this.deps.commands.verify(root)
    const step = refresh.steps[refresh.cursor]
    const runId = this.deps.newId()
    const now = this.deps.now()
    const run = ScriptRunRecords.shellRun({ runId, operationId: this.deps.newId(), now,
      link: SessionScriptDefinitions.linkOf(sessionId, 'after', 'setup', step.name, step.key), title: ScriptRunRecords.titleOf(step, root), commands: step.commands })
    await this.state.writeWithRun(sessionId, run, (latest) => ({ ...latest, execution: { ...latest.execution!, runId, checkStartedAt: now,
      limit: { role: 'install', runId, startedAt: now } } }))
    await this.deps.runs.launch(run)
    return false
  }

  private static async lastOutputLineOf(logPath: string): Promise<string | null> {
    try { return ScriptLogText.lastOutputLineOf(await readFile(logPath, 'utf8')) }
    catch { return null }
  }

  private static async firstErrorLineOf(logPath: string): Promise<string | null> {
    try {
      const text = await readFile(logPath, 'utf8')
      const separator = `\n${'-'.repeat(60)}\n`
      const index = text.indexOf(separator)
      const body = index === -1 ? text : text.slice(index + separator.length)
      const lines = body.replace(/\r\n?/g, '\n').split('\n')
        .map((line) => line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').trim())
        .filter((line) => line.length > 0)
      if (lines.length === 0) return null
      const preferred = lines.find((line) => /error|err_|err!|failed|cannot|enoent|econn|mismatch|denied|refused|fatal|exception/i.test(line)) ?? lines[0]
      return preferred.length > ScriptLogText.lastOutputLimitConst
        ? `${preferred.slice(0, ScriptLogText.lastOutputLimitConst)}...`
        : preferred
    } catch { return null }
  }
}
