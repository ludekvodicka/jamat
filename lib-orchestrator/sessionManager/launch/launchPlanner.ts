import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { SvnShim } from './svnShim'
import { ErrnoCode } from '../../shared/errnoCode'
import { OrchestratorPaths } from '../../shared/orchestratorPaths'

import type { RuntimeChannel, RuntimeLaunchSpec } from '../../../app-host/app/wire/hostWire.js'
import type { JamatMcpLaunch } from '../../agentTasks/agentTaskDriver.types'
import { JamatTools } from '../../agentTasks/jamatTools'
import { ChildEnvironment } from '../../shared/childEnvironment'
import type {
  SessionDirectoryRef,
  SessionRecord,
  SessionRecordAgent,
  SessionRecordProcess,
  SessionRecordSetupCommand,
  SessionRecordWorktree,
} from '../records/sessionRecord.types'
import { AgentPresets } from './agentPresets'
import { PowerShellHost } from './powershellHost'
import type { RunTools } from './runTools'
import { WindowsCommand } from './windowsCommand'

/**
 * How a bare agent name can be started on Windows with no cmd.exe in front of it, which is the only
 * way an argument that spans lines survives. Either the name IS an executable image, or its shim has
 * the PowerShell script its installer wrote beside it and a host that runs it without rewriting its
 * arguments.
 */
export type Win32SpanningLaunch =
  | { kind: 'image'; imagePath: string }
  | { kind: 'powershellScript'; hostPath: string; scriptPath: string }

/** One of the two, never both and never neither: there is a launch, or there is the reason. */
type SpanningLaunchOutcome =
  | { launch: { command: string; args: string[] }; problem: null }
  | { launch: null; problem: string }

export interface LaunchPlanOptions {
  accountEnv?: Readonly<Record<string, string>>
  /**
   * What the worktree the launch runs in was set up with (`SessionRecordWorktree.setupVariables`).
   * Added after the inherited environment is filtered, which drops every `pnpm_config_` name the
   * client itself inherited, and before Jamat's own variables, which it can never replace.
   */
  worktreeVariables?: Readonly<Record<string, string>>
  /** The SVN worktree a child started inside its parent's worktree is confined to, as its parent is. */
  svnShimWorktree?: string
  localStateDir?: string
  codexBridge?: (native: RuntimeLaunchSpec, agentArgs: string[]) => RuntimeLaunchSpec
  controller?: { configIdentity: string; channel: RuntimeChannel }
  cols?: number
  rows?: number
  /**
   * What a create asked for. A reopen and a replayed create leave it out and get what the record can
   * still be resumed with, which is all that survives a client restart.
   */
  agentArgs?: string[]
  /**
   * Run this agent without being asked anything. Absent means gated, and that direction is the
   * point: a caller that forgets it gets today's launch, never a silent one with full rights.
   */
  yolo?: boolean
  /**
   * The model this launch starts on. Absent means no opinion: no flag is emitted at all and the
   * agent starts on its own default, which both of them have and a user may have set themselves.
   * `SessionLifecycle` is the only thing that decides it, and only for a launch that FOUNDS a
   * conversation.
   */
  model?: string
  /**
   * The reasoning level this launch starts on, under exactly the rule `model` follows: absent
   * emits nothing, and only a launch that FOUNDS a conversation is given one. Independent of
   * `model` - an effort with no model applies to whatever default the agent starts on.
   */
  effort?: string
  /**
   * Additional directories granted to Claude via `--add-dir` (for example the parent session's
   * script-logs brief directory under `--permission-mode acceptEdits`). Only Claude accepts this;
   * callers keep a flag after it before any positional prompt because `--add-dir` is variadic.
   */
  claudeAddDirs?: readonly string[]
  /**
   * A Claude `--settings` file, today the status line relay (`ClaudeStatusLine`). Absent emits
   * nothing; Codex has no such flag and is never handed one.
   */
  claudeSettingsFile?: string
  /** This client's own Jamat CLI line (`RunTools.agentCli`), which the rights of a reopened merger name. */
  jamatCli?: string
  /** The CLI lines a worktree worker's handoffs give (`WorkerHandoffs.linesOf`), which its launch allows. */
  workerCli?: readonly string[]
  /**
   * The Jamat tools the hand-off terminal of an agent task keeps (D13). Claude reads `configFile`
   * (`--mcp-config`, written by `SessionLifecycle`) and is allowed every `jamat` tool. Codex's
   * app-server gets the server as `mcp_servers.jamat` overrides (`CodexSessionFiles`) and the token
   * by name from this launch's environment, so it is in neither argv nor the launch file.
   */
  taskTools?: { launch: JamatMcpLaunch; configFile: string | null }
  /**
   * The two shapes this class decides - the win32 wrap and the stripped environment - are the whole
   * reason it exists, and both are read off the running process. They are injectable so a test can
   * assert either shape from either platform instead of asserting whatever it happens to run on.
   */
  platform?: NodeJS.Platform
  environment?: NodeJS.ProcessEnv
  /**
   * How a bare agent name can be started on this machine with no cmd.exe in front of it, injected
   * for the reason `platform` is: the answer is a property of what somebody installed, so a test has
   * to be able to state it rather than assert whatever this machine happens to have.
   */
  spanningLaunch?: (command: string) => Win32SpanningLaunch | null
  /** Where a direct-process record's tool is on this machine; a process record planned without it is a bug. */
  tools?: Pick<RunTools, 'resolve'> & Partial<Pick<RunTools, 'node'>>
}

