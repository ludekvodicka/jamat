import { spawn } from 'node:child_process'

import { CommandInvoker } from '../shared/commandInvoker'
import type { CommandOutcome, CommandRunner, CommandRunOptions } from '../shared/commandInvoker.types'
import type { PerfSpans } from '../perfMonitor/perfSpans'
import { SvnExecutable } from './svnExecutable'

export interface SvnInvokerOptions {
  perf?: PerfSpans
  /** As for git: `svn log` and `svn cat` reach the repository server, so the default is far too long. */
  timeoutMilliseconds?: number
}

export class SvnInvoker implements CommandRunner {
  private readonly invoker: CommandInvoker

  constructor(options?: SvnInvokerOptions) {
    this.invoker = new CommandInvoker({
      perf: options?.perf,
      spawnImpl: spawn,
      ...(options?.timeoutMilliseconds === undefined
        ? {}
        : { timeoutMilliseconds: options.timeoutMilliseconds }),
    })
  }

  run(cwd: string, args: string[], options?: CommandRunOptions): Promise<CommandOutcome> {
    const writes = new Set(['add', 'changelist', 'cl', 'checkout', 'co', 'cleanup', 'commit', 'ci', 'copy', 'cp',
      'delete', 'del', 'remove', 'rm', 'import', 'lock', 'merge', 'mkdir', 'move', 'mv', 'rename', 'ren',
      'propdel', 'pdel', 'pd', 'propset', 'pset', 'ps', 'relocate', 'resolve', 'resolved', 'revert',
      'switch', 'sw', 'unlock', 'update', 'up', 'patch'])
    const separator = args.indexOf('--')
    const optionsAndCommand = separator === -1 ? args : args.slice(0, separator)
    const writing = optionsAndCommand.some((arg) => writes.has(arg))
    const nonInteractive = writing && !optionsAndCommand.includes('--non-interactive')
    const resolved = SvnExecutable.resolve()
    return this.invoker.run({ command: resolved.command, perfName: `svn:${SvnInvoker.subcommand(optionsAndCommand)}`,
      log: writing ? 'output' : 'failures',
      args: nonInteractive ? ['--non-interactive', ...args] : args,
      cwd, env: SvnInvoker.childEnv(resolved.dllDirectory), ...options })
  }

  private static subcommand(args: readonly string[]): string {
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!
      if (['--username', '--password', '--config-dir', '--config-option', '--revision', '-r', '--depth', '--set-depth', '--accept', '--changelist'].includes(arg)) index++
      else if (!arg.startsWith('-')) return arg
    }
    return ''
  }

  private static childEnv(dllDirectory: string | null): NodeJS.ProcessEnv {
    const env = SvnExecutable.applyDllDirectory({ ...process.env }, dllDirectory)
    delete env.SVN_EDITOR
    delete env.SVN_SSH
    // Every parser here reads svn's output as DATA - status letters, error codes, the words in a
    // "path not found" message. A localized svn translates those sentences, so a parser matching on
    // English would quietly answer wrong on a Czech or German machine.
    env.LC_ALL = 'C'
    env.LANG = 'C'
    return env
  }
}
