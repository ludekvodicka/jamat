import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { ErrorText } from '../../shared/errorText'
import type { AgentTaskPolicy } from '../agentTasksApi.types'

export interface AntigravityTaskPolicy {
  shell: AgentTaskPolicy['shell']
  writes: AgentTaskPolicy['writes']
  cwd: string
  readableDirs: readonly string[]
  /** Absolute; the hook appends one JSON line per answered tool call before printing its decision. */
  decisionLog: string
}

export type AntigravityHookDecisionValue = 'allow' | 'deny' | 'ask' | 'force_ask'

export type AntigravityHookDecision = {
  id: string
  tool: string
  decision: AntigravityHookDecisionValue
  path?: string
}

export type AntigravityNodeRuntime = { ok: true; command: string } | { ok: false; detail: string }

export interface AntigravityPolicyHookOptions {
  /** Jamat-owned agy config directory holding `config/hooks.json` and the hook script. */
  directory: string
  /** The person's agy store, e.g. `AntigravityConfigHome.resolve()`. */
  storeHome: () => string
  /** The Node runtime used to execute the hook script. */
  node: () => AntigravityNodeRuntime
  report(message: string): void
  platform?: NodeJS.Platform
  preflightTimeoutMilliseconds?: number
}

/**
 * Owns the Jamat `PreToolUse` hook directory for `agy acp` tasks (D1, D2, D3, D4).
 *
 * Writes `jamat-policy-hook.cjs` and `config/hooks.json` under the Jamat-owned directory and proves
 * the written script answers fixed payloads with the real Node runtime before advertising enforced
 * capabilities. Conversations stay in the person's store via a relative `--app-data-dir`; when the
 * store lies on another drive, no relative path exists and the hook stays not ready.
 */