/**
 * A session record turned into the complete launch AppHost spawns. The Host adds nothing of its own,
 * so everything the child will see is decided here.
 */
export class LaunchPlanner {
  static readonly sessionIdVariableConst = 'JAMAT_V3_SESSION_ID'
  static readonly sessionControllerVariableConst = 'JAMAT_V3_SESSION_CONTROLLER'
  static readonly sessionChannelVariableConst = 'JAMAT_V3_SESSION_CHANNEL'
  static readonly claudeMcpConfigFileNameConst = 'terminal-mcp.json'
  private static readonly defaultColsConst = 120
  private static readonly defaultRowsConst = 30
  /**
   * The scripted branch runs under `/bin/sh`, never under `$SHELL`. `$SHELL` is the user's LOGIN
   * shell, which is the right answer for the terminal a person types in and the wrong one for a line
   * this class wrote: `SHELL=/usr/bin/fish` refuses the line outright (`$? is not the exit status`,
   * exit 127, measured - nothing of the install runs), and the old `/bin/bash` fallback is missing
   * on Alpine, where it answers 127 as well. `/bin/sh` is what POSIX requires to exist, and the line
   * is written to nothing beyond it.
   */
  private static readonly posixScriptedShellConst = '/bin/sh'

  static plan(record: SessionRecord, options?: LaunchPlanOptions): RuntimeLaunchSpec {
    const platform = options?.platform ?? process.platform
    const environment = options?.environment ?? process.env
    const common = {
      // A worktree session's children stop with it like a script run's: a child of the worker's
      // shell tool or helper terminal that outlived it held the worktree its Finish removes (UA1-J14-7).
      ...(record.scriptOf === undefined && record.worktree === undefined && options?.svnShimWorktree === undefined
        ? {} : { stopDescendants: true as const }),
      cwd: LaunchPlanner.cwdOf(record),
      env: LaunchPlanner.environmentOf(record.sessionId, environment, options),
      cols: options?.cols ?? LaunchPlanner.defaultColsConst,
      rows: options?.rows ?? LaunchPlanner.defaultRowsConst,
    }
    if (record.kind === 'shell') {
      if (record.process !== undefined)
        return LaunchPlanner.processLaunch(record.sessionId, record.process, options?.tools, common)
      if (record.commands !== undefined && record.commands.length > 0) {
        const nonInteractive = record.scriptOf?.phase === 'after' && record.scriptOf.scriptId === 'setup'
        if (nonInteractive) {
          if (common.env.CI === undefined) common.env.CI = 'true'
          if (common.env.pnpm_config_confirm_modules_purging === undefined)
            common.env.pnpm_config_confirm_modules_purging = 'false'
        }
        return LaunchPlanner.scriptedShell(record.commands, platform, environment, common, options, nonInteractive)
      }
      return { command: LaunchPlanner.shellCommand(platform, environment), args: [], ...common }
    }
    else if (record.kind === 'agent') {
      const shimWorktree = record.worktree?.kind === 'svn' ? record.worktree.worktreePath : options?.svnShimWorktree
      if (shimWorktree !== undefined) LaunchPlanner.withSvnShim(common.env, shimWorktree, platform, options)
      const agent = record.agent
      if (!agent)
        throw new Error(`An agent session without an agent: ${JSON.stringify(record.sessionId)}`)
      const resumeCwd = agent.agentId === 'codex' && !options?.codexBridge && record.continuation !== undefined ? common.cwd : undefined
      const modeArgs = options?.agentArgs ?? AgentPresets.reopenArgs(agent, options?.jamatCli, resumeCwd)
      // In FRONT of the mode args: Codex reads `resume` and `fork` as subcommands, and a root option
      // after one of them is not a root option any more. The initial prompt stays where the presets
      // put it, last inside the mode args, so nothing here can be read as more prompt either.
      const front = [
        // Remote Codex resume/fork rejects terminal-side permission flags; its server owns them. A
        // record with its own permission mode (the SVN resolver) never runs with YOLO. A Codex
        // write-confined helper uses `--sandbox workspace-write` (AgentPresets) instead of bypassing sandbox.
        ...(options?.yolo && agent.permission === undefined && !(agent.agentId === 'codex' && options.codexBridge)
          ? (agent.agentId === 'codex' && agent.writeRoot !== undefined
            ? ['-c', `projects={${JSON.stringify(common.cwd)}={trust_level="trusted"}}`]
            : LaunchPlanner.yoloArgsOf(agent.agentId, common.cwd))
          : []),
        ...(options?.model === undefined
          ? []
          : LaunchPlanner.modelArgsOf(agent.agentId, options.model)),
        ...(options?.effort === undefined
          ? []
          : LaunchPlanner.effortArgsOf(agent.agentId, options.effort)),
        ...(options?.claudeAddDirs === undefined || options.claudeAddDirs.length === 0
          ? []
          : LaunchPlanner.addDirArgsOf(agent.agentId, options.claudeAddDirs)),
        ...(options?.claudeSettingsFile === undefined
          ? []
          : LaunchPlanner.settingsArgsOf(agent.agentId, options.claudeSettingsFile)),
        // Last of the front: both Claude flags are variadic, and the mode args of a resume start with a flag.
        ...(options?.taskTools === undefined ? [] : LaunchPlanner.taskToolArgsOf(agent.agentId, options.taskTools)),
      ]
      if (agent.agentId === 'claude' && agent.writeRoot !== undefined)
        common.env.JAMAT_V3_WRITE_ROOT = agent.writeRoot
      if (options?.taskTools !== undefined && agent.agentId === 'codex')
        Object.assign(common.env, LaunchPlanner.taskToolEnvironmentOf(options.taskTools.launch))
      // A worker only: a merger or a resolver has rights of its own and never gains these.
      const args = record.worktree?.kind === 'svn' && agent.permission === undefined && options?.workerCli !== undefined
        ? AgentPresets.workerRightsOf(agent.agentId, [...front, ...modeArgs], options.workerCli) : [...front, ...modeArgs]
      const executable = LaunchPlanner.executableOf(agent.agentId)
      const native = platform === 'win32'
        ? { ...LaunchPlanner.win32Agent(executable, args, environment, options), ...common }
        : { command: executable, args, ...common }
      return agent.agentId === 'codex' && options?.codexBridge
        ? options.codexBridge(native, args) : native
    }
    else
      throw new Error(`Unknown session kind: ${JSON.stringify(record.kind)}`)
  }

