import {
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { SessionRecord } from '../records/sessionRecord.types'
import { AgentPresets } from './agentPresets'
import type { Win32SpanningLaunch } from './launchPlanner'
import { LaunchPlanner } from './launchPlanner'
import { RunTools } from './runTools'

describe('lib-orchestrator/sessionManager/launch/launchPlanner', () => {
  const environmentConst: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    SHELL: '/bin/zsh',
    PNPM_HOME: 'C:\\pnpm',
    NODE_ENV: 'development',
    NODE_PATH: 'Q:\\...\\electron-vite\\node_modules',
    ELECTRON_RENDERER_URL: 'http://localhost:5173',
    npm_package_name: 'jamat-v3-client-ui',
    INIT_CWD: 'C:\\Projects\\NodeJs\\AppJamatV3',
    JAMAT_V3_CONFIG_DIR: 'Q:\\v3',
    JAMAT_CONFIG_DIR: 'Q:\\v1',
    JAMATANYTHING: 'x',
  }

  function record(overrides?: Partial<SessionRecord>): SessionRecord {
    return {
      sessionId: 's1',
      kind: 'shell',
      title: 's1',
      directory: { mode: 'adHoc', path: 'D:\\work' },
      binding: null,
      life: 'starting',
      createdAt: 1,
      ...overrides,
    }
  }

  function plan(value: SessionRecord, platform: NodeJS.Platform, agentArgs?: string[]) {
    return LaunchPlanner.plan(value, { platform, environment: environmentConst, agentArgs })
  }

  it('characterizes the unchanged main-account environment for both agents', () => {
    const environment = { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/main/claude', CODEX_HOME: '/main/codex',
      USER_FLAG: 'kept', JAMAT_V3_CONFIG_DIR: '/private', JAMAT_OLD: 'filtered' }
    for (const agentId of ['claude', 'codex'] as const) {
      const value = record({ kind: 'agent', agent: { agentId, launchMode: 'new' } })
      expect(LaunchPlanner.plan(value, { platform: 'linux', environment, agentArgs: [] }).env).toEqual({
        PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/main/claude', CODEX_HOME: '/main/codex',
        USER_FLAG: 'kept', JAMAT_V3_SESSION_ID: 's1',
      })
    }
  })

  it('injects an added account home after environment filtering for agents and login shells', () => {
    const accountEnv = { CLAUDE_CONFIG_DIR: '/profiles/second' }
    for (const kind of ['agent', 'shell'] as const) {
      const value = record({ kind, ...(kind === 'agent' ? { agent: { agentId: 'claude' as const, launchMode: 'new' as const } } : {}) })
      const launch = LaunchPlanner.plan(value, { platform: 'linux', environment: { CLAUDE_CONFIG_DIR: '/main', JAMAT_OLD: 'no' },
        accountEnv, agentArgs: [] })
      expect(launch.env.CLAUDE_CONFIG_DIR).toBe('/profiles/second')
      expect(launch.env.JAMAT_OLD).toBeUndefined()
    }
  })

  it('prepends the SVN shim only for an SVN worktree agent', () => {
    const state = mkdtempSync(join(tmpdir(), 'jamat-shim-env-'))
    try {
      const source = record({ kind: 'agent', agent: { agentId: 'claude', nativeSessionId: 'n1', launchMode: 'new' },
        worktree: { kind: 'svn', repositoryRoot: 'C:/owner', worktreePath: 'C:/owner/.worktrees/tree', branch: 'url', baseCommit: 'r1' } })
      const options = { platform: 'win32' as const, environment: environmentConst, localStateDir: state,
        tools: { node: () => ({ ok: true as const, command: process.execPath }), resolve: () => ({ ok: true as const, command: 'C:/svn tools/svn.exe', prefixArgs: [], env: {} }) } }
      const launch = LaunchPlanner.plan(source, options)
      expect(launch.env.PATH.split(';')[0]).toBe(join(state, 'svn-shim'))
      expect(launch.env.JAMAT_V3_REAL_SVN).toBe('C:/svn tools/svn.exe')
      expect(launch.env.JAMAT_V3_SVN_SHIM_WORKTREE).toBe('C:/owner/.worktrees/tree')
      expect(LaunchPlanner.plan({ ...source, worktree: undefined }, options).env.JAMAT_V3_REAL_SVN).toBeUndefined()
      const child = LaunchPlanner.plan({ ...source, worktree: undefined }, { ...options, svnShimWorktree: 'C:/owner/.worktrees/parent' })
      expect(child.env.JAMAT_V3_REAL_SVN).toBe('C:/svn tools/svn.exe')
      expect(child.env.JAMAT_V3_SVN_SHIM_WORKTREE).toBe('C:/owner/.worktrees/parent')
    } finally { rmSync(state, { recursive: true, force: true }) }
  })

  describe('the environment of an agent task', () => {
    it('shares the session rule: filtered environment, worktree and account variables, the task id and the controller', () => {
      const env = LaunchPlanner.taskEnvironmentOf('task-1', { platform: 'linux',
        environment: { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/main', JAMAT_OLD: 'no', JAMAT_V3_CONFIG_DIR: '/private' },
        worktreeVariables: { pnpm_config_store_dir: '/store' }, accountEnv: { CLAUDE_CONFIG_DIR: '/profiles/second' },
        controller: { configIdentity: 'cfg', channel: 'development' } })
      expect(env).toEqual({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/profiles/second', pnpm_config_store_dir: '/store',
        JAMAT_V3_SESSION_ID: 'task-1', JAMAT_V3_SESSION_CONTROLLER: 'cfg', JAMAT_V3_SESSION_CHANNEL: 'development' })
      const value = record({ sessionId: 'task-1', kind: 'agent', agent: { agentId: 'claude', launchMode: 'new' } })
      expect(LaunchPlanner.plan(value, { platform: 'linux', agentArgs: [],
        environment: { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/main', JAMAT_OLD: 'no', JAMAT_V3_CONFIG_DIR: '/private' },
        worktreeVariables: { pnpm_config_store_dir: '/store' }, accountEnv: { CLAUDE_CONFIG_DIR: '/profiles/second' },
        controller: { configIdentity: 'cfg', channel: 'development' } }).env).toEqual(env)
    })

    it('puts the SVN shim first on PATH inside an SVN worktree, with the task id as JAMAT_V3_SESSION_ID', () => {
      const state = mkdtempSync(join(tmpdir(), 'jamat-task-shim-'))
      try {
        const tools = { node: () => ({ ok: true as const, command: process.execPath }), resolve: () => ({ ok: true as const, command: 'C:/svn tools/svn.exe', prefixArgs: [], env: {} }) }
        const env = LaunchPlanner.taskEnvironmentOf('task-2', { platform: 'win32', environment: environmentConst, localStateDir: state, tools,
          svnShimWorktree: 'C:/owner/.worktrees/tree' })
        expect(env.PATH.split(';')[0]).toBe(join(state, 'svn-shim'))
        expect(env.JAMAT_V3_REAL_SVN).toBe('C:/svn tools/svn.exe')
        expect(env.JAMAT_V3_SVN_SHIM_WORKTREE).toBe('C:/owner/.worktrees/tree')
        expect(env.JAMAT_V3_SESSION_ID).toBe('task-2')
        expect(LaunchPlanner.taskEnvironmentOf('task-3', { platform: 'win32', environment: environmentConst, localStateDir: state, tools }).JAMAT_V3_REAL_SVN)
          .toBeUndefined()
      } finally { rmSync(state, { recursive: true, force: true }) }
    })
  })

  // Claude's auto mode blocked the line of a resume handoff: the worker had no rule for Jamat's own CLI (UA1-J14R-2).
  it('allows a Claude worktree worker exactly the CLI lines its handoffs give, and nobody else', () => {
    const state = mkdtempSync(join(tmpdir(), 'jamat-worker-rights-'))
    try {
      const worker = record({ kind: 'agent', agent: { agentId: 'claude', nativeSessionId: 'n1', launchMode: 'new' },
        worktree: { kind: 'svn', repositoryRoot: 'D:/owner', worktreePath: 'D:/owner/.worktrees/tree', branch: 'url', baseCommit: 'r1' } })
      const lines = ["'node' '/cli.cjs' 'sessions' 'worktree' '--self'", "'node' '/cli.cjs' 'commit' 'propose' '--self' '--message-file'"]
      const options = { platform: 'linux' as const, environment: environmentConst, localStateDir: state, workerCli: lines,
        tools: { node: () => ({ ok: true as const, command: process.execPath }), resolve: () => ({ ok: true as const, command: '/usr/bin/svn', prefixArgs: [], env: {} }) } }
      expect(LaunchPlanner.plan(worker, options).args).toEqual(['--allowedTools', `Bash(${lines[0]}:*)`, `Bash(${lines[1]}:*)`, '--resume', 'n1'])
      expect(LaunchPlanner.plan({ ...worker, agent: { ...worker.agent!, permission: 'merger' } }, { ...options, jamatCli: 'node "/w.mjs"' }).args)
        .not.toContain(`Bash(${lines[0]}:*)`)
      expect(LaunchPlanner.plan({ ...worker, agent: { agentId: 'codex', nativeSessionId: 'n1', launchMode: 'new' } }, options).args).not.toContain('--allowedTools')
      expect(LaunchPlanner.plan({ ...worker, worktree: undefined }, options).args).toEqual(['--resume', 'n1'])
    } finally { rmSync(state, { recursive: true, force: true }) }
  })

  // A node child of the worker's shell tool outlived the worker's stop and held the worktree (UA1-J14-7).
  it('stops the descendants of a worktree session and of a script run, never of another session', () => {
    const worktree = { kind: 'svn' as const, repositoryRoot: 'D:/owner', worktreePath: 'D:/owner/.worktrees/tree', branch: 'url', baseCommit: 'r1' }
    const agent = record({ kind: 'agent', agent: { agentId: 'codex', launchMode: 'new' } })
    const options = { platform: 'linux' as const, environment: environmentConst, agentArgs: [] }
    const state = mkdtempSync(join(tmpdir(), 'jamat-descendants-'))
    try {
      const tools = { node: () => ({ ok: true as const, command: process.execPath }), resolve: () => ({ ok: true as const, command: '/usr/bin/svn', prefixArgs: [], env: {} }) }
      expect(LaunchPlanner.plan({ ...agent, worktree }, { ...options, localStateDir: state, tools }).stopDescendants).toBe(true)
    } finally { rmSync(state, { recursive: true, force: true }) }
    expect(LaunchPlanner.plan({ ...agent, worktree: { ...worktree, kind: 'git' } }, options).stopDescendants).toBe(true)
    expect(LaunchPlanner.plan(agent, options).stopDescendants).toBeUndefined()
    expect(LaunchPlanner.plan(record(), options).stopDescendants).toBeUndefined()
    expect(LaunchPlanner.plan(record({ commands: [{ command: 'install', cwd: 'D:\\work' }],
      scriptOf: { sessionId: 'parent', phase: 'before', scriptId: 'setup', name: 'setup' } }), options).stopDescendants).toBe(true)
  })

  it('runs a shell through the platform shell', () => {
    expect(plan(record(), 'win32').command).toBe('C:\\Windows\\system32\\cmd.exe')
    expect(plan(record(), 'win32').args).toEqual([])
    expect(plan(record(), 'linux').command).toBe('/bin/zsh')
  })

  it('leaves remote Codex permission overrides to the bridge server while retaining model and prompt', () => {
    const launch = LaunchPlanner.plan(record({kind: 'agent', agent: {agentId: 'codex', launchMode: 'fork'}}), {
      platform: 'linux', yolo: true, model: 'model-one', effort: 'high',
      agentArgs: ['fork', 'parent-id', 'the prompt'], codexBridge: (native, args) => {
        expect(args).toEqual(['-m', 'model-one', '-c', 'model_reasoning_effort="high"', 'fork', 'parent-id', 'the prompt'])
        return native
      },
    })
    expect(launch.args).not.toContain('--dangerously-bypass-approvals-and-sandbox')
  })

  it('exports the session and its controller after removing inherited Jamat variables', () => {
    for (const value of [record(), record({ kind: 'agent', agent: { agentId: 'codex', launchMode: 'new' } })]) {
      const launch = LaunchPlanner.plan(value, {
        agentArgs: [],
        environment: { PATH: 'x', JAMAT_CONFIG_DIR: 'old', JAMAT_V3_SESSION_ID: 'parent' },
        controller: { configIdentity: 'cfg-1', channel: 'development' },
      })
      expect(launch.env).toEqual({
        PATH: 'x', JAMAT_V3_SESSION_ID: 's1',
        JAMAT_V3_SESSION_CONTROLLER: 'cfg-1', JAMAT_V3_SESSION_CHANNEL: 'development',
      })
    }
  })

  // The client's own inherited `pnpm_config_*` is dropped as dev runtime; the worktree's is not.
  it('hands every launch the variables of its worktree after the inherited ones are filtered', () => {
    const scripted = record({ commands: [{ cwd: 'D:\\work', command: 'pnpm install' }] })
    const claude = record({ kind: 'agent', agent: { agentId: 'claude', launchMode: 'new' } })
    for (const value of [record(), scripted, claude]) {
      const launch = LaunchPlanner.plan(value, {
        agentArgs: [],
        environment: { PATH: 'x', pnpm_config_enable_global_virtual_store: 'false', PNPM_CONFIG_OTHER: '1' },
        worktreeVariables: { pnpm_config_enable_global_virtual_store: 'true' },
      })
      expect(launch.env).toEqual({
        PATH: 'x', pnpm_config_enable_global_virtual_store: 'true', JAMAT_V3_SESSION_ID: 's1',
      })
    }
  })

  it('hands no shell, agent or scripted shell the agent session the client was started from', () => {
    const scripted = record({ commands: [{ cwd: 'D:\\work', command: 'pnpm install' }] })
    const claude = record({ kind: 'agent', agent: { agentId: 'claude', launchMode: 'new' } })
    for (const value of [record(), scripted, claude]) {
      const launch = LaunchPlanner.plan(value, {
        agentArgs: [],
        environment: {
          PATH: 'x', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1',
          CODEX_THREAD_ID: 't', NO_COLOR: '1', GIT_AUTHOR_NAME: 'bot', JAMAT_V3_SESSION_ID: 'parent',
        },
        controller: { configIdentity: 'cfg-1', channel: 'development' },
      })
      expect(launch.env).toEqual({
        PATH: 'x', ANTHROPIC_API_KEY: 'k', JAMAT_V3_SESSION_ID: 's1',
        JAMAT_V3_SESSION_CONTROLLER: 'cfg-1', JAMAT_V3_SESSION_CHANNEL: 'development',
      })
    }
  })

  it('forwards JAMAT_V3_LOCAL_STATE_DIR beside the controller on a private-state instance and omits it otherwise (D13)', () => {
    const privateEnv: NodeJS.ProcessEnv = {
      ...environmentConst,
      JAMAT_V3_LOCAL_STATE_DIR: 'D:\\isolated-state',
      JAMAT_V3_CONFIG_DIR: 'D:\\isolated-config',
    }
    const withController = LaunchPlanner.plan(record(), {
      platform: 'win32',
      environment: privateEnv,
      controller: { configIdentity: 'cfg-1', channel: 'development' },
    })
    expect(withController.env.JAMAT_V3_LOCAL_STATE_DIR).toBe('D:\\isolated-state')
    expect(withController.env.JAMAT_V3_SESSION_CONTROLLER).toBe('cfg-1')
    expect(withController.env.JAMAT_V3_SESSION_CHANNEL).toBe('development')
    expect(withController.env.JAMAT_V3_CONFIG_DIR).toBeUndefined()

    const withoutController = LaunchPlanner.plan(record(), { platform: 'win32', environment: privateEnv })
    expect(withoutController.env.JAMAT_V3_LOCAL_STATE_DIR).toBeUndefined()

    const defaultInstance = LaunchPlanner.plan(record(), {
      platform: 'win32',
      environment: environmentConst,
      controller: { configIdentity: 'cfg-1', channel: 'development' },
    })
    expect(defaultInstance.env.JAMAT_V3_LOCAL_STATE_DIR).toBeUndefined()
  })

  it('falls back to a shell that exists when the environment names none', () => {
    expect(LaunchPlanner.plan(record(), { platform: 'win32', environment: {} }).command)
      .toBe('cmd.exe')
    expect(LaunchPlanner.plan(record(), { platform: 'darwin', environment: {} }).command)
      .toBe('/bin/bash')
  })

  it('scripts a shell that carries commands, one guarded cd per step, on both platforms', () => {
    const setup = record({
      directory: { mode: 'adHoc', path: 'Q:\\apps\\one\\.worktrees\\fix' },
      commands: [
        { command: 'pnpm install', cwd: 'Q:\\apps\\one\\.worktrees\\fix' },
        { command: 'uv sync', cwd: 'Q:\\apps\\one\\.worktrees\\fix\\api service' },
      ],
    })
    const windows = plan(setup, 'win32')
    expect(windows.command).toBe('C:\\Windows\\system32\\cmd.exe')
    expect(windows.args).toEqual(['/d', '/q', '/c',
      'cd /d Q:\\apps\\one\\.worktrees\\fix || exit /b & pnpm install || exit /b'
      + ' & cd /d Q:\\apps\\one\\.worktrees\\fix\\api service || exit /b & uv sync || exit /b'])
    const posix = plan(setup, 'linux')
    expect(posix.args).toEqual(['-c',
      "cd 'Q:\\apps\\one\\.worktrees\\fix' || exit $?; pnpm install || exit $?"
      + "; cd 'Q:\\apps\\one\\.worktrees\\fix\\api service' || exit $?; uv sync || exit $?"])
  })

  /*
   * The defect this shape exists for. `&&` and `||` have equal precedence and associate to the left,
   * so a chain glued with `&&` hands a LATER step's operator the fate of an EARLIER one: the second
   * step's `|| true` used to cover the whole line, and a failed `pnpm install` exited 0. Measured on
   * real dash and on real cmd.exe as exit 0 with the tolerated branch taken.
   *
   * The guard after each command is what the glue can no longer be reached across. Whether it really
   * cannot is proved by the two EXECUTES tests at the end of this file, not by this one.
   */
  it('gives every step its own guard, so a later step cannot tolerate an earlier failure', () => {
    const setup = record({
      directory: { mode: 'adHoc', path: '/wt' },
      commands: [
        { command: 'pnpm install', cwd: '/wt' },
        { command: 'pnpm patch-apply || true', cwd: '/wt' },
      ],
    })
    expect(plan(setup, 'linux').args[1]).toBe(
      "cd '/wt' || exit $?; pnpm install || exit $?"
      + "; cd '/wt' || exit $?; pnpm patch-apply || true || exit $?")
    expect(plan(setup, 'win32').args[3]).toBe(
      'cd /d /wt || exit /b & pnpm install || exit /b'
      + ' & cd /d /wt || exit /b & pnpm patch-apply || true || exit /b')
  })

  /*
   * `$SHELL` is the user's LOGIN shell. It is the right answer for the terminal a person types in and
   * the wrong one for a line this class wrote: fish refuses it outright (`$? is not the exit status`,
   * exit 127, nothing of the install runs) and the old `/bin/bash` fallback is absent on Alpine, which
   * answers 127 too. Both measured in containers. `/bin/sh` is the one POSIX guarantees.
   */
  it('runs a scripted POSIX line under /bin/sh and an interactive one under the login shell', () => {
    const setup = record({
      directory: { mode: 'adHoc', path: '/wt' },
      commands: [{ command: 'pnpm install', cwd: '/wt' }],
    })
    expect(plan(setup, 'linux').command).toBe('/bin/sh')
    expect(LaunchPlanner.plan(setup, { platform: 'linux', environment: {} }).command).toBe('/bin/sh')
    expect(plan(record(), 'linux').command).toBe('/bin/zsh')
  })

  // A setup record carries no worktree field on purpose: cwdOf must not overwrite the directory the
  // first step installs in.
  it('starts a scripted shell in the directory its record names', () => {
    const setup = record({
      directory: { mode: 'adHoc', path: 'Q:\\wt\\api' },
      commands: [{ command: 'uv sync', cwd: 'Q:\\wt\\api' }],
    })
    expect(plan(setup, 'win32').cwd).toBe('Q:\\wt\\api')
    expect(LaunchPlanner.cwdOf(setup)).toBe('Q:\\wt\\api')
  })

  /*
   * No record the store accepts can arrive here saying this: `commandsProblem` refuses an empty list
   * on the way in and on the way out. The guard is the other half of that agreement rather than a
   * blessing of the shape - scripting an empty list would be a shell that exits 0 having installed
   * nothing, which is the one outcome worse than an interactive one.
   */
  it('never scripts a command list with nothing in it', () => {
    const empty = record({ commands: [], scriptOf: { sessionId: 'p1', phase: 'before', scriptId: 'setup', name: 'setup' } })
    expect(plan(empty, 'win32').args).toEqual([])
    expect(plan(empty, 'linux').args).toEqual([])
    expect(plan(empty, 'linux').command).toBe('/bin/zsh')
  })

  it('ignores commands on an agent record', () => {
    const agent = record({
      kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'resume', nativeSessionId: 'n1' },
      commands: [{ command: 'pnpm install', cwd: 'Q:\\wt' }],
    })
    expect(plan(agent, 'linux').command).toBe('claude')
    expect(plan(agent, 'linux').args).toEqual(['--resume', 'n1'])
  })

  // Inside double quotes a POSIX shell still evaluates $(...) and backticks, so a project living in a
  // directory named one of those would execute it on the way to cd. Single quotes close that.
  it('hands a POSIX directory to cd as literal text, however it is named', () => {
    const substitution = '/home/x$(whoami)`id`/wt'
    expect(plan(record({
      directory: { mode: 'adHoc', path: substitution },
      commands: [{ command: 'pnpm install', cwd: substitution }],
    }), 'linux').args[1])
      .toBe("cd '/home/x$(whoami)`id`/wt' || exit $?; pnpm install || exit $?")

    const quotes = `/home/o'brien/a"b/wt`
    expect(plan(record({
      directory: { mode: 'adHoc', path: quotes },
      commands: [{ command: 'pnpm install', cwd: quotes }],
    }), 'linux').args[1])
      .toBe(`cd '/home/o'\\''brien/a"b/wt' || exit $?; pnpm install || exit $?`)
  })

  // The other half of the asymmetry: the command is the user's own text from .worktree.json and is
  // meant to be read as shell, so it is never escaped on either platform - its own && included.
  it('leaves the command as shell text while the directory is escaped', () => {
    expect(plan(record({
      directory: { mode: 'adHoc', path: '/wt' },
      commands: [{ command: 'pnpm install --store "$PNPM_HOME"', cwd: '/wt' }],
    }), 'linux').args[1])
      .toBe(`cd '/wt' || exit $?; pnpm install --store "$PNPM_HOME" || exit $?`)

    expect(plan(record({
      directory: { mode: 'adHoc', path: 'Q:\\wt' },
      commands: [{ command: 'pnpm i --store %PNPM_HOME% && pnpm build', cwd: 'Q:\\wt' }],
    }), 'win32').args[3])
      .toBe('cd /d Q:\\wt || exit /b & pnpm i --store %PNPM_HOME% && pnpm build || exit /b')
  })

  /*
   * The win32 directory is NOT quoted, and it cannot be: node-pty writes the command line by the
   * MSVCRT convention, so an inner `"` reaches cmd.exe as `\"`, cmd strips only the outermost pair
   * and cd is handed a literal backslash-quote. Measured through the Host's own node-pty: the quoted
   * form exits 1 before any step runs. Unquoted, cd /d takes the rest of the line - spaces and all -
   * and the caret is what stops cmd acting on the rest.
   */
  it('escapes a win32 directory with carets instead of quoting it', () => {
    const win32Cwd = (cwd: string): string =>
      plan(record({
        directory: { mode: 'adHoc', path: cwd },
        commands: [{ command: 'pnpm install', cwd }],
      }), 'win32').args[3]

    expect(win32Cwd('Q:\\apps\\api service\\wt'))
      .toBe('cd /d Q:\\apps\\api service\\wt || exit /b & pnpm install || exit /b')
    // Unescaped, cmd would split the line at the & and run `D\wt` as a command of its own.
    expect(win32Cwd('Q:\\R&D\\wt')).toBe('cd /d Q:\\R^&D\\wt || exit /b & pnpm install || exit /b')
    expect(win32Cwd('Q:\\ca^ret\\wt'))
      .toBe('cd /d Q:\\ca^^ret\\wt || exit /b & pnpm install || exit /b')
    expect(win32Cwd('Q:\\pa(re)n\\wt'))
      .toBe('cd /d Q:\\pa^(re^)n\\wt || exit /b & pnpm install || exit /b')
    expect(win32Cwd('Q:\\R&D\\a^b\\(c)\\wt'))
      .toBe('cd /d Q:\\R^&D\\a^^b\\^(c^)\\wt || exit /b & pnpm install || exit /b')
  })

  // The one thing no escape reaches: cmd expands %VAR% before it processes carets. The path goes
  // through as written, the expansion names a directory that is not there, cd /d fails and the
  // session exits non-zero, which is the visible failure every setup error already takes.
  it('hands a percent sign in a directory to the shell unchanged', () => {
    const odd = record({
      directory: { mode: 'adHoc', path: 'Q:\\build%TEMP%\\wt' },
      commands: [{ command: 'pnpm install', cwd: 'Q:\\build%TEMP%\\wt' }],
    })
    expect(plan(odd, 'win32').args[3])
      .toBe('cd /d Q:\\build%TEMP%\\wt || exit /b & pnpm install || exit /b')
  })

  // The agents install as .cmd shims on Windows, which no spawn can execute directly.
  it('wraps an agent in ComSpec on win32 and spawns it directly everywhere else', () => {
    const agent = record({
      kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'resume', nativeSessionId: 'n1' },
    })
    const wrapped = plan(agent, 'win32')
    expect(wrapped.command).toBe('C:\\Windows\\system32\\cmd.exe')
    expect(wrapped.args).toEqual(['/d', '/q', '/c', 'claude', '--resume', 'n1'])
    const direct = plan(agent, 'linux')
    expect(direct.command).toBe('claude')
    expect(direct.args).toEqual(['--resume', 'n1'])
  })

  it('takes the args a create asked for, and the resume shape when none are given', () => {
    const agent = record({
      kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'resume', nativeSessionId: 'n1' },
    })
    expect(plan(agent, 'linux', ['--session-id', 'n1']).args).toEqual(['--session-id', 'n1'])
    expect(plan(agent, 'linux').args).toEqual(['--resume', 'n1'])
  })

  describe('yolo', () => {
    const modesConst = ['new', 'continue', 'resume', 'fork'] as const

    function agentRecord(agentId: 'claude' | 'codex', cwd = 'D:\\work'): SessionRecord {
      return record({
        kind: 'agent',
        directory: { mode: 'adHoc', path: cwd },
        agent: { agentId, launchMode: 'resume', nativeSessionId: 'n1' },
      })
    }

    function yoloPlan(value: SessionRecord, platform: NodeJS.Platform, agentArgs?: string[]) {
      return LaunchPlanner.plan(value, {
        platform,
        environment: environmentConst,
        agentArgs,
        yolo: true,
      })
    }

    function trustOf(cwd: string): string {
      return `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`
    }

    it('leaves every launch bit for bit as it is when nobody asked for it', () => {
      for (const agentId of ['claude', 'codex'] as const)
        for (const platform of ['win32', 'linux'] as const) {
          const value = agentRecord(agentId)
          expect(LaunchPlanner.plan(value, {
            platform,
            environment: environmentConst,
            yolo: false,
          })).toEqual(plan(value, platform))
        }
    })

    it('puts the flags ahead of every mode, on both platforms, and keeps the prompt last', () => {
      for (const agentId of ['claude', 'codex'] as const) {
        const prefix = agentId === 'claude'
          ? ['--dangerously-skip-permissions']
          : ['--dangerously-bypass-approvals-and-sandbox', '-c', trustOf('D:\\work')]
        for (const mode of modesConst) {
          const modeArgs = AgentPresets.createArgs(
            { agentId, mode, nativeSessionId: 'n1', forkParentId: 'p1', initialPrompt: 'hello' },
            'n1',
          )
          const value = agentRecord(agentId)
          expect(yoloPlan(value, 'linux', modeArgs).args).toEqual([...prefix, ...modeArgs])
          expect(yoloPlan(value, 'win32', modeArgs).args)
            .toEqual(['/d', '/q', '/c', agentId, ...prefix, ...modeArgs])
          expect(yoloPlan(value, 'linux', modeArgs).args.at(-1)).toBe('hello')
        }
      }
    })

    // Both are Codex subcommands, and a root option written after one is not a root option.
    it('keeps the Codex flags in front of its resume and fork subcommands', () => {
      for (const modeArgs of [['resume', 'n1'], ['fork', 'p1'], ['resume', '--last']]) {
        const args = yoloPlan(agentRecord('codex'), 'linux', modeArgs).args
        expect(args.indexOf('--dangerously-bypass-approvals-and-sandbox'))
          .toBeLessThan(args.indexOf(modeArgs[0]))
        expect(args.indexOf('-c')).toBeLessThan(args.indexOf(modeArgs[0]))
      }
    })

    it('trusts the directory the session actually runs in, worktree included', () => {
      const worktree = record({
        kind: 'agent',
        agent: { agentId: 'codex', launchMode: 'resume', nativeSessionId: 'n1' },
        directory: { mode: 'project', categoryId: 'c1', projectPath: 'Q:\\apps\\one' },
        worktree: {
          worktreePath: 'Q:\\apps\\one\\.worktrees\\fix',
          branch: 'jamat/fix',
          baseCommit: 'abc123',
          repositoryRoot: 'Q:\\apps\\one',
        },
      })
      expect(yoloPlan(worktree, 'linux').args)
        .toContain(trustOf('Q:\\apps\\one\\.worktrees\\fix'))
    })

    /*
     * `JSON.stringify` is the TOML basic-string escape as well as the JSON one, which is the whole
     * reason the override is built with it. A backslash and a quote are what a Windows path and a
     * hostile directory name bring; a dot is what broke the dotted `-c` form this replaced.
     */
    it('escapes a directory that would otherwise end the TOML string', () => {
      const cases = [
        ['D:\\a b\\c', 'projects={"D:\\\\a b\\\\c"={trust_level="trusted"}}'],
        ["D:\\it's\\x", 'projects={"D:\\\\it\'s\\\\x"={trust_level="trusted"}}'],
        ['D:\\a.b.c\\x', 'projects={"D:\\\\a.b.c\\\\x"={trust_level="trusted"}}'],
        ['D:\\say "hi"', 'projects={"D:\\\\say \\"hi\\""={trust_level="trusted"}}'],
      ] as const
      for (const [cwd, expected] of cases)
        expect(yoloPlan(agentRecord('codex', cwd), 'win32').args).toContain(expected)
    })

    it('never reaches a shell, scripted or interactive', () => {
      const interactive = record()
      const scripted = record({
        commands: [{ command: 'pnpm install', cwd: 'D:\\work' }],
      })
      for (const value of [interactive, scripted])
        for (const platform of ['win32', 'linux'] as const)
          expect(yoloPlan(value, platform)).toEqual(plan(value, platform))
    })

    it('starts the SVN resolver in accept-edits mode and never with YOLO, on create and on replay', () => {
      const resolver = record({
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'fork', nativeSessionId: 'r1', forkParentId: 'p1', initialPrompt: 'resolve', oneShot: true, permission: 'accept-edits' },
      })
      const agentArgs = AgentPresets.replayArgs(resolver.agent!)
      expect(agentArgs).toEqual(['--disallowedTools', 'Bash', '--permission-mode', 'acceptEdits', '-p', '--resume', 'p1', '--fork-session', '--session-id', 'r1', 'resolve'])
      for (const platform of ['win32', 'linux'] as const) {
        const args = yoloPlan(resolver, platform, agentArgs).args
        expect(args).not.toContain('--dangerously-skip-permissions')
        expect(args).toEqual(plan(resolver, platform, agentArgs).args)
      }
      expect(() => AgentPresets.replayArgs({ agentId: 'codex', launchMode: 'new', permission: 'accept-edits' })).toThrow(/Codex has no edits-only/)
    })

    it('passes --add-dir in front of Claude permission flags so print-mode resolvers and mergers can read their briefs', () => {
      const resolver = record({
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'fork', nativeSessionId: 'r1', forkParentId: 'p1', initialPrompt: 'resolve', oneShot: true, permission: 'accept-edits' },
      })
      const agentArgs = AgentPresets.replayArgs(resolver.agent!)
      const briefDir = 'C:\\state\\script-logs\\p1'
      for (const platform of ['win32', 'linux'] as const) {
        const planned = LaunchPlanner.plan(resolver, { platform, environment: environmentConst, agentArgs, claudeAddDirs: [briefDir] })
        const expected = ['--add-dir', briefDir, ...agentArgs]
        expect(planned.args).toEqual(platform === 'win32' ? ['/d', '/q', '/c', 'claude', ...expected] : expected)
      }
      expect(() => LaunchPlanner.plan(agentRecord('codex'), { platform: 'linux', environment: environmentConst, claudeAddDirs: [briefDir] }))
        .toThrow(/has no --add-dir flag/)
      const antigravity = record({ kind: 'agent', agent: { agentId: 'antigravity', launchMode: 'resume', nativeSessionId: 'n1' } })
      expect(() => LaunchPlanner.plan(antigravity, { platform: 'linux', environment: environmentConst, claudeAddDirs: [briefDir] }))
        .toThrow(/has no --add-dir flag/)
    })

    it('refuses an agent it has no policy for', () => {
      const unknown = record({
        kind: 'agent',
        agent: {
          agentId: 'gemini' as never,
          launchMode: 'resume',
          nativeSessionId: 'n1',
        },
      })
      expect(() => yoloPlan(unknown, 'linux', ['--resume', 'n1'])).toThrow('Unknown agent')
    })
  })

  it('resolves the working directory from the directory reference', () => {
    expect(plan(record({ directory: { mode: 'adHoc', path: 'D:\\work' } }), 'win32').cwd)
      .toBe('D:\\work')
    expect(plan(record({
      directory: { mode: 'project', categoryId: 'c1', projectPath: 'Q:\\apps\\one' },
    }), 'win32').cwd).toBe('Q:\\apps\\one')
    expect(plan(record({ directory: { mode: 'default' } }), 'win32').cwd).toBe(homedir())
  })

  it('runs an agent inside its worktree, not inside the project it was branched from', () => {
    const worktree = record({
      kind: 'agent',
      agent: { agentId: 'codex', launchMode: 'resume', nativeSessionId: 'n1' },
      directory: { mode: 'project', categoryId: 'c1', projectPath: 'Q:\\apps\\one' },
      worktree: {
        worktreePath: 'Q:\\apps\\one\\.worktrees\\fix',
        branch: 'jamat/fix',
        baseCommit: 'abc123',
        repositoryRoot: 'Q:\\apps\\one',
      },
    })
    expect(plan(worktree, 'linux').cwd).toBe('Q:\\apps\\one\\.worktrees\\fix')
    expect(LaunchPlanner.cwdOf(worktree)).toBe('Q:\\apps\\one\\.worktrees\\fix')
  })

  it('runs a session of a directory below its SVN owner at that place inside the worktree', () => {
    const below = record({
      directory: { mode: 'adHoc', path: join('Q:', 'apps', 'Group', 'Member', 'src') },
      worktree: {
        worktreePath: join('Q:', 'apps', 'Group', '.worktrees', '014-fix'),
        branch: 'file:///repository/Group',
        baseCommit: 'r41',
        repositoryRoot: join('Q:', 'apps', 'Group'),
        kind: 'svn',
        cwdSubpath: 'Member/src',
      },
    })
    expect(LaunchPlanner.cwdOf(below)).toBe(join('Q:', 'apps', 'Group', '.worktrees', '014-fix', 'Member', 'src'))
    expect(plan(below, 'linux').cwd).toBe(LaunchPlanner.cwdOf(below))
    expect(LaunchPlanner.worktreeCwdOf({ worktreePath: join('Q:', 'w') })).toBe(join('Q:', 'w'))
  })

  // A launch that slipped past the refusal fails in the gone directory rather than running in the
  // main copy, which is not where the conversation's work was.
  it('never answers the project directory for a session whose worktree was removed', () => {
    const retired = record({
      directory: { mode: 'project', categoryId: 'c1', projectPath: 'Q:\\apps\\one' },
      retiredWorktree: {
        worktreePath: 'Q:\\apps\\one\\.worktrees\\014-fix',
        kind: 'svn',
        revisions: ['https://svn.example.test/repos/app:r42'],
        removedAt: 5,
      },
    })
    expect(LaunchPlanner.cwdOf(retired)).toBe('Q:\\apps\\one\\.worktrees\\014-fix')
    expect(plan(retired, 'linux').cwd).toBe('Q:\\apps\\one\\.worktrees\\014-fix')
  })

  // A terminal opened inside V1 or V2 exports their variables, and the agent must inherit none.
  // The dev runtime is the second half of the same rule: a development client is started by
  // electron-vite under pnpm, and an agent that inherits THAT runs every Node tool with the build
  // tool's defaults - which is what broke `next build` in a Jamat terminal.
  it('hands over the environment except every JAMAT key and the dev runtime', () => {
    const env = plan(record(), 'win32').env
    expect(env.PATH).toBe('/usr/bin')
    expect(env.PNPM_HOME).toBe('C:\\pnpm')
    expect(Object.keys(env).filter((key) => key.startsWith('JAMAT'))).toEqual(['JAMAT_V3_SESSION_ID'])
    expect(env.JAMAT_V3_SESSION_ID).toBe('s1')
    expect(env.NODE_ENV).toBeUndefined()
    expect(env.NODE_PATH).toBeUndefined()
    expect(env.ELECTRON_RENDERER_URL).toBeUndefined()
    expect(env.npm_package_name).toBeUndefined()
    expect(env.INIT_CWD).toBeUndefined()
  })

  // The planner reads ComSpec and SHELL itself to pick the shell, so a filter that ate either would
  // answer with a session that cannot start at all.
  it('leaves the variables the planner itself reads alone', () => {
    expect(plan(record(), 'win32').command).toBe('C:\\Windows\\system32\\cmd.exe')
    expect(plan(record(), 'linux').command).toBe('/bin/zsh')
  })

  it('defaults to 120x30 and takes a size when it is given one', () => {
    const planned = plan(record(), 'win32')
    expect(planned.cols).toBe(120)
    expect(planned.rows).toBe(30)
    const sized = LaunchPlanner.plan(record(), { cols: 80, rows: 24, environment: environmentConst })
    expect({ cols: sized.cols, rows: sized.rows }).toEqual({ cols: 80, rows: 24 })
  })

  /*
   * The only tests in this file that RUN what plan() emits. Every other assertion here compares a
   * string to the escape the code applies, which is bit for bit how the win32 branch once shipped
   * completely dead - the defect was a layer below the string, and the green suite said nothing.
   *
   * One of the two runs on this machine and the other is skipped, so the branch this platform is not
   * on stays unproved BY THIS FILE, and the skip is the honest way of saying so.
   */
  it('throws on a kind, a directory or an agent session it cannot plan', () => {
    expect(() => plan(record({ kind: 'tmux' as SessionRecord['kind'] }), 'win32'))
      .toThrow(/Unknown session kind/)
    expect(() => plan(record({
      directory: { mode: 'elsewhere' } as unknown as SessionRecord['directory'],
    }), 'win32')).toThrow(/Unknown session directory/)
    expect(() => plan(record({ kind: 'agent' }), 'win32'))
      .toThrow(/agent session without an agent/)
  })

  describe('model', () => {
    const modesConst = ['new', 'continue', 'resume', 'fork'] as const

    function agentRecord(agentId: 'claude' | 'codex'): SessionRecord {
      return record({
        kind: 'agent',
        directory: { mode: 'adHoc', path: 'D:\\work' },
        agent: { agentId, launchMode: 'resume', nativeSessionId: 'n1' },
      })
    }

    function modelPlan(
      value: SessionRecord,
      platform: NodeJS.Platform,
      model?: string,
      agentArgs?: string[],
      yolo?: boolean,
    ) {
      return LaunchPlanner.plan(value, {
        platform,
        environment: environmentConst,
        agentArgs,
        model,
        yolo,
      })
    }

    it('leaves every launch bit for bit as it is when nobody named a model', () => {
      for (const agentId of ['claude', 'codex'] as const)
        for (const platform of ['win32', 'linux'] as const) {
          const value = agentRecord(agentId)
          expect(modelPlan(value, platform)).toEqual(plan(value, platform))
          expect(modelPlan(value, platform, undefined)).toEqual(plan(value, platform))
        }
    })

    it('names the model with the flag its own agent uses, on both platforms', () => {
      for (const [agentId, expected] of [
        ['claude', ['--model', 'claude-fable-5']],
        ['codex', ['-m', 'gpt-5.6-sol']],
      ] as const) {
        const value = agentRecord(agentId)
        expect(modelPlan(value, 'linux', expected[1]).args.slice(0, 2)).toEqual([...expected])
        expect(modelPlan(value, 'win32', expected[1]).args.slice(0, 6))
          .toEqual(['/d', '/q', '/c', agentId, ...expected])
      }
    })

    // The whole reason the front block exists: Codex reads `resume` and `fork` as subcommands, and a
    // root option after one of them is not a root option any more.
    it('puts the model ahead of every mode and keeps the prompt last', () => {
      for (const agentId of ['claude', 'codex'] as const) {
        const prefix = agentId === 'claude' ? ['--model', 'opus'] : ['-m', 'opus']
        for (const mode of modesConst) {
          const modeArgs = AgentPresets.createArgs(
            { agentId, mode, nativeSessionId: 'n1', forkParentId: 'p1', initialPrompt: 'hello' },
            'n1',
          )
          const value = agentRecord(agentId)
          expect(modelPlan(value, 'linux', 'opus', modeArgs).args)
            .toEqual([...prefix, ...modeArgs])
          expect(modelPlan(value, 'win32', 'opus', modeArgs).args)
            .toEqual(['/d', '/q', '/c', agentId, ...prefix, ...modeArgs])
          expect(modelPlan(value, 'linux', 'opus', modeArgs).args.at(-1)).toBe('hello')
        }
        const resumeArgs = AgentPresets.createArgs(
          { agentId, mode: 'resume', nativeSessionId: 'n1' },
          undefined,
        )
        const args = modelPlan(agentRecord(agentId), 'linux', 'opus', resumeArgs).args
        if (agentId === 'codex') expect(args.indexOf('-m')).toBeLessThan(args.indexOf('resume'))
      }
    })

    it('keeps yolo and the model together in front, yolo first', () => {
      const modeArgs = AgentPresets.createArgs(
        { agentId: 'codex', mode: 'fork', forkParentId: 'p1', initialPrompt: 'hello' },
        undefined,
      )
      const args = modelPlan(agentRecord('codex'), 'linux', 'gpt-5.5', modeArgs, true).args
      expect(args).toEqual([
        '--dangerously-bypass-approvals-and-sandbox',
        '-c', `projects={${JSON.stringify('D:\\work')}={trust_level="trusted"}}`,
        '-m', 'gpt-5.5',
        ...modeArgs,
      ])
      expect(args.at(-1)).toBe('hello')
    })

    it('refuses an agent it has no flag for rather than guessing one', () => {
      const unknown = record({
        kind: 'agent',
        agent: {
          agentId: 'gemini' as never,
          launchMode: 'resume',
          nativeSessionId: 'n1',
        },
      })
      expect(() => modelPlan(unknown, 'linux', 'x', ['--resume', 'n1'])).toThrow('Unknown agent')
    })

    // A model belongs to an agent. A setup shell that somehow received one must not grow a flag.
    it('ignores a model on a shell session', () => {
      expect(modelPlan(record(), 'linux', 'opus')).toEqual(plan(record(), 'linux'))
    })
  })

  describe('effort', () => {
    function agentRecord(agentId: 'claude' | 'codex'): SessionRecord {
      return record({
        kind: 'agent',
        directory: { mode: 'adHoc', path: 'D:\\work' },
        agent: { agentId, launchMode: 'resume', nativeSessionId: 'n1' },
      })
    }

    function effortPlan(
      value: SessionRecord,
      platform: NodeJS.Platform,
      effort?: string,
      agentArgs?: string[],
      model?: string,
      yolo?: boolean,
    ) {
      return LaunchPlanner.plan(value, {
        platform,
        environment: environmentConst,
        agentArgs,
        effort,
        model,
        yolo,
      })
    }

    it('leaves every launch bit for bit as it is when nobody named an effort', () => {
      for (const agentId of ['claude', 'codex'] as const)
        for (const platform of ['win32', 'linux'] as const) {
          const value = agentRecord(agentId)
          expect(effortPlan(value, platform)).toEqual(plan(value, platform))
          expect(effortPlan(value, platform, undefined)).toEqual(plan(value, platform))
        }
    })

    // Claude has a flag; Codex has only a config key, which is why the two shapes differ.
    it('names the effort the way its own agent takes one, on both platforms', () => {
      for (const [agentId, expected] of [
        ['claude', ['--effort', 'high']],
        ['codex', ['-c', 'model_reasoning_effort="high"']],
      ] as const) {
        const value = agentRecord(agentId)
        expect(effortPlan(value, 'linux', 'high').args.slice(0, 2)).toEqual([...expected])
        expect(effortPlan(value, 'win32', 'high').args.slice(0, 6))
          .toEqual(['/d', '/q', '/c', agentId, ...expected])
      }
    })

    it('keeps yolo, the model and the effort together in front, and the prompt last', () => {
      const modeArgs = AgentPresets.createArgs(
        { agentId: 'codex', mode: 'fork', forkParentId: 'p1', initialPrompt: 'hello' },
        undefined,
      )
      const args = effortPlan(
        agentRecord('codex'), 'linux', 'xhigh', modeArgs, 'gpt-5.5', true,
      ).args
      expect(args).toEqual([
        '--dangerously-bypass-approvals-and-sandbox',
        '-c', `projects={${JSON.stringify('D:\\work')}={trust_level="trusted"}}`,
        '-m', 'gpt-5.5',
        '-c', 'model_reasoning_effort="xhigh"',
        ...modeArgs,
      ])
      expect(args.at(-1)).toBe('hello')
      // Codex reads `fork` as a subcommand, so every root option has to sit before it.
      expect(args.lastIndexOf('-c')).toBeLessThan(args.indexOf('fork'))
    })

    it('carries an effort with no model, because the agent still has a default to think on', () => {
      expect(effortPlan(agentRecord('claude'), 'linux', 'max').args.slice(0, 2))
        .toEqual(['--effort', 'max'])
    })

    it('refuses an agent it has no flag for rather than guessing one', () => {
      const unknown = record({
        kind: 'agent',
        agent: { agentId: 'gemini' as never, launchMode: 'resume', nativeSessionId: 'n1' },
      })
      expect(() => effortPlan(unknown, 'linux', 'high', ['--resume', 'n1'])).toThrow('Unknown agent')
    })

    it('ignores an effort on a shell session', () => {
      expect(effortPlan(record(), 'linux', 'high')).toEqual(plan(record(), 'linux'))
    })
  })

  describe('the Claude settings file', () => {
    function agentRecord(agentId: 'claude' | 'codex'): SessionRecord {
      return record({
        kind: 'agent',
        directory: { mode: 'adHoc', path: 'D:\\work' },
        agent: { agentId, launchMode: 'resume', nativeSessionId: 'n1' },
      })
    }

    it('hands Claude the file in front of the mode args, on both platforms', () => {
      const value = agentRecord('claude')
      const settings = 'C:\\Users\\x y\\settings-1.json'
      expect(LaunchPlanner.plan(value, { platform: 'linux', environment: environmentConst, claudeSettingsFile: settings }).args)
        .toEqual(['--settings', settings, '--resume', 'n1'])
      expect(LaunchPlanner.plan(value, { platform: 'win32', environment: environmentConst, claudeSettingsFile: settings }).args)
        .toEqual(['/d', '/q', '/c', 'claude', '--settings', settings, '--resume', 'n1'])
    })

    it('leaves the launch as it is without one', () => {
      expect(LaunchPlanner.plan(agentRecord('claude'), { platform: 'linux', environment: environmentConst, claudeSettingsFile: undefined }))
        .toEqual(plan(agentRecord('claude'), 'linux'))
    })

    it('refuses to hand Codex a Claude settings file', () => {
      expect(() => LaunchPlanner.plan(agentRecord('codex'), { platform: 'linux', environment: environmentConst, claudeSettingsFile: 'x.json' }))
        .toThrow('Codex has no --settings flag')
    })
  })

  /** D13: the hand-off terminal of an agent task keeps the consumer's Jamat tools, and the token stays out of argv. */
  describe('the Jamat tools of a hand-off terminal', () => {
    const launchConst = { command: 'C:\\Jamat\\node.exe', args: ['jamat-mcp.cjs', '--task', 's1', '--tools', 'conflict_decide'],
      env: { ELECTRON_RUN_AS_NODE: '1', JAMAT_V3_LOCAL_STATE_DIR: 'D:/state', JAMAT_V3_TASK_TOKEN: 'secret-token' } }

    function agentRecord(agentId: 'claude' | 'codex' | 'antigravity'): SessionRecord {
      return record({ kind: 'agent', directory: { mode: 'adHoc', path: 'D:/work' }, agent: { agentId, launchMode: 'resume', nativeSessionId: 'n1' } })
    }

    it('names the MCP config file and allows the jamat tools for Claude, after its other front flags, with no token in the environment', () => {
      const planned = LaunchPlanner.plan(agentRecord('claude'), { platform: 'linux', environment: environmentConst, claudeSettingsFile: 'settings.json',
        taskTools: { launch: launchConst, configFile: 'D:/tasks/s1/terminal-mcp.json' } })
      expect(planned.args).toEqual(['--settings', 'settings.json', '--mcp-config', 'D:/tasks/s1/terminal-mcp.json', '--allowedTools', 'mcp__jamat__*',
        '--resume', 'n1'])
      expect(Object.values(planned.env)).not.toContain('secret-token')
      expect(JSON.parse(LaunchPlanner.claudeMcpConfigOf(launchConst))).toEqual({ mcpServers: { jamat: { type: 'stdio', ...launchConst } } })
    })

    it('hands Codex the token and the state directory by name only, and the app-server overrides forward exactly those', () => {
      const planned = LaunchPlanner.plan(agentRecord('codex'), { platform: 'linux', environment: environmentConst,
        taskTools: { launch: launchConst, configFile: null } })
      expect(planned.args).toEqual(['resume', 'n1'])
      expect(planned.env).toMatchObject({ JAMAT_V3_TASK_TOKEN: 'secret-token', JAMAT_V3_LOCAL_STATE_DIR: 'D:/state' })
      const overrides = LaunchPlanner.codexTaskToolOverridesOf(launchConst)
      expect(overrides).toEqual([
        'mcp_servers.jamat.command="C:\\\\Jamat\\\\node.exe"',
        'mcp_servers.jamat.args=["jamat-mcp.cjs","--task","s1","--tools","conflict_decide"]',
        'mcp_servers.jamat.env={"ELECTRON_RUN_AS_NODE"="1"}',
        'mcp_servers.jamat.env_vars=["JAMAT_V3_LOCAL_STATE_DIR","JAMAT_V3_TASK_TOKEN"]',
      ])
      expect(overrides.join(' ')).not.toContain('secret-token')
    })

    it('leaves every launch without the tools as it was, and never hands Antigravity any', () => {
      expect(LaunchPlanner.plan(agentRecord('claude'), { platform: 'linux', environment: environmentConst })).toEqual(plan(agentRecord('claude'), 'linux'))
      expect(() => LaunchPlanner.plan(agentRecord('antigravity'), { platform: 'linux', environment: environmentConst,
        taskTools: { launch: launchConst, configFile: null } })).toThrow('The Antigravity terminal loads no Jamat tools')
    })
  })

  /**
   * Measured on 2026-09-20 through the Host's own node-pty, against a Node process that printed its
   * `process.argv` back: an argument carrying a newline arrives WHOLE when the target is spawned
   * directly, and is cut at the first line feed when anything puts cmd.exe in front of it. Every
   * encoding was tried and none survives - CRLF cuts the same way, a lone CR is swallowed and
   * rejoins the two lines, a caret before the feed leaves the caret and drops the rest, and handing
   * the text over as an environment variable expanded on the line cuts at its first SPACE as well.
   * A `.cmd` shim spawned directly by its full path is the same cut, because the shim is itself run
   * by cmd.exe.
   *
   * So a multi-line prompt reaches an agent only when no cmd.exe stands between them, which is what
   * these tests are about.
   */
  describe('a prompt that spans lines', () => {
    const promptConst = 'You own one ticket.\nWork alone.\n\nTicket: nodejs/AppJamatV3#6'

    function promptRecord(agentId: 'claude' | 'codex'): SessionRecord {
      return record({
        kind: 'agent',
        agent: { agentId, launchMode: 'new', nativeSessionId: 'n1' },
      })
    }

    const hostConst = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
    const scriptConst = 'C:\\nvm4w\\nodejs\\codex.ps1'

    function promptPlan(
      agentId: 'claude' | 'codex',
      spanning: Win32SpanningLaunch | null,
      prompt = promptConst,
    ) {
      return LaunchPlanner.plan(promptRecord(agentId), {
        platform: 'win32',
        environment: environmentConst,
        agentArgs: AgentPresets.createArgs(
          { agentId, mode: 'new', nativeSessionId: 'n1', initialPrompt: prompt },
          'n1',
        ),
        spanningLaunch: () => spanning,
      })
    }

    it('spawns a win32 agent installed as an executable directly, so its prompt arrives whole', () => {
      const image: Win32SpanningLaunch = { kind: 'image', imagePath: 'C:\\Users\\u\\.local\\bin\\claude.exe' }
      const launch = promptPlan('claude', image)
      expect(launch.command).toBe('C:\\Users\\u\\.local\\bin\\claude.exe')
      expect(launch.args).toEqual(['--session-id', 'n1', promptConst])
    })

    /*
     * The other shape that keeps a newline, measured on 2026-09-21 the same way: npm and pnpm write
     * `<name>.ps1` beside every `<name>.cmd`, that script calls `node.exe` itself, and
     * `pwsh -NoProfile -File` on it delivered every test prompt whole - quotes, backslashes, CRLF
     * and non-ASCII included - because no cmd.exe is left in the chain.
     */
    it('starts a shim-installed agent through the PowerShell script its installer wrote', () => {
      const launch = promptPlan('codex', {
        kind: 'powershellScript', hostPath: hostConst, scriptPath: scriptConst,
      })
      expect(launch.command).toBe(hostConst)
      expect(launch.args.slice(0, 3)).toEqual(['-NoProfile', '-File', scriptConst])
      expect(launch.args.at(-1)).toBe(promptConst)
    })

    it('refuses a multi-line prompt it could only deliver through cmd.exe, instead of cutting it', () => {
      expect(() => promptPlan('codex', null)).toThrow(/newline/)
    })

    /*
     * PowerShell parses the arguments of a `-File` script itself, and `-name:value` is its own
     * syntax for a parameter and its value: measured, `-x:y` arrives as two arguments and `-x:`
     * arrives as none at all. A prompt of that shape is refused rather than taken apart.
     */
    it('refuses a prompt PowerShell would read as a parameter and its value', () => {
      const route: Win32SpanningLaunch = {
        kind: 'powershellScript', hostPath: hostConst, scriptPath: scriptConst,
      }
      expect(() => promptPlan('codex', route, '-fix: the thing\nand the other')).toThrow(/parameter/)
    })

    // The wrap is still the right launch for a shim; only an argument it would cut is refused.
    it('still wraps a shim-installed agent when nothing it launches spans lines', () => {
      const launch = LaunchPlanner.plan(promptRecord('codex'), {
        platform: 'win32',
        environment: environmentConst,
        agentArgs: ['one line'],
        spanningLaunch: () => null,
      })
      expect(launch.command).toBe('C:\\Windows\\system32\\cmd.exe')
      expect(launch.args).toEqual(['/d', '/q', '/c', 'codex', 'one line'])
    })

    /*
     * `SessionLifecycle` asks this before it writes a record, and the reconciler before it replays
     * one, so the gate answers with the rules the plan will use rather than with rules of its own.
     */
    describe('the gate in front of the plan', () => {
      function problem(prompt: string, spanning: Win32SpanningLaunch | null): string | null {
        return LaunchPlanner.argumentProblem('codex', prompt, {
          platform: 'win32',
          environment: environmentConst,
          spanningLaunch: () => spanning,
        })
      }

      const routeConst: Win32SpanningLaunch = {
        kind: 'powershellScript', hostPath: hostConst, scriptPath: scriptConst,
      }

      it('lets through a prompt the PowerShell script can carry', () => {
        expect(problem(promptConst, routeConst)).toBeNull()
      })

      it('names the parameter the PowerShell route would read the prompt as', () => {
        expect(problem('-fix: the thing\nand the other', routeConst)).toMatch(/parameter/)
      })

      it('names cmd.exe when the machine has no route at all', () => {
        expect(problem(promptConst, null)).toMatch(/newline/)
      })

      it('says nothing about a prompt that stays on one line', () => {
        expect(problem('one line', null)).toBeNull()
      })
    })

    // Nothing puts cmd.exe in the way off win32, so the same prompt needs no resolution at all.
    it('hands a multi-line prompt straight to the agent everywhere else', () => {
      const launch = LaunchPlanner.plan(promptRecord('claude'), {
        platform: 'linux',
        environment: environmentConst,
        agentArgs: ['--session-id', 'n1', promptConst],
      })
      expect(launch.command).toBe('claude')
      expect(launch.args.at(-1)).toBe(promptConst)
    })
  })

  describe('a direct-process run', () => {
    const tools: Pick<RunTools, 'resolve'> = {
      resolve: (tool) => tool === 'svn'
        ? { ok: true, command: 'C:\\svn\\svn.exe', prefixArgs: [], env: {} as Record<string, string> }
        : { ok: true, command: 'R:\\launcher\\node.exe', prefixArgs: ['R:\\cli\\jamat-v3.cjs'], env: { TOOL_ONLY: '1' } },
    }

    it('spawns the svn image from PATH with the given arguments and no cmd.exe', () => {
      const bin = mkdtempSync(join(tmpdir(), 'jamat-v3-planner-svn-'))
      try {
        writeFileSync(join(bin, 'svn.exe'), '')
        const environment = { ...environmentConst, PATH: bin, PATHEXT: '.EXE;.CMD' }
        const machine = new RunTools({ resourcesRoot: null, applicationRoot: bin, environment, platform: 'win32' })
        const launch = LaunchPlanner.plan(record({ process: { tool: 'svn', args: ['update', '-q', '--', '.'] } }), {
          platform: 'win32', environment, tools: machine, controller: { configIdentity: 'cfg-1', channel: 'development' },
        })
        expect(launch.command).toBe(join(bin, 'svn.exe'))
        expect(launch.args).toEqual(['update', '-q', '--', '.'])
        expect(launch.cwd).toBe('D:\\work')
        expect(launch.env).toMatchObject({ JAMAT_V3_SESSION_ID: 's1', JAMAT_V3_SESSION_CONTROLLER: 'cfg-1' })
        expect(JSON.stringify([launch.command, launch.args])).not.toContain('cmd.exe')
      } finally {
        rmSync(bin, { recursive: true, force: true })
      }
    })

    // cmd.exe would expand `%20` and split at `&`; with no shell the URL is one argv element as written.
    it('hands a URL with a percent escape and an ampersand over byte for byte', () => {
      const url = 'https://svn.example/repo/a%20b&c=1/trunk@307'
      const launch = LaunchPlanner.plan(record({ process: { tool: 'svn', args: ['checkout', '-q', '--', url, '.'] } }), {
        platform: 'win32', environment: environmentConst, tools,
      })
      expect(launch.args).toEqual(['checkout', '-q', '--', url, '.'])
    })

    it('puts the tool\'s own arguments first and adds its environment', () => {
      const launch = LaunchPlanner.plan(record({ process: { tool: 'jamat-cli', args: ['sessions', 'worktree-review', '--self'] } }), {
        platform: 'win32', environment: environmentConst, tools,
      })
      expect(launch.command).toBe('R:\\launcher\\node.exe')
      expect(launch.args).toEqual(['R:\\cli\\jamat-v3.cjs', 'sessions', 'worktree-review', '--self'])
      expect(launch.env).toMatchObject({ TOOL_ONLY: '1', JAMAT_V3_SESSION_ID: 's1' })
    })

    // The lifecycle refuses such a launch with the tool's reason before it plans one.
    it('throws rather than reaching for a shell when the tool cannot be resolved', () => {
      const run = record({ process: { tool: 'svn', args: ['update'] } })
      expect(() => LaunchPlanner.plan(run, {
        platform: 'win32', environment: environmentConst, tools: { resolve: () => ({ ok: false, detail: 'svn.exe was not found on PATH' }) },
      })).toThrow('svn.exe was not found on PATH')
      expect(() => LaunchPlanner.plan(run, { platform: 'win32', environment: environmentConst }))
        .toThrow('Session s1 runs a tool, and no run tools were given')
    })
  })

  describe('Antigravity launches', () => {
    it('maps antigravity to the agy executable on both platforms with model, effort and yolo flags', () => {
      const value = record({
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new' },
      })
      const modeArgs = AgentPresets.createArgs({ agentId: 'antigravity', mode: 'new', initialPrompt: 'hello' }, undefined)
      const win = LaunchPlanner.plan(value, {
        platform: 'win32',
        environment: environmentConst,
        agentArgs: modeArgs,
        yolo: true,
        model: 'gemini-3-pro',
        effort: 'high',
      })
      expect(win.command).toBe(environmentConst.ComSpec)
      expect(win.args).toEqual([
        '/d', '/q', '/c', 'agy', '--dangerously-skip-permissions', '--model', 'gemini-3-pro', '--effort', 'high', '-i', 'hello',
      ])
      const linux = LaunchPlanner.plan(value, {
        platform: 'linux',
        environment: environmentConst,
        agentArgs: modeArgs,
        yolo: true,
        model: 'gemini-3-pro',
        effort: 'high',
      })
      expect(linux.command).toBe('agy')
      expect(linux.args).toEqual([
        '--dangerously-skip-permissions', '--model', 'gemini-3-pro', '--effort', 'high', '-i', 'hello',
      ])
    })

    it('resolves spanning launch against the agy executable name on Windows', () => {
      const seen: string[] = []
      const value = record({
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new' },
      })
      const launch = LaunchPlanner.plan(value, {
        platform: 'win32',
        environment: environmentConst,
        agentArgs: ['-i', 'line 1\nline 2'],
        spanningLaunch: (command) => {
          seen.push(command)
          return { kind: 'image', imagePath: 'C:\\bin\\agy.exe' }
        },
      })
      expect(seen).toEqual(['agy'])
      expect(launch.command).toBe('C:\\bin\\agy.exe')
      expect(launch.args).toEqual(['-i', 'line 1\nline 2'])
    })

    it('never passes acp-only --gemini-dir or --app-data-dir flags to interactive agy helpers with writeRoot', () => {
      const value = record({
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new', writeRoot: 'D:\\wt' },
      })
      const modeArgs = AgentPresets.createArgs({ agentId: 'antigravity', mode: 'new', writeRoot: 'D:\\wt', initialPrompt: 'fix check' }, undefined)
      const launch = LaunchPlanner.plan(value, {
        platform: 'linux',
        environment: environmentConst,
        agentArgs: modeArgs,
        yolo: true,
        claudeSettingsFile: '/tmp/agy-settings.json',
      })
      expect(launch.command).toBe('agy')
      expect(launch.args).toEqual(['--dangerously-skip-permissions', '--settings', '/tmp/agy-settings.json', '-i', 'fix check'])
      expect(launch.args).not.toContain('--gemini-dir')
      expect(launch.args).not.toContain('--app-data-dir')
      expect(launch.env['JAMAT_V3_AGY_POLICY_FILE']).toBeUndefined()
      expect(launch.env['JAMAT_V3_WRITE_ROOT']).toBeUndefined()
    })

    it('runs Finish install scripts non-interactively with stdin closed and purge confirmation off (WS-ENV-02)', () => {
      const installRecord = record({
        commands: [{ command: 'pnpm install', cwd: 'D:\\work' }],
        scriptOf: { sessionId: 'parent', phase: 'after', scriptId: 'setup', name: 'setup' },
      })
      const win = LaunchPlanner.plan(installRecord, { platform: 'win32', environment: environmentConst })
      expect(win.args[3]).toContain('< NUL pnpm install')
      expect(win.env.CI).toBe('true')
      expect(win.env.pnpm_config_confirm_modules_purging).toBe('false')

      const posix = LaunchPlanner.plan(installRecord, { platform: 'linux', environment: environmentConst })
      expect(posix.args[1]).toMatch(/^exec <\/dev\/null; /)
      expect(posix.env.CI).toBe('true')
      expect(posix.env.pnpm_config_confirm_modules_purging).toBe('false')
    })
  })
})
