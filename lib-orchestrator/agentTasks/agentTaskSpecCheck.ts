import { isAbsolute } from 'node:path'
import { WorktreeVocabulary } from '../worktrees/worktreeViews'
import type { AgentTaskDriverCapabilities } from './agentTaskDriver.types'
import type { AgentTaskSpec } from './agentTasksApi.types'

export type AgentTaskSpecProblem = { error: 'invalid-spec' | 'policy-unenforceable'; detail: string }

/** Refuses before spawn what a spec gets wrong or what its driver cannot enforce (D11). */
export class AgentTaskSpecCheck {
  static problemOf(spec: AgentTaskSpec, capabilities: AgentTaskDriverCapabilities): AgentTaskSpecProblem | null {
    const shape = AgentTaskSpecCheck.shapeProblem(spec, capabilities)
    if (shape !== null) return { error: 'invalid-spec', detail: shape }
    const untrusted = AgentTaskSpecCheck.untrustedProblem(spec)
    if (untrusted !== null) return { error: 'invalid-spec', detail: untrusted }
    const policy = AgentTaskSpecCheck.policyProblem(spec, capabilities)
    return policy === null ? null : { error: 'policy-unenforceable', detail: policy }
  }

  private static shapeProblem(spec: AgentTaskSpec, capabilities: AgentTaskDriverCapabilities): string | null {
    if (spec.kind === 'solve-wait') return `${WorktreeVocabulary.fixWithHelperConst} now runs as a visible terminal session, not a background agent task`
    if (spec.policy.shell !== 'allow' && spec.policy.shell !== 'ask' && spec.policy.shell !== 'deny')
      return `Unsupported shell policy: ${JSON.stringify(spec.policy.shell)}`
    if (spec.prompt.trim() === '') return 'The prompt is empty'
    if (!isAbsolute(spec.cwd)) return `The working directory is not absolute: ${spec.cwd}`
    const relative = spec.readableDirs.find((dir) => !isAbsolute(dir))
    if (relative !== undefined) return `A readable directory is not absolute: ${relative}`
    if (spec.agent.effort !== undefined && !capabilities.efforts.includes(spec.agent.effort))
      return `The ${spec.agent.agentId} driver knows no effort ${spec.agent.effort}; it takes ${capabilities.efforts.join(', ')}`
    const conversation = spec.conversation
    const mode = conversation.mode
    if (mode === 'new') {
      // nothing to check
    } else if (mode === 'fork' || mode === 'resume') {
      if ('nativeSessionId' in conversation && conversation.nativeSessionId.trim() === '') return `A ${mode} needs the conversation id`
      if (mode === 'fork' && !capabilities.fork) return `The ${spec.agent.agentId} driver cannot fork a conversation`
    } else throw new Error(`Unknown conversation mode: ${JSON.stringify(mode satisfies never)}`)
    const writes = spec.policy.writes
    if (typeof writes === 'object') {
      if (writes.paths.length === 0) return 'A write path set is empty; use writes none'
      const outside = writes.paths.find((path) => !isAbsolute(path))
      if (outside !== undefined) return `A write path is not absolute: ${outside}`
    }
    return null
  }

  private static untrustedProblem(spec: AgentTaskSpec): string | null {
    if (spec.input === 'trusted') return null
    if (spec.input !== 'untrusted') throw new Error(`Unknown input trust: ${JSON.stringify(spec.input satisfies never)}`)
    if (spec.policy.shell !== 'deny') return `Untrusted input needs shell deny, not ${spec.policy.shell}`
    if (spec.policy.writes !== 'none') return 'Untrusted input needs writes none'
    if (spec.policy.approvals !== 'ask') return `Untrusted input needs approvals ask, not ${spec.policy.approvals}`
    if (spec.tools.includes('conflict_decide')) return 'Untrusted input cannot settle conflicts (conflict_decide)'
    return null
  }

  private static policyProblem(spec: AgentTaskSpec, capabilities: AgentTaskDriverCapabilities): string | null {
    const enforces = capabilities.enforces
    const shell = spec.policy.shell
    const agent = spec.agent.agentId
    if (shell === 'allow') {
      // every driver can let a command run
    } else if (shell === 'ask') {
      if (!enforces.shellAsk) return `The ${agent} driver cannot ask before a shell command`
    } else if (shell === 'deny') {
      if (!enforces.shellDeny) return `The ${agent} driver cannot deny shell commands`
    } else throw new Error(`Unknown shell policy: ${JSON.stringify(shell satisfies never)}`)
    const writes = spec.policy.writes
    if (writes === 'any') return null
    if (writes === 'none') return enforces.writesNone ? null : `The ${agent} driver cannot refuse file writes`
    return enforces.writePaths ? null : `The ${agent} driver cannot limit file writes to a path set`
  }
}
