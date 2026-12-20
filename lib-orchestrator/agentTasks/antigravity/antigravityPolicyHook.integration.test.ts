import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AntigravityPolicyHook, type AntigravityTaskPolicy } from './antigravityPolicyHook'

function runHook(
  script: string,
  payload: unknown,
  envOverrides: Record<string, string | undefined>,
): Promise<{ code: number | null; output: Record<string, unknown> }> {
  return new Promise((resolveRun, rejectRun) => {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env))
      if (value !== undefined && key !== AntigravityPolicyHook.policyVariableConst) env[key] = value
    for (const [key, value] of Object.entries(envOverrides))
      if (value === undefined) delete env[key]
      else env[key] = value
    const child = spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', rejectRun)
    child.on('close', (code) => {
      if (code !== 0) return rejectRun(new Error(`hook exited ${code}: ${stderr}`))
      resolveRun({ code, output: JSON.parse(stdout) as Record<string, unknown> })
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

describe('AntigravityPolicyHook', () => {
  const roots: string[] = []

  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true })
  })

  function scratch(): string {
    const root = mkdtempSync(join(tmpdir(), 'agy-policy-hook-'))
    roots.push(root)
    return root
  }

  function createHook(root: string, overrides: { storeHome?: () => string; node?: () => { ok: true; command: string } | { ok: false; detail: string }; reports?: string[] } = {}): {
    hook: AntigravityPolicyHook
    directory: string
    store: string
    reports: string[]
  } {
    const directory = join(root, 'antigravity-gemini')
    const store = join(root, 'store', 'antigravity-cli')
    const reports = overrides.reports ?? []
    const hook = new AntigravityPolicyHook({
      directory,
      storeHome: overrides.storeHome ?? (() => store),
      node: overrides.node ?? (() => ({ ok: true, command: process.execPath })),
      report: (message) => reports.push(message),
    })
    return { hook, directory, store, reports }
  }

  it('writes config/hooks.json naming the script by an absolute path and passes preflight with the real node', async () => {
    const root = scratch()
    const { hook, directory, store, reports } = createHook(root)
    expect(hook.ready).toBe(false)
    expect(await hook.prepare()).toBe(true)
    expect(hook.ready).toBe(true)
    expect(reports).toEqual([`Antigravity policy hook ready (${directory})`])
    // Repeating prepare in the same state does not duplicate the status report.
    expect(await hook.prepare()).toBe(true)
    expect(reports).toHaveLength(1)

    const script = join(directory, AntigravityPolicyHook.scriptFileNameConst)
    expect(isAbsolute(script)).toBe(true)
    const hooksConfig = JSON.parse(readFileSync(join(directory, 'config', 'hooks.json'), 'utf8')) as {
      [name: string]: { PreToolUse: { matcher: string; hooks: { type: string; command: string; timeout: number }[] }[] }
    }
    const handler = hooksConfig[AntigravityPolicyHook.hookNameConst]!.PreToolUse[0]!.hooks[0]!
    expect(handler.type).toBe('command')
    expect(handler.command).toContain(script)
    expect(hook.launchArgs()).toEqual(['--gemini-dir', directory, '--app-data-dir', relative(directory, store)])
  })

  it('answers deny, force_ask and ask for run_command by policy.shell', async () => {
    const root = scratch()
    const { hook, directory } = createHook(root)
    expect(await hook.prepare()).toBe(true)
    const script = join(directory, AntigravityPolicyHook.scriptFileNameConst)
    const workspace = join(root, 'workspace')

    const cases: readonly { shell: AntigravityTaskPolicy['shell']; expected: string; hasReason: boolean }[] = [
      { shell: 'deny', expected: 'deny', hasReason: true },
      { shell: 'ask', expected: 'force_ask', hasReason: false },
      { shell: 'allow', expected: 'ask', hasReason: false },
    ]
    for (const one of cases) {
      const taskDir = join(root, `task-${one.shell}`)
      const log = join(taskDir, AntigravityPolicyHook.decisionsFileNameConst)
      const env = await hook.writePolicy(taskDir, { shell: one.shell, writes: 'any', cwd: workspace, readableDirs: [], decisionLog: log })
      const result = await runHook(script, { toolCall: { id: `call-${one.shell}`, name: 'run_command', args: { CommandLine: 'svn status' } } }, env)
      expect(result.output.decision).toBe(one.expected)
      if (one.hasReason) expect(result.output.reason).toBe('Jamat task policy: run_command is not allowed')
      else expect(result.output.reason).toBeUndefined()
    }
  })

  it('enforces write_file and edit_file against writes.paths, writes none and writes any', async () => {
    const root = scratch()
    const { hook, directory } = createHook(root)
    expect(await hook.prepare()).toBe(true)
    const script = join(directory, AntigravityPolicyHook.scriptFileNameConst)
    const workspace = join(root, 'workspace')
    const allowedFile = join(workspace, 'a.txt')
    const outsideFile = join(workspace, 'b.txt')

    const pathsDir = join(root, 'task-paths')
    const pathsLog = join(pathsDir, AntigravityPolicyHook.decisionsFileNameConst)
    const pathsEnv = await hook.writePolicy(pathsDir, {
      shell: 'deny', writes: { paths: [allowedFile] }, cwd: workspace, readableDirs: [], decisionLog: pathsLog,
    })
    expect((await runHook(script, { toolCall: { id: 'c1', name: 'write_file', args: { Path: allowedFile } } }, pathsEnv)).output)
      .toEqual({ decision: 'allow' })
    expect((await runHook(script, { toolCall: { id: 'c2', name: 'edit_file', args: { Path: 'a.txt' } } }, pathsEnv)).output)
      .toEqual({ decision: 'allow' })
    expect((await runHook(script, { toolCall: { id: 'c3', name: 'write_file', args: { Path: outsideFile } } }, pathsEnv)).output)
      .toEqual({ decision: 'deny', reason: 'Jamat task policy: write_file is not allowed' })
    expect(AntigravityPolicyHook.decisionsOf(readFileSync(pathsLog, 'utf8')).get('c3'))
      .toEqual({ id: 'c3', tool: 'write_file', decision: 'deny', path: outsideFile })

    const noneDir = join(root, 'task-none')
    const noneLog = join(noneDir, AntigravityPolicyHook.decisionsFileNameConst)
    const noneEnv = await hook.writePolicy(noneDir, {
      shell: 'deny', writes: 'none', cwd: workspace, readableDirs: [], decisionLog: noneLog,
    })
    expect((await runHook(script, { toolCall: { id: 'c4', name: 'write_file', args: { Path: allowedFile } } }, noneEnv)).output)
      .toEqual({ decision: 'deny', reason: 'Jamat task policy: write_file is not allowed' })
  })

  it('allows read_file inside cwd or readableDirs and asks outside', async () => {
    const root = scratch()
    const { hook, directory } = createHook(root)
    expect(await hook.prepare()).toBe(true)
    const script = join(directory, AntigravityPolicyHook.scriptFileNameConst)
    const workspace = join(root, 'workspace')
    const briefDir = join(root, 'briefs')
    const outsideDir = join(root, 'elsewhere')
    const taskDir = join(root, 'task-read')
    const env = await hook.writePolicy(taskDir, {
      shell: 'deny', writes: 'none', cwd: workspace, readableDirs: [briefDir],
      decisionLog: join(taskDir, AntigravityPolicyHook.decisionsFileNameConst),
    })

    expect((await runHook(script, { toolCall: { id: 'r1', name: 'read_file', args: { Path: join(workspace, 'src.ts') } } }, env)).output)
      .toEqual({ decision: 'allow' })
    expect((await runHook(script, { toolCall: { id: 'r2', name: 'read_file', args: { Path: join(briefDir, 'brief.md') } } }, env)).output)
      .toEqual({ decision: 'allow' })
    expect((await runHook(script, { toolCall: { id: 'r3', name: 'read_file', args: { Path: join(outsideDir, 'secret.txt') } } }, env)).output)
      .toEqual({ decision: 'ask' })
  })

  it('asks for Jamat MCP tools and call_mcp_tool, and denies invoke_subagent only under a restricted policy', async () => {
    const root = scratch()
    const { hook, directory } = createHook(root)
    expect(await hook.prepare()).toBe(true)
    const script = join(directory, AntigravityPolicyHook.scriptFileNameConst)
    const workspace = join(root, 'workspace')

    const restrictedDir = join(root, 'task-restricted')
    const restrictedEnv = await hook.writePolicy(restrictedDir, {
      shell: 'deny', writes: 'none', cwd: workspace, readableDirs: [],
      decisionLog: join(restrictedDir, AntigravityPolicyHook.decisionsFileNameConst),
    })
    expect((await runHook(script, { toolCall: { id: 'm1', name: 'mcp_jamat_conflict_decide', args: {} } }, restrictedEnv)).output)
      .toEqual({ decision: 'ask' })
    expect((await runHook(script, { toolCall: { id: 'm2', name: 'call_mcp_tool', args: {} } }, restrictedEnv)).output)
      .toEqual({ decision: 'ask' })
    expect((await runHook(script, { toolCall: { id: 'm3', name: 'invoke_subagent', args: {} } }, restrictedEnv)).output)
      .toEqual({ decision: 'deny', reason: 'Jamat task policy: invoke_subagent is not allowed' })

    const openDir = join(root, 'task-open')
    const openEnv = await hook.writePolicy(openDir, {
      shell: 'allow', writes: 'any', cwd: workspace, readableDirs: [],
      decisionLog: join(openDir, AntigravityPolicyHook.decisionsFileNameConst),
    })
    expect((await runHook(script, { toolCall: { id: 'm4', name: 'invoke_subagent', args: {} } }, openEnv)).output)
      .toEqual({ decision: 'ask' })
  })

  it('answers ask without writing a decision log line when JAMAT_V3_AGY_POLICY_FILE is absent', async () => {
    const root = scratch()
    const { hook, directory } = createHook(root)
    expect(await hook.prepare()).toBe(true)
    const script = join(directory, AntigravityPolicyHook.scriptFileNameConst)
    const result = await runHook(script, { toolCall: { id: 'no-env', name: 'run_command', args: { CommandLine: 'dir' } } }, {})
    expect(result.output).toEqual({ decision: 'ask' })
  })

  it('records one decision line per answered call and decisionsOf skips a broken last line', async () => {
    const root = scratch()
    const { hook, directory } = createHook(root)
    expect(await hook.prepare()).toBe(true)
    const script = join(directory, AntigravityPolicyHook.scriptFileNameConst)
    const workspace = join(root, 'workspace')
    const taskDir = join(root, 'task-log')
    const log = join(taskDir, AntigravityPolicyHook.decisionsFileNameConst)
    const env = await hook.writePolicy(taskDir, { shell: 'deny', writes: 'none', cwd: workspace, readableDirs: [], decisionLog: log })

    await runHook(script, { toolCall: { id: 'call_1', name: 'run_command', args: { CommandLine: 'svn status' } } }, env)
    await runHook(script, { toolCall: { id: 'call_2', name: 'mcp_jamat_result_submit', args: {} } }, env)
    const raw = readFileSync(log, 'utf8')
    const decisions = AntigravityPolicyHook.decisionsOf(`${raw}{"id":"call_3","tool":"write_file"`)
    expect(decisions.size).toBe(2)
    expect(decisions.get('call_1')).toEqual({ id: 'call_1', tool: 'run_command', decision: 'deny' })
    expect(decisions.get('call_2')).toEqual({ id: 'call_2', tool: 'mcp_jamat_result_submit', decision: 'ask' })
  })

  it('returns null launchArgs and ready false when the store is on another drive', async () => {
    const root = scratch()
    const otherDrive = root[0]?.toUpperCase() === 'C' ? 'Z:\\other-store\\antigravity-cli' : 'C:\\other-store\\antigravity-cli'
    const { hook, reports } = createHook(root, { storeHome: () => otherDrive })
    expect(hook.launchArgs()).toBeNull()
    expect(await hook.prepare()).toBe(false)
    expect(hook.ready).toBe(false)
    expect(reports[0]).toContain('another drive')
  })
})