  /**
   * The complete environment of an agent task's driver, by the rule `plan` gives a session: the
   * inherited environment without Jamat's own names, the worktree's variables, the account's, the
   * task id as `JAMAT_V3_SESSION_ID` and the controller, and the SVN shim first on `PATH` inside an
   * SVN worktree. The driver layer removes the provider keys from it again (D3).
   */
  static taskEnvironmentOf(taskId: string, options?: LaunchPlanOptions): Record<string, string> {
    const env = LaunchPlanner.environmentOf(taskId, options?.environment ?? process.env, options)
    if (options?.svnShimWorktree !== undefined)
      LaunchPlanner.withSvnShim(env, options.svnShimWorktree, options.platform ?? process.platform, options)
    return env
  }

  private static environmentOf(sessionId: string, environment: NodeJS.ProcessEnv, options?: LaunchPlanOptions): Record<string, string> {
    const stateDir = environment[JamatTools.stateDirectoryVariableConst]
    return {
      ...ChildEnvironment.withoutJamat(environment),
      ...options?.worktreeVariables,
      ...options?.accountEnv,
      [LaunchPlanner.sessionIdVariableConst]: sessionId,
      ...(options?.controller === undefined ? {} : {
        [LaunchPlanner.sessionControllerVariableConst]: options.controller.configIdentity,
        [LaunchPlanner.sessionChannelVariableConst]: options.controller.channel,
        // An isolated instance places its pass directories and control descriptor under its private
        // state root; forwarding it beside the controller lets `jamat-v3` inside the session reach them.
        ...(stateDir !== undefined && stateDir !== '' ? { [JamatTools.stateDirectoryVariableConst]: stateDir } : {}),
      }),
    }
  }

  /** Confines the child's `svn` to `shimWorktree`: the shim goes first on `PATH` and is told the real `svn`. */
  private static withSvnShim(env: Record<string, string>, shimWorktree: string, platform: NodeJS.Platform, options?: LaunchPlanOptions): void {
    const svn = options?.tools?.resolve('svn')
    if (svn === undefined || !svn.ok) throw new Error(svn?.detail ?? 'Worktree workers require the resolved SVN executable')
    const directory = SvnShim.ensure(options?.localStateDir ?? OrchestratorPaths.machineRoot())
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    env[pathKey] = `${directory}${platform === 'win32' ? ';' : ':'}${env[pathKey] ?? ''}`
    env.JAMAT_V3_REAL_SVN = svn.command
    env[SvnShim.worktreeVariableConst] = shimWorktree
    const node = options?.tools?.node?.()
    if (node === undefined || !node.ok) throw new Error(node?.detail ?? 'Worktree workers require the resolved Node executable')
    env.JAMAT_V3_SVN_SHIM_NODE = node.command.replace(/\\/g, '/')
  }