export class AntigravityPolicyHook {
  static readonly policyVariableConst = 'JAMAT_V3_AGY_POLICY_FILE'
  static readonly scriptFileNameConst = 'jamat-policy-hook.cjs'
  static readonly policyFileNameConst = 'agy-policy.json'
  static readonly decisionsFileNameConst = 'agy-decisions.jsonl'
  static readonly hookNameConst = 'jamat-agent-task-policy'
  static readonly hookTimeoutSecondsConst = 15
  static readonly preflightTimeoutMillisecondsConst = 10_000
  private static readonly unsafeWindowsCharsConst = /["%\r\n]/
  private static readonly validDecisionsConst = new Set<string>(['allow', 'deny', 'ask', 'force_ask'])

  /** The runtime-written `PreToolUse` hook script (D1, D3, D5). */
  static readonly scriptSourceConst = `'use strict'
const fs = require('node:fs')
const path = require('node:path')
const answer = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
const pathOf = (payload) => {
  const args = payload && payload.toolCall && typeof payload.toolCall.args === 'object' && payload.toolCall.args !== null
    ? payload.toolCall.args : {}
  for (const key of ['Path', 'path', 'file_path'])
    if (typeof args[key] === 'string' && args[key].length > 0) return args[key]
  return null
}
const inside = (target, roots, cwd) => {
  if (target === null) return false
  const resolved = path.resolve(cwd, target)
  for (const root of roots) {
    if (typeof root !== 'string' || root.length === 0) continue
    const between = path.relative(path.resolve(cwd, root), resolved)
    if (between === '' || (between !== '..' && !between.startsWith('..' + path.sep) && !path.isAbsolute(between))) return true
  }
  return false
}
const writable = (writes, target, cwd) => {
  if (writes === 'any') return true
  if (writes === 'none') return false
  if (writes && typeof writes === 'object' && Array.isArray(writes.paths)) return inside(target, writes.paths, cwd)
  return false
}
const chunks = []
process.stdin.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  const tool = payload && payload.toolCall && typeof payload.toolCall.name === 'string' ? payload.toolCall.name : ''
  const id = payload && payload.toolCall && typeof payload.toolCall.id === 'string' ? payload.toolCall.id : ''
  const policyFile = process.env.${AntigravityPolicyHook.policyVariableConst}
  if (!policyFile) {
    answer({ decision: 'ask' })
    return
  }
  const policy = JSON.parse(fs.readFileSync(policyFile, 'utf8'))
  const cwd = typeof policy.cwd === 'string' && policy.cwd.length > 0 ? policy.cwd : process.cwd()
  const readableDirs = Array.isArray(policy.readableDirs) ? policy.readableDirs : []
  const restricted = policy.shell !== 'allow' || policy.writes !== 'any'
  const target = pathOf(payload)
  const resolvedTarget = target === null ? undefined : path.resolve(cwd, target)
  let decision
  if (tool === 'read_file' || tool === 'read_resource')
    decision = inside(target, [cwd, ...readableDirs], cwd) ? 'allow' : 'ask'
  else if (tool === 'write_file' || tool === 'edit_file')
    decision = writable(policy.writes, target, cwd) ? 'allow' : 'deny'
  else if (tool === 'run_command') {
    if (policy.shell === 'deny') decision = 'deny'
    else if (policy.shell === 'ask') decision = 'force_ask'
    else if (policy.shell === 'allow') decision = 'ask'
    else decision = 'deny'
  } else if (tool.startsWith('mcp_jamat_') || tool === 'call_mcp_tool'
    || tool === 'update_steps' || tool === 'ask_question' || tool === 'finish')
    decision = 'ask'
  else
    decision = restricted ? 'deny' : 'ask'
  if (typeof policy.decisionLog === 'string' && policy.decisionLog.length > 0)
    fs.appendFileSync(policy.decisionLog, JSON.stringify(resolvedTarget === undefined ? { id, tool, decision } : { id, tool, decision, path: resolvedTarget }) + '\\n', 'utf8')
  answer(decision === 'deny' ? { decision, reason: 'Jamat task policy: ' + tool + ' is not allowed' } : { decision })
})
`

  private readonly directory: string
  private readonly storeHome: () => string
  private readonly node: () => AntigravityNodeRuntime
  private readonly report: (message: string) => void
  private readonly platform: NodeJS.Platform
  private readonly preflightTimeoutMilliseconds: number
  private preparedReady: boolean
  private lastReported: string | null

  constructor(options: AntigravityPolicyHookOptions) {
    this.directory = resolve(options.directory)
    this.storeHome = options.storeHome
    this.node = options.node
    this.report = options.report
    this.platform = options.platform ?? process.platform
    this.preflightTimeoutMilliseconds = options.preflightTimeoutMilliseconds ?? AntigravityPolicyHook.preflightTimeoutMillisecondsConst
    this.preparedReady = false
    this.lastReported = null
  }

  get ready(): boolean {
    return this.preparedReady && this.launchArgs() !== null
  }

  /** The `agy acp` flags; null when the store has no relative path from the directory (another drive). */
  launchArgs(): string[] | null {
    const store = resolve(this.storeHome())
    const rel = relative(this.directory, store)
    if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return null
    return ['--gemini-dir', this.directory, '--app-data-dir', rel === '' ? '.' : rel]
  }

  /** Writes `config/hooks.json` and the script, then runs the script on fixed payloads; true when every answer and log line matched. */
  async prepare(): Promise<boolean> {
    if (this.launchArgs() === null)
      return this.setReady(false, `The agy store ${this.storeHome()} is on another drive than ${this.directory}`)
    const node = this.node()
    if (!node.ok) return this.setReady(false, node.detail)
    const script = join(this.directory, AntigravityPolicyHook.scriptFileNameConst)
    const command = this.hookCommand(node.command, script)
    if (command === null)
      return this.setReady(false, `The hook command contains characters the shell cannot quote safely: ${script}`)
    try {
      const configDir = join(this.directory, 'config')
      await AtomicJsonFile.ensureDirectoryAsync(configDir)
      await AntigravityPolicyHook.writeIfChanged(script, AntigravityPolicyHook.scriptSourceConst)
      const hooksJson = JSON.stringify({
        [AntigravityPolicyHook.hookNameConst]: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [
                {
                  type: 'command',
                  command,
                  timeout: AntigravityPolicyHook.hookTimeoutSecondsConst,
                },
              ],
            },
          ],
        },
      }, null, 2) + '\n'
      await AntigravityPolicyHook.writeIfChanged(join(configDir, 'hooks.json'), hooksJson)
      const problem = await this.verifyPreflight(node.command, script)
      if (problem !== null) return this.setReady(false, problem)
      return this.setReady(true, `Antigravity policy hook ready (${this.directory})`)
    } catch (error) {
      return this.setReady(false, ErrorText.of(error))
    }
  }

  /** Writes the task's policy file and returns the environment entry that names it. */
  async writePolicy(taskDirectory: string, policy: AntigravityTaskPolicy): Promise<Record<string, string>> {
    await AtomicJsonFile.ensureDirectoryAsync(taskDirectory)
    const file = join(taskDirectory, AntigravityPolicyHook.policyFileNameConst)
    await AtomicJsonFile.writeAsync(file, policy)
    return { [AntigravityPolicyHook.policyVariableConst]: file }
  }

  /** True when `target`, resolved against `cwd`, equals or lies beneath one of `roots`. */
  static pathInside(target: string | null, roots: readonly string[], cwd: string): boolean {
    if (target === null || target === '' || cwd === '') return false
    const resolved = resolve(cwd, target)
    for (const root of roots) {
      if (root === '') continue
      const between = relative(resolve(cwd, root), resolved)
      if (between === '' || (between !== '..' && !between.startsWith(`..${sep}`) && !isAbsolute(between))) return true
    }
    return false
  }

  /** Reads appended decision log lines into a map keyed by tool call id, skipping a broken last line. */
  static decisionsOf(text: string): Map<string, AntigravityHookDecision> {
    const map = new Map<string, AntigravityHookDecision>()
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '')
    for (let index = 0; index < lines.length; index += 1) {
      let parsed: unknown
      try {
        parsed = JSON.parse(lines[index]!)
      } catch {
        if (index === lines.length - 1) break
        continue
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const row = parsed as Record<string, unknown>
      const id = row.id
      const tool = row.tool
      const decision = row.decision
      if (typeof id !== 'string' || id === '' || typeof tool !== 'string'
        || typeof decision !== 'string' || !AntigravityPolicyHook.validDecisionsConst.has(decision))
        continue
      map.set(id, { id, tool, decision: decision as AntigravityHookDecisionValue,
        ...(typeof row.path === 'string' && row.path.length > 0 ? { path: row.path } : {}) })
    }
    return map
  }

  private async verifyPreflight(nodeCommand: string, script: string): Promise<string | null> {
    await mkdir(this.directory, { recursive: true })
    const scratch = await mkdtemp(join(this.directory, '.preflight-'))
    try {
      const workspace = join(scratch, 'workspace')
      const allowed = join(workspace, 'allowed')
      const decisionLog = join(scratch, AntigravityPolicyHook.decisionsFileNameConst)
      const policyEnv = await this.writePolicy(scratch, {
        shell: 'deny',
        writes: { paths: [allowed] },
        cwd: workspace,
        readableDirs: [],
        decisionLog,
      })
      const envWithoutPolicy = Object.fromEntries(Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== AntigravityPolicyHook.policyVariableConst,
      ))
      const envWithPolicy = { ...envWithoutPolicy, ...policyEnv }
      const cases: readonly {
        id: string
        tool: string
        args: Record<string, unknown>
        env: Record<string, string>
        expected: AntigravityHookDecisionValue
        logged: boolean
      }[] = [
        { id: 'preflight-cmd', tool: 'run_command', args: { CommandLine: 'echo hi' }, env: envWithPolicy, expected: 'deny', logged: true },
        { id: 'preflight-write-out', tool: 'write_file', args: { Path: join(workspace, 'outside.txt') }, env: envWithPolicy, expected: 'deny', logged: true },
        { id: 'preflight-write-in', tool: 'write_file', args: { Path: join(allowed, 'inside.txt') }, env: envWithPolicy, expected: 'allow', logged: true },
        { id: 'preflight-jamat', tool: 'mcp_jamat_result_submit', args: {}, env: envWithPolicy, expected: 'ask', logged: true },
        { id: 'preflight-no-policy', tool: 'run_command', args: { CommandLine: 'echo hi' }, env: envWithoutPolicy, expected: 'ask', logged: false },
      ]
      for (const one of cases) {
        const result = await this.invokeScript(nodeCommand, script, { toolCall: { id: one.id, name: one.tool, args: one.args }, cwd: workspace }, one.env)
        if (!result.ok) return `Preflight ${one.id} failed: ${result.detail}`
        if (result.decision !== one.expected)
          return `Preflight ${one.id} answered ${JSON.stringify(result.decision)}, expected ${JSON.stringify(one.expected)}`
        if (one.expected === 'deny' && result.reason !== `Jamat task policy: ${one.tool} is not allowed`)
          return `Preflight ${one.id} returned unexpected deny reason ${JSON.stringify(result.reason)}`
      }
      const decisions = AntigravityPolicyHook.decisionsOf(await readFile(decisionLog, 'utf8'))
      for (const one of cases) {
        const entry = decisions.get(one.id)
        if (one.logged) {
          if (entry === undefined || entry.tool !== one.tool || entry.decision !== one.expected)
            return `Preflight ${one.id} decision log mismatch`
        } else if (entry !== undefined)
          return `Preflight ${one.id} unexpectedly wrote to the decision log`
      }
      return null
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  private invokeScript(
    nodeCommand: string,
    script: string,
    payload: unknown,
    env: Record<string, string>,
  ): Promise<{ ok: true; decision: string; reason?: string } | { ok: false; detail: string }> {
    return new Promise((resolveRun) => {
      const child = spawn(nodeCommand, [script], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (outcome: { ok: true; decision: string; reason?: string } | { ok: false; detail: string }): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveRun(outcome)
      }
      const timer = setTimeout(() => {
        child.kill()
        finish({ ok: false, detail: `Hook timed out after ${this.preflightTimeoutMilliseconds} ms` })
      }, this.preflightTimeoutMilliseconds)
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
      child.on('error', (error) => finish({ ok: false, detail: ErrorText.of(error) }))
      child.on('close', (code) => {
        if (code !== 0)
          return finish({ ok: false, detail: `Hook exited with ${code ?? 'signal'}${stderr.trim() === '' ? '' : `: ${stderr.trim()}`}` })
        try {
          const parsed = JSON.parse(stdout) as Record<string, unknown>
          if (typeof parsed.decision !== 'string') return finish({ ok: false, detail: `Hook output has no decision: ${stdout.trim()}` })
          finish({ ok: true, decision: parsed.decision, reason: typeof parsed.reason === 'string' ? parsed.reason : undefined })
        } catch (error) {
          finish({ ok: false, detail: `Hook output is not JSON: ${ErrorText.of(error)}` })
        }
      })
      child.stdin.end(JSON.stringify(payload))
    })
  }

  private hookCommand(nodeCommand: string, script: string): string | null {
    if (this.platform === 'win32') {
      if (AntigravityPolicyHook.unsafeWindowsCharsConst.test(nodeCommand) || AntigravityPolicyHook.unsafeWindowsCharsConst.test(script))
        return null
      return `call "${nodeCommand}" "${script}"`
    } else if (this.platform === 'darwin' || this.platform === 'linux')
      return `${AntigravityPolicyHook.singleQuoted(nodeCommand)} ${AntigravityPolicyHook.singleQuoted(script)}`
    else
      throw new Error(`Unsupported platform for the Antigravity policy hook: ${this.platform}`)
  }

  private setReady(ready: boolean, message: string): boolean {
    this.preparedReady = ready
    const reportLine = ready ? message : `Antigravity policy hook is not ready: ${message}`
    if (this.lastReported !== reportLine) {
      this.lastReported = reportLine
      this.report(reportLine)
    }
    return ready
  }

  private static async writeIfChanged(file: string, text: string): Promise<void> {
    const current = await readFile(file, 'utf8').catch(() => null)
    if (current === text) return
    await AtomicJsonFile.writeTextAsync(file, text)
  }

  private static singleQuoted(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`
  }
}
