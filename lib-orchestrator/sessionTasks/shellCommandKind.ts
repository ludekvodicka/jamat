import type { SessionShellCommandKind } from './sessionTasksApi.types'

/**
 * Classifies a background shell's full command, matched against data lists: `agent` when any command
 * segment starts a coding agent (executables and driver scripts), `server` when one starts a
 * long-running dev instance or streaming log follower (`tail -f`, `Get-Content -Wait`), and
 * `command` for everything else.
 */
export class ShellCommandKind {
  static readonly executablesConst: readonly string[] = ['claude', 'codex', 'agy', 'gemini']
  static readonly scriptsConst: readonly string[] = ['claude-run.mjs', 'codex-run.mjs', 'agy-run.mjs']
  static readonly packageManagersConst: readonly string[] = ['pnpm', 'npm', 'yarn', 'bun']
  /** A package script that starts a dev instance: `dev`, `start`, `serve`, `watch`, `preview`, also `dev:web`. */
  static readonly serverScriptConst = /^(?:dev|start|serve|watch|preview)(?::.*)?$/
  /** A dev server tool and the subcommands that start one; an empty list accepts the bare tool. */
  static readonly serverToolsConst: ReadonlyMap<string, readonly string[]> = new Map([
    ['next', ['dev', 'start']],
    ['vite', ['', 'dev', 'serve', 'preview']],
    ['electron-vite', ['dev', 'preview']],
  ])
  /** Package manager flags that take the next word as their value. */
  /** `>`, `>>`, `2>`, `<` with the target attached (group 1) or in the next word. */
  private static readonly redirectConst = /^(?:\d|&)?(?:>>?|<)&?(.*)$/
  private static readonly subcommandConst = /^[a-z][a-z-]*$/
  private static readonly valueFlagsConst: readonly string[] = ['--filter', '-F', '-C', '--dir', '--prefix', '--cwd']
  private static readonly envAssignConst = /^[A-Za-z_][A-Za-z0-9_]*=/
  private static readonly tailFollowFlagConst = /^-[a-zA-Z]*[fF]|^--follow(?:=|$)/
  private static readonly psWaitFlagConst = /^-wait$/i
  private static readonly extensionConst = /\.(?:exe|cmd|bat|ps1)$/

  static of(command: string): SessionShellCommandKind {
    if (ShellCommandKind.matches(command, true, ShellCommandKind.startsAgent)) return 'agent'
    return ShellCommandKind.matches(command, true, ShellCommandKind.startsServer) ? 'server' : 'command'
  }

  private static matches(command: string, allowNested: boolean, starts: (words: readonly string[]) => boolean): boolean {
    return ShellCommandKind.segmentsOf(command).some((segment) =>
      ShellCommandKind.matchesSegment(segment, allowNested, starts))
  }

  private static matchesSegment(segment: string, allowNested: boolean, starts: (words: readonly string[]) => boolean): boolean {
    const words = ShellCommandKind.wordsOf(segment)
    const resolved = ShellCommandKind.unwrapped(words, allowNested)
    if (resolved.kind === 'nested') return ShellCommandKind.matches(resolved.command, false, starts)
    else if (resolved.kind !== 'words') throw new Error(`Unknown unwrapped command: ${JSON.stringify(resolved satisfies never)}`)
    return starts(resolved.words)
  }

  private static startsAgent(words: readonly string[]): boolean {
    const first = ShellCommandKind.baseOf(words[0])
    if (first === 'node') return ShellCommandKind.scriptsConst.includes(ShellCommandKind.baseOf(words[1]))
    return ShellCommandKind.executablesConst.includes(first)
  }

  private static startsServer(words: readonly string[]): boolean {
    const first = ShellCommandKind.baseOf(words[0])
    if (first === 'tail')
      return words.slice(1).some((word) => ShellCommandKind.tailFollowFlagConst.test(word))
    if (first === 'get-content' || first === 'gc')
      return words.slice(1).some((word) => ShellCommandKind.psWaitFlagConst.test(word))
    const rest = ShellCommandKind.withoutFlags(words.slice(1))
    if (ShellCommandKind.packageManagersConst.includes(first)) {
      // npm runs only `start` without `run`; the others run any script by its bare name.
      const script = rest[0] === 'run' || rest[0] === 'run-script' ? rest[1] : first === 'npm' && rest[0] !== 'start' ? undefined : rest[0]
      return script !== undefined && ShellCommandKind.serverScriptConst.test(script)
    }
    const subcommands = ShellCommandKind.serverToolsConst.get(first)
    if (subcommands === undefined) return false
    // A flag value (`--port 5173`) or a redirection is not a subcommand.
    return subcommands.includes(rest.find((word) => ShellCommandKind.subcommandConst.test(word)) ?? '')
  }