  /**
   * The win32 launch. The agents install as `.cmd` shims on Windows, which no spawn can execute by
   * NAME, so the ComSpec wrap is the ordinary answer and scripts/dev/probe-agent.ts proved it
   * against a real PTY.
   *
   * **Nothing reaches a child through cmd.exe with a newline in it.** Measured 2026-09-20 through
   * the Host's own node-pty against a process that printed its `process.argv` back: the command
   * line is cut at the first line feed and the rest is dropped. CRLF cuts identically; a lone CR is
   * swallowed and welds the two lines together; a caret before the feed leaves the caret and drops
   * the rest; handing the text over in the environment and expanding `%VAR%` on the line cuts at
   * its first SPACE as well. Spawning the `.cmd` shim directly by its full path cuts the same way,
   * because the shim is itself run by cmd.exe. That is what made a multi-line `--prompt` arrive as
   * its first line, with the agent answering an instruction that stopped mid-sentence.
   *
   * So a multi-line argument survives only where no cmd.exe stands between this class and the
   * program, and that is the only case this leaves the wrap for. There are two such shapes and
   * `Win32SpanningLaunch` holds both: an executable image, and the `.ps1` npm and pnpm write beside
   * every `.cmd` shim, which calls `node.exe` itself and is run through `pwsh -NoProfile -File`.
   * An ordinary launch keeps the wrap bit for bit: resolving `PATH` here is this library's guess at
   * which of two installations cmd.exe would have picked, and a guess is only worth making where
   * the answer today is already wrong.
   */
  private static executableOf(agentId: SessionRecordAgent['agentId']): string {
    if (agentId === 'claude') return 'claude'
    else if (agentId === 'codex') return 'codex'
    else if (agentId === 'antigravity') return 'agy'
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  private static win32Agent(
    executable: string,
    args: string[],
    environment: NodeJS.ProcessEnv,
    options: LaunchPlanOptions | undefined,
  ): { command: string; args: string[] } {
    const unsafe = LaunchPlanner.cmdUnsafeIn(args)
    if (unsafe === null)
      return {
        command: environment.ComSpec ?? 'cmd.exe',
        args: ['/d', '/q', '/c', executable, ...args],
      }
    const spanning = LaunchPlanner.spanningLaunchOf(executable, args, unsafe, environment, options)
    // An invariant rather than a refusal a caller meets here: `SessionLifecycle` asks
    // `argumentProblem` before it writes a record, and before the reconciler replays one.
    if (spanning.problem !== null) throw new Error(spanning.problem)
    return spanning.launch
  }

  /**
   * Why an argument could not reach this agent whole on this machine, or null when it can. The
   * gates that refuse a create and a replay both ask this, so a caller is told the limit instead of
   * being handed a session whose prompt is cut at a newline or fails under cmd.exe redirection.
   */
  static argumentProblem(
    agentId: SessionRecordAgent['agentId'],
    value: string,
    options?: Pick<LaunchPlanOptions, 'platform' | 'environment' | 'spanningLaunch'>,
  ): string | null {
    const platform = options?.platform ?? process.platform
    const environment = options?.environment ?? process.env
    if (platform !== 'win32') return null
    const unsafe = LaunchPlanner.cmdUnsafeKindOf(value)
    if (unsafe === null) return null
    return LaunchPlanner.spanningLaunchOf(LaunchPlanner.executableOf(agentId), [value], unsafe, environment, options).problem
  }

  /**
   * The win32 launch for arguments that cannot safely pass through cmd.exe, or the one reason there
   * is none. The plan and the gates in front of it ask this same function, so a create is refused
   * exactly where a plan would have thrown.
   */
  private static spanningLaunchOf(
    executable: string,
    args: string[],
    unsafe: 'newline' | 'shell-meta',
    environment: NodeJS.ProcessEnv,
    options: Pick<LaunchPlanOptions, 'spanningLaunch'> | undefined,
  ): SpanningLaunchOutcome {
    const resolve = options?.spanningLaunch
      ?? ((command: string) => LaunchPlanner.machineSpanningLaunch(command, environment))
    const spanning = resolve(executable)
    if (spanning === null) return { launch: null, problem: LaunchPlanner.spanningProblemOf(executable, unsafe) }
    if (spanning.kind === 'image')
      return { launch: { command: spanning.imagePath, args }, problem: null }
    else if (spanning.kind === 'powershellScript') {
      if (args.some((value) => LaunchPlanner.powershellSplits(value)))
        return { launch: null, problem: LaunchPlanner.powershellProblemOf(executable) }
      return {
        launch: {
          command: spanning.hostPath,
          args: ['-NoProfile', '-File', spanning.scriptPath, ...args],
        },
        problem: null,
      }
    }
    else
      throw new Error(`Unknown spanning launch: ${JSON.stringify(spanning)}`)
  }

  /** What this machine has, which is what an injected `spanningLaunch` stands in for. */
  private static machineSpanningLaunch(
    command: string,
    environment: NodeJS.ProcessEnv,
  ): Win32SpanningLaunch | null {
    const image = WindowsCommand.imageOf(command, environment)
    if (image !== null) return { kind: 'image', imagePath: image }
    const scriptPath = WindowsCommand.powershellScriptOf(command, environment)
    if (scriptPath === null) return null
    const hostPath = PowerShellHost.exactArgumentHostOf(environment)
    return hostPath === null ? null : { kind: 'powershellScript', hostPath, scriptPath }
  }

  private static cmdUnsafeIn(args: readonly string[]): 'newline' | 'shell-meta' | null {
    let found: 'newline' | 'shell-meta' | null = null
    for (const value of args) {
      const kind = LaunchPlanner.cmdUnsafeKindOf(value)
      if (kind === 'newline') return 'newline'
      else if (kind === 'shell-meta') found = 'shell-meta'
      else if (kind !== null) throw new Error(`Unknown cmd safety kind: ${JSON.stringify(kind satisfies never)}`)
    }
    return found
  }

  /**
   * Why `value` cannot survive `cmd.exe /c` intact: CR/LF cuts the line; MSVCRT turns `"` into `\"`
   * which cmd.exe reads as toggling quotes rather than escaping them, exposing `<`, `>`, `|`, `&`,
   * `^` and `%` as unquoted shell operators (`<` fails at once with "The system cannot find the file
   * specified."); without whitespace or quotes MSVCRT adds no outer quotes either, so those operators
   * reach cmd.exe unquoted too.
   */
  private static cmdUnsafeKindOf(value: string): 'newline' | 'shell-meta' | null {
    if (value.includes('\n') || value.includes('\r')) return 'newline'
    if (value.includes('"') && /[<>|&^%]/.test(value)) return 'shell-meta'
    if (!/[\s"]/.test(value) && /[<>|&^%]/.test(value)) return 'shell-meta'
    return null
  }

  /**
   * PowerShell parses the arguments of a `-File` script itself, and `-name:value` is its own syntax
   * for a parameter and its value. Measured on 2026-09-21 through the Host's node-pty: `-x:y`
   * arrives as the two arguments `-x` and `y`, `-x:` arrives as none at all, and `-:value` ends the
   * run before the script. A colon anywhere in a dash-prefixed argument does it, while `/p:value`,
   * `-x=y` and a colon later in the text are untouched.
   */
  private static powershellSplits(value: string): boolean {
    return value.startsWith('-') && value.includes(':')
  }

  private static spanningProblemOf(executable: string, unsafe: 'newline' | 'shell-meta'): string {
    if (unsafe === 'newline')
      return `this machine reaches ${executable} only through cmd.exe, which cuts a command line at its `
        + 'first newline, so a prompt that spans lines cannot be delivered to it'
    else if (unsafe === 'shell-meta')
      return `this machine reaches ${executable} only through cmd.exe, which reads shell operators such as `
        + '<, >, | and & unquoted when a prompt holds double quotes or no spaces, so this prompt cannot be delivered to it safely'
    else
      throw new Error(`Unknown cmd safety kind: ${JSON.stringify(unsafe satisfies never)}`)
  }

  private static powershellProblemOf(executable: string): string {
    return `this machine reaches ${executable} through PowerShell, which reads an argument that starts `
      + 'with a dash and holds a colon as a parameter and its value, so a prompt of that shape '
      + 'would arrive as two arguments'
  }

  /**
   * What "ask me nothing" is, one agent at a time. Each CLI keeps the approval policy and the
   * directory's trust apart, so both are needed and neither flag implies the other.
   *
   * **Only Codex's trust is here.** Codex takes it as a process argument, so it belongs in the
   * function that builds arguments; Claude has no flag for it at all - `claude --help` says the
   * workspace trust dialog is skipped only when the run is non-interactive - so its trust is a write
   * into `~/.claude.json`, and that lives in `SessionLifecycle` rather than in this pure class.
   * Antigravity honours only the last `--settings` flag, so its session-only `trustedWorkspaces`
   * rides inside the same settings file `AntigravityStatusLine` already builds for `SessionLifecycle`.
   *
   * `JSON.stringify` is doing two jobs at once and both are wanted: it is the TOML basic-string
   * escape as well as the JSON one, and Codex's dotted `-c` splits on every dot in the path, which
   * is why the whole `projects` table is handed over inline instead.
   */
  private static yoloArgsOf(agentId: SessionRecordAgent['agentId'], cwd: string): string[] {
    if (agentId === 'claude')
      return ['--dangerously-skip-permissions']
    else if (agentId === 'codex')
      return [
        '--dangerously-bypass-approvals-and-sandbox',
        '-c', `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`,
      ]
    else if (agentId === 'antigravity')
      return ['--dangerously-skip-permissions']
    else
      throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * Which flag each agent names its model with. Read off the installed CLIs on 2026-08-19 rather
   * than assumed, the same way `AgentPresets` records its own: Claude Code 2.1.235 says
   * "--model <model> ... Provide an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet')
   * or a model's full name (e.g. 'claude-fable-5')", Codex CLI 0.146.0 says
   * "-m, --model <MODEL> Model the agent should use", and `agy --help` says
   * "--model Model for the current CLI session".
   *
   * The value is not quoted or escaped here on purpose: `AgentSettings` already refuses anything
   * that could be read as a flag or acted on by cmd.exe, and this array is handed to a spawn rather
   * than to a shell.
   */
  private static modelArgsOf(agentId: SessionRecordAgent['agentId'], model: string): string[] {
    if (agentId === 'claude' || agentId === 'antigravity') return ['--model', model]
    else if (agentId === 'codex') return ['-m', model]
    else
      throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * Measured 2026-08-24 against Claude Code 2.1.241 and Codex CLI 0.149.0, and against `agy --help`.
   * Claude and Antigravity both take `--effort <level>` with "low, medium, high, xhigh, max".
   * Codex has no flag at all: the level is a config key, handed over inline, and
   * an unsupported one ends the run with a 400 before any work - which is why the tab offers
   * Codex only the levels of the model that was chosen.
   *
   * `JSON.stringify` is the TOML basic-string escape, the same job it does for the yolo trust
   * override two methods up. `AgentSettings` has already refused anything cmd.exe would act on.
   */
  private static effortArgsOf(agentId: SessionRecordAgent['agentId'], effort: string): string[] {
    if (agentId === 'claude' || agentId === 'antigravity') return ['--effort', effort]
    else if (agentId === 'codex')
      return ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`]
    else
      throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * Claude Code's `--permission-mode acceptEdits` confines file tools to `cwd` and `--add-dir`
   * directories; in print mode no prompt can grant a brief file stored under Jamat's local state.
   * `--add-dir` is variadic, so every caller that passes it must keep a flag (such as `--settings`,
   * `--disallowedTools` or `--allowedTools`) directly behind it before any bare prompt argument.
   */
  private static addDirArgsOf(agentId: SessionRecordAgent['agentId'], dirs: readonly string[]): string[] {
    if (agentId === 'claude') return dirs.flatMap((dir) => ['--add-dir', dir])
    else if (agentId === 'codex' || agentId === 'antigravity')
      throw new Error(`${agentId} has no --add-dir flag; only a Claude launch takes additional directories`)
    else
      throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * Claude Code 2.1.296, `claude --help`: "--settings <file-or-json>  Path to a settings JSON file or
   * a JSON string to load additional settings from". A file and not the JSON itself: the JSON carries
   * quotes and a `|`, which the cmd.exe wrap would read as its own.
   */
  private static settingsArgsOf(agentId: SessionRecordAgent['agentId'], file: string): string[] {
    if (agentId === 'claude' || agentId === 'antigravity') return ['--settings', file]
    else if (agentId === 'codex') throw new Error('Codex has no --settings flag; only a Claude or Antigravity launch takes a settings file')
    else
      throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /**
   * The tool launch of a hand-off terminal. Claude takes the config file and an allow rule for the
   * `jamat` server's tools; Codex takes nothing here, because its MCP servers run in the app-server
   * and the bridge starts that one (`codexTaskToolOverridesOf`). Antigravity's terminal loads no
   * Jamat tools (`terminalTools` is false), so it is never handed any.
   */
  private static taskToolArgsOf(agentId: SessionRecordAgent['agentId'], tools: NonNullable<LaunchPlanOptions['taskTools']>): string[] {
    if (agentId === 'claude') {
      if (tools.configFile === null) throw new Error('A Claude hand-off terminal needs its Jamat MCP config file')
      return ['--mcp-config', tools.configFile, '--allowedTools', 'mcp__jamat__*']
    }
    else if (agentId === 'codex') return []
    else if (agentId === 'antigravity') throw new Error('The Antigravity terminal loads no Jamat tools')
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /** Claude's `--mcp-config` file of one `jamat-mcp`, token included; `SessionLifecycle` writes it owner-only. */
  static claudeMcpConfigOf(launch: JamatMcpLaunch): string {
    return JSON.stringify({ mcpServers: { jamat: { type: 'stdio', command: launch.command, args: launch.args, env: launch.env } } }, null, 2)
  }

  /**
   * The `-c` overrides that start `jamat-mcp` in a Codex app-server (V11, V21). The token and the
   * state directory are forwarded by name (`env_vars`) from the launch environment, which
   * `taskToolEnvironmentOf` fills, so neither reaches argv or the launch file; the rest of the
   * server's environment goes inline. `JSON.stringify` is the TOML basic-string escape here too.
   */
  static codexTaskToolOverridesOf(launch: JamatMcpLaunch): string[] {
    const forwarded = Object.keys(LaunchPlanner.taskToolEnvironmentOf(launch))
    const inline = Object.entries(launch.env).filter(([name]) => !forwarded.includes(name))
    return [
      `mcp_servers.jamat.command=${JSON.stringify(launch.command)}`,
      `mcp_servers.jamat.args=${JSON.stringify(launch.args)}`,
      ...inline.length === 0 ? [] : [`mcp_servers.jamat.env={${inline.map(([name, value]) => `${JSON.stringify(name)}=${JSON.stringify(value)}`).join(',')}}`],
      `mcp_servers.jamat.env_vars=${JSON.stringify(forwarded)}`,
    ]
  }

  /** The variables a Codex hand-off terminal forwards to `jamat-mcp` by name: the token and the state directory. */
  private static taskToolEnvironmentOf(launch: JamatMcpLaunch): Record<string, string> {
    return Object.fromEntries(Object.entries(launch.env)
      .filter(([name]) => name === JamatTools.tokenVariableConst || name === JamatTools.stateDirectoryVariableConst))
  }

  /**
   * A worktree is where the session actually runs; the directory it came from only names the repo.
   * A removed worktree still answers its own path, so a launch fails there rather than running in
   * the main copy.
   */
  static cwdOf(record: SessionRecord): string {
    if (record.worktree !== undefined) return LaunchPlanner.worktreeCwdOf(record.worktree)
    return record.retiredWorktree?.worktreePath ?? LaunchPlanner.directoryOf(record.directory)
  }

  /** The worktree, or the directory below it the session was started for (`cwdSubpath`). */
  static worktreeCwdOf(worktree: Pick<SessionRecordWorktree, 'worktreePath' | 'cwdSubpath'>): string {
    return worktree.cwdSubpath === undefined ? worktree.worktreePath : join(worktree.worktreePath, ...worktree.cwdSubpath.split('/'))
  }

  /**
   * The default resolves HERE, on the machine that runs the child, which is why it can name a real
   * folder. The client's own `SessionFolder.ofDirectory` answers the same three arms and returns
   * null for this one on purpose: it asks what path to DRAW, and the Host may be another machine,
   * so it has no home directory of the Host's to name.
   */
  static directoryOf(directory: SessionDirectoryRef): string {
    if (directory.mode === 'project') return directory.cwd ?? directory.projectPath
    else if (directory.mode === 'adHoc') return directory.path
    else if (directory.mode === 'default') return homedir()
    else throw new Error(`Unknown session directory: ${JSON.stringify(directory)}`)
  }

  /**
   * Every step is introduced by its own `cd`, with no branch for "the directory the last step already
   * left us in": one shape to read in the terminal and one shape to test.
   *
   * **Nothing is joined with `&&`, and that is the whole point of the shape.** `&&` and `||` have
   * equal precedence and associate to the left, so a chain glued with `&&` lets a LATER step's own
   * operator decide the fate of an EARLIER step: `["pnpm install", "pnpm patch || true"]` became
   * `... && pnpm install && ... && pnpm patch || true`, which is `((...) || true)` - a failed install
   * exiting 0. Measured on real dash and on real cmd.exe, both answered exit 0.
   *
   * So each command is followed by its own guard - `|| exit $?` on POSIX, `|| exit /b` on win32 - and
   * the steps are glued with a plain terminator (`;` / `&`) that no operator can bind across. The
   * guard sits on the `cd` too, so a step's operator cannot reach back over the directory change this
   * library put there either. What the user's text can still decide is its OWN step, which is what
   * writing `|| true` in it means.
   *
   * The glue is a terminator rather than a newline on purpose: a `#` inside a POSIX step comments out
   * the rest of the LINE, so with `;` the whole remainder dies and the exit code is still the failing
   * step's, while with newlines only that step's guard would die and the next step would run and
   * report success.
   *
   * The directory is escaped and the command is not, and the asymmetry is deliberate: the command is
   * text from `.worktree.json` and is meant to be read as shell - its `$VAR`, its `%VAR%` and its own
   * `&&` all work - while the directory is data this library splices into shell syntax. Each platform
   * gets the escape its shell actually honours, and neither touches the command.
   *
   * **That text is not necessarily the user's**, which an earlier version of this comment assumed:
   * `.worktree.json` travels with a repository, and a clone dropped under a category root is a
   * project as far as the scanner is concerned. Escaping is not what answers that - a quoted command
   * still runs - so the answer is upstream, where `SessionLifecycle` refuses to start a setup this
   * machine has not agreed to. By the time a command reaches this planner, somebody has read it.
   *
   * On POSIX that data is single-quoted, because inside double quotes a shell still evaluates
   * `$(...)` and backticks - a project living in a directory named `x$(...)y` would execute it on the
   * way to `cd`. Single quotes have no such hole and every byte survives them through the `'\''`
   * escape. On win32 it is caret-escaped and NOT quoted, for the reason `caretEscaped` gives.
   *
   * **Grouping was measured and rejected, on win32.** Wrapping a step as `(cd /d X && <command>)`
   * would isolate it just as well until the command's own text carries a `)` - `echo hello)` closes
   * the group early - and cmd.exe answers the whole line with `) was unexpected at this time.`,
   * exit 1, before any step runs. The command text is deliberately not escaped, so that `)` is
   * reachable from `.worktree.json`; with no grouping cmd prints `hello)` and carries on.
   */
  private static scriptedShell(
    commands: readonly SessionRecordSetupCommand[],
    platform: NodeJS.Platform,
    environment: NodeJS.ProcessEnv,
    common: Omit<RuntimeLaunchSpec, 'command' | 'args'>,
    options?: LaunchPlanOptions,
    nonInteractive = false,
  ): RuntimeLaunchSpec {
    if (platform === 'win32') {
      if (commands.some((step) => step.command.includes('"'))) {
        const scriptFile = LaunchPlanner.win32ScriptFile(commands, join(options?.localStateDir ?? OrchestratorPaths.machineRoot(), 'script-runs'), nonInteractive)
        return { command: LaunchPlanner.shellCommand(platform, environment), args: ['/d', '/q', '/c', scriptFile], ...common }
      }
      const line = commands
        .map((step) => `cd /d ${LaunchPlanner.caretEscaped(step.cwd)} || exit /b`
          + ` & ${nonInteractive ? '< NUL ' : ''}${step.command} || exit /b`)
        .join(' & ')
      return {
        command: LaunchPlanner.shellCommand(platform, environment),
        args: ['/d', '/q', '/c', line],
        ...common,
      }
    }
    const line = commands
      .map((step) => `cd ${LaunchPlanner.singleQuoted(step.cwd)} || exit $?`
        + `; ${step.command} || exit $?`)
      .join('; ')
    return { command: LaunchPlanner.posixScriptedShellConst, args: ['-c', nonInteractive ? `exec </dev/null; ${line}` : line], ...common }
  }

  /**
   * Runs win32 commands that contain `"` through a `.cmd` file so node-pty's MSVCRT quoting never
   * turns inner quotes into `\"` (which cmd.exe leaves intact and splits quoted arguments at spaces).
   * Multi-step lists wrap each step in `cmd /d /q /c` so a `.cmd` shim in step 1 returns to step 2.
   */
  private static win32ScriptFile(commands: readonly SessionRecordSetupCommand[], directory: string, nonInteractive = false): string {
    const stepFiles = commands.map((step) => LaunchPlanner.writeWin32Script(directory, [
      '@echo off',
      `cd /d ${LaunchPlanner.caretEscaped(step.cwd)}`,
      'if not %errorlevel%==0 exit /b %errorlevel%',
      step.command,
      'if not %errorlevel%==0 exit /b %errorlevel%',
      '',
    ].join('\r\n')))
    if (stepFiles.length === 1 && !nonInteractive) return stepFiles[0]
    const redirect = nonInteractive ? ' < NUL' : ''
    return LaunchPlanner.writeWin32Script(directory, [
      '@echo off',
      ...stepFiles.flatMap((file) => [`cmd /d /q /c "${file}"${redirect}`, 'if not %errorlevel%==0 exit /b %errorlevel%']),
      '',
    ].join('\r\n'))
  }

  private static writeWin32Script(directory: string, content: string): string {
    mkdirSync(directory, { recursive: true })
    const file = join(directory, `cmd-${createHash('sha256').update(content).digest('hex').slice(0, 16)}.cmd`)
    try { writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' }) }
    catch (error) { if (ErrnoCode.of(error) !== 'EEXIST') throw error }
    return file
  }

  /**
   * The tool itself, with its arguments as separate argv elements and no shell to read them: a URL with
   * `%20` or `&` and a path with a quote arrive exactly as written. An unresolved tool is an invariant
   * here, because `SessionLifecycle` refuses the launch with the tool's own reason before planning it.
   */
  private static processLaunch(
    sessionId: string,
    run: SessionRecordProcess,
    tools: LaunchPlanOptions['tools'],
    common: Omit<RuntimeLaunchSpec, 'command' | 'args'>,
  ): RuntimeLaunchSpec {
    if (tools === undefined) throw new Error(`Session ${sessionId} runs a tool, and no run tools were given`)
    const resolved = tools.resolve(run.tool)
    if (!resolved.ok) throw new Error(resolved.detail)
    return {
      ...common,
      command: resolved.command,
      args: [...resolved.prefixArgs, ...run.args],
      env: { ...common.env, ...resolved.env },
    }
  }

  /** Closes the quote, hands the shell a literal `'`, opens it again - the total POSIX escape. */
  private static singleQuoted(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`
  }

  /**
   * cmd's own escape, and the only one that reaches it. **A quoted path can never survive the trip:**
   * node-pty builds the Windows command line by the MSVCRT convention (`argsToCommandLine` in
   * `windowsPtyAgent.js`), so a `"` inside one argument is handed to cmd.exe as `\"` - which cmd does
   * not understand. By its own `/C` rule it strips the first and the last quote of the line, and `cd`
   * is then given a literal `\"C:\...\"`. Measured through the Host's own node-pty: `cd /d "<path>"`
   * exits 1 with "The filename, directory name, or volume label syntax is incorrect", before a single
   * step of the install runs.
   *
   * So the directory goes in unquoted - which `cd /d` takes spaces and all, because it reads the rest
   * of the line up to the operator that follows it - and every character cmd would otherwise ACT on is
   * prefixed with `^`. `C:\R&D\thing` unescaped would split at the `&` and run `D\thing` as a command.
   * The caret passes node-pty untouched: its escaping only ever touches `"` and the backslashes in
   * front of one.
   *
   * `%` is deliberately not on the list, and this is the one thing that stays mangled: percent
   * expansion happens before caret processing, so nothing escapes it. An expanded path names a
   * directory that is not there, `cd /d` fails, its `|| exit /b` ends the line and the session exits
   * non-zero - which is the channel every setup failure already uses. `<`, `>` and `|` cannot occur in
   * a Windows path at all; they are escaped because this string also comes back off a record on disk.
   */
  private static caretEscaped(value: string): string {
    return value.replace(/[\^&|<>()]/g, (character) => `^${character}`)
  }

  /**
   * The interactive shell, which is why `$SHELL` is read here and only here: a session whose whole
   * job is to be the shell the user chose.
   *
   * A scripted line takes `posixScriptedShellConst` on POSIX and does NOT come through here. On
   * win32 it does: `scriptedShell` calls this for the `ComSpec` its `cmd /d /q /c` wrap needs, so a
   * change to the interactive choice on Windows changes the install shell with it.
   */
  private static shellCommand(platform: NodeJS.Platform, environment: NodeJS.ProcessEnv): string {
    if (platform === 'win32') return environment.ComSpec ?? 'cmd.exe'
    return environment.SHELL ?? '/bin/bash'
  }
}
