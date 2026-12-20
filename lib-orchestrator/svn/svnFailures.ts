import { XMLParser } from 'fast-xml-parser'

import type { CommandOutcome } from '../shared/commandInvoker.types'
import { JsonShape } from '../shared/jsonShape'
import type { SvnErrorCode } from './svn.types'

export type SvnFailureClass = 'out-of-date' | 'locked' | 'locked-by-user' | 'auth' | 'forbidden' | 'network' | 'conflict' | 'other'

export class SvnFailures {
  /** Reported when an SVN write collides with a live SVN operation on a shared working copy (WS-CON-05, #58). */
  static readonly liveContentionMessageConst = 'The shared SVN working copy is busy because another SVN operation is running; wait for it to finish and retry.'

  static isLiveContention(output: string): boolean {
    return output.includes(SvnFailures.liveContentionMessageConst) || /shared SVN working copy is busy/i.test(output)
  }

  /** Working-copy paths named in E155004 / E155037 lock diagnostics. */
  static lockedPathsOf(output: string): string[] {
    const paths: string[] = []
    for (const line of output.split(/\r?\n/)) {
      const match = /\b(?:E155004|E155037):[^']*'([^']+)'/.exec(line)
      if (match !== null) paths.push(match[1])
    }
    return paths
  }

  /** Extracts the locked file path and owning user from E160035/E160039/E195022 diagnostics (D19, WS-PUB-10). */
  static lockedByUserOf(output: string): { path?: string; user?: string } {
    const user = /(?:currently locked by|already locked by user)\s+'([^']+)'/i.exec(output)?.[1]
    const repoPath = /(?:lock on path|Path)\s+'([^']+)'/i.exec(output)?.[1]?.replace(/^\/+/, '')
    const filePath = /File '([^']+)' is locked in another working copy/i.exec(output)?.[1]
    const path = repoPath ?? filePath
    return {
      ...path === undefined || path === '' ? {} : { path },
      ...user === undefined || user === '' ? {} : { user },
    }
  }

  static classify(output: string, _exitCode: number | null): SvnFailureClass {
    if (/E155011|E160028|E170004|E160024|E160042|out.of.date/i.test(output)) return 'out-of-date'
    if (/E160035|E160037|E160039|E195022|locked in another working copy|does not own lock|no matching lock-token/i.test(output)) return 'locked-by-user'
    if (/E155004|E155037|is locked/i.test(output) || SvnFailures.isLiveContention(output)) return 'locked'
    if (/E175013|E220004|403 Forbidden|Access to .* forbidden|Access denied|Authorization failed/i.test(output)) return 'forbidden'
    if (/E170001|E215004|E230001|Authentication failed/i.test(output)) return 'auth'
    if (/E170013|E175012|E730060|E730061|E730054|E731001|E000111/i.test(output)) return 'network'
    if (/E155015/i.test(output)) return 'conflict'
    return 'other'
  }

  /** True when the failure happened before a connection to the repository server was established. */
  static neverConnected(output: string): boolean {
    return /E730061|E000111|E731001|No connection could be made|Connection refused|Host not found|No such host/i.test(output)
  }

  static revisionOf(output: string): number | null {
    const revision = Number(/(?:^|\n)Committed revision (\d+)\.\s*(?:$|\n)/.exec(output)?.[1])
    return Number.isSafeInteger(revision) && revision > 0 ? revision : null
  }

  static infoRevisionOf(xml: string): number | null {
    const parsed = JsonShape.record(new XMLParser({ ignoreAttributes: false }).parse(xml))
    const revision = Number(JsonShape.record(JsonShape.record(parsed?.info)?.entry)?.['@_revision'])
    return Number.isSafeInteger(revision) && revision >= 0 ? revision : null
  }

  static failureOf(outcome: CommandOutcome): { code: SvnErrorCode; detail: string } {
    const stdout = outcome.stdout.trim()
    const stderr = outcome.stderr.trim()
    // A failed `svn --xml` command writes an aborted XML header to stdout while the diagnostic is on stderr.
    const xmlStdout = stdout.startsWith('<?xml')
    const combined = xmlStdout ? stderr : [stdout, stderr].filter(Boolean).join('\n')
    const output = combined || `svn could not run (${outcome.failure ?? outcome.code})`
    const kind = SvnFailures.classify(output, outcome.code)
    if (outcome.failure === 'command-missing') return { code: 'svn-missing', detail: output }
    switch (kind) {
      case 'out-of-date': case 'locked': return { code: kind, detail: output }
      case 'auth': case 'forbidden': return { code: 'svn-failed', detail: `svn sign-in needed: sign in with any SVN client\n${output}` }
      case 'locked-by-user': case 'network': case 'conflict': case 'other':
        return { code: /E155007|not a working copy/i.test(output) ? 'not-a-working-copy' : 'svn-failed', detail: output }
      default: throw new Error(`Unknown SVN failure class: ${JSON.stringify(kind satisfies never)}`)
    }
  }
}