  /** The words after the executable without flags, their values and redirections. */
  private static withoutFlags(words: readonly string[]): string[] {
    const kept: string[] = []
    for (let index = 0; index < words.length; index += 1) {
      const word = words[index]!
      const redirect = ShellCommandKind.redirectConst.exec(word)
      if (redirect !== null) { if (redirect[1] === '') index += 1; continue }
      if (!word.startsWith('-')) { kept.push(word); continue }
      if (ShellCommandKind.valueFlagsConst.includes(word)) index += 1
    }
    return kept
  }

  /** Drops leading env assignments and known wrappers (`env`, `npx`, `pnpm exec|dlx`, `cmd /c`, `bash|sh -c`, `pwsh|powershell -Command`). */
  private static unwrapped(
    words: readonly string[],
    allowNested: boolean,
  ): { kind: 'words'; words: readonly string[] } | { kind: 'nested'; command: string } {
    let index = 0
    while (index < words.length) {
      const word = words[index]!
      if (ShellCommandKind.envAssignConst.test(word)) { index += 1; continue }
      const base = ShellCommandKind.baseOf(word)
      if (base === 'env') {
        index += 1
        while (index < words.length && words[index]!.startsWith('-')) {
          const flag = words[index]!
          index += flag === '-u' || flag === '--unset' ? 2 : 1
        }
        continue
      }
      if (base === 'npx') {
        index += 1
        while (index < words.length && words[index]!.startsWith('-')) index += 1
        continue
      }
      if (base === 'pnpm' && (words[index + 1] === 'exec' || words[index + 1] === 'dlx')) {
        index += 2
        continue
      }
      if (base === 'cmd' && words[index + 1]?.toLowerCase() === '/c') {
        const rest = words.slice(index + 2)
        if (allowNested && rest.length === 1) return { kind: 'nested', command: rest[0]! }
        index += 2
        continue
      }
      if (base === 'bash' || base === 'sh') {
        let cursor = index + 1
        while (cursor < words.length && words[cursor]!.startsWith('-')) {
          const flag = words[cursor]!
          if (/^-[a-z]*c$/i.test(flag)) {
            const inner = words[cursor + 1]
            if (allowNested && inner !== undefined) return { kind: 'nested', command: inner }
            break
          }
          cursor += 1
        }
        break
      }
      if (base === 'pwsh' || base === 'powershell') {
        let cursor = index + 1
        while (cursor < words.length && words[cursor]!.startsWith('-')) {
          const flag = words[cursor]!.toLowerCase()
          if (flag === '-command' || flag === '-c') {
            const rest = words.slice(cursor + 1)
            if (allowNested && rest.length > 0) return { kind: 'nested', command: rest.join(' ') }
            break
          }
          cursor += flag === '-executionpolicy' || flag === '-ep' ? 2 : 1
        }
        break
      }
      break
    }
    return { kind: 'words', words: words.slice(index) }
  }

  /** Splits on unquoted `&&`, `||`, `;`, `|` and newlines. */
  private static segmentsOf(command: string): string[] {
    const segments: string[] = []
    let start = 0
    let quote: '"' | "'" | null = null
    for (let index = 0; index < command.length; index += 1) {
      const ch = command[index]!
      if (quote !== null) {
        if (quote === '"' && ch === '\\' && command[index + 1] === '"') { index += 1; continue }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; continue }
      if (ch === '\n' || ch === '\r' || ch === ';') {
        ShellCommandKind.pushSegment(segments, command.slice(start, index))
        start = index + 1
      }
      else if (ch === '&' && command[index + 1] === '&') {
        ShellCommandKind.pushSegment(segments, command.slice(start, index))
        index += 1
        start = index + 1
      }
      else if (ch === '|') {
        ShellCommandKind.pushSegment(segments, command.slice(start, index))
        if (command[index + 1] === '|') index += 1
        start = index + 1
      }
    }
    ShellCommandKind.pushSegment(segments, command.slice(start))
    return segments
  }

  private static pushSegment(segments: string[], raw: string): void {
    const trimmed = raw.trim()
    if (trimmed !== '') segments.push(trimmed)
  }

  /** Splits one segment into shell words, stripping outer quotes while preserving Windows backslashes. */
  private static wordsOf(segment: string): string[] {
    const words: string[] = []
    let current = ''
    let inWord = false
    let quote: '"' | "'" | null = null
    for (let index = 0; index < segment.length; index += 1) {
      const ch = segment[index]!
      if (quote !== null) {
        if (quote === '"' && ch === '\\' && segment[index + 1] === '"') {
          current += '"'
          index += 1
        }
        else if (ch === quote) quote = null
        else current += ch
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; inWord = true; continue }
      if (ch === ' ' || ch === '\t') {
        if (inWord) { words.push(current); current = ''; inWord = false }
        continue
      }
      current += ch
      inWord = true
    }
    if (inWord) words.push(current)
    return words
  }

  private static baseOf(word: string | undefined): string {
    if (word === undefined || word === '') return ''
    const parts = word.split(/[/\\]/)
    const leaf = parts[parts.length - 1] ?? ''
    return leaf.toLowerCase().replace(ShellCommandKind.extensionConst, '')
  }
}
