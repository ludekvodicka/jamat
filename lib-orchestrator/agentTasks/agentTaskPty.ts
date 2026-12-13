import type { SessionCreateSpec } from '../sessionManager/sessionManagerApi.types'
import type { AgentTaskPolicy, AgentTaskSpec, AgentTaskTerminalMarks } from './agentTasksApi.types'

/**
 * What a PTY session is built from: an `AgentTaskSpec` whose account may be left to the session's
 * default account, as a session create leaves it, and whose session may have no parent (a snap-in
 * worker). Every `AgentTaskSpec` is one.
 */
export type AgentTaskPtySpec = Omit<AgentTaskSpec, 'agent' | 'link'> & {
  agent: Omit<AgentTaskSpec['agent'], 'accountId'> & { accountId?: string }
  link: { parentSessionId: string | null; terminal: AgentTaskTerminalMarks }
}

export type AgentTaskPtyCreate = Pick<SessionCreateSpec, 'kind' | 'directory' | 'title' | 'agent' | 'parent'>

/**
 * A spec started as a PTY session the person follows in a terminal (D19), never as a headless task.
 * A terminal runs on the person's own agent settings and returns nothing structured, so a spec that
 * asks more than that is refused, and the refusal names each field.
 */
export class AgentTaskPty {
  /** No rule of Jamat's: the person answers in the terminal what their agent settings ask. */
  static readonly policyConst: AgentTaskPolicy = { shell: 'ask', writes: 'any', approvals: 'ask' }

  /**
   * The session create of `spec`. `directory` says where the session runs, because the directory of
   * a worktree session exists only after its create; `spec.cwd` is not read.
   */
  static createSpecOf(spec: AgentTaskPtySpec, directory: SessionCreateSpec['directory'])
    : { ok: true; value: AgentTaskPtyCreate } | { ok: false; fields: string[]; detail: string } {
    const fields = AgentTaskPty.unsupportedOf(spec)
    if (fields.length > 0) return { ok: false, fields, detail: `A terminal session cannot honor ${fields.join(', ')} of the spec` }
    const { agentId, accountId, model, effort } = spec.agent
    const conversation = spec.conversation
    let launch: Pick<NonNullable<SessionCreateSpec['agent']>, 'mode' | 'forkParentId' | 'nativeSessionId'>
    switch (conversation.mode) {
      case 'new': launch = { mode: 'new' }; break
      case 'fork': launch = { mode: 'fork', forkParentId: conversation.nativeSessionId }; break
      case 'resume': launch = { mode: 'resume', nativeSessionId: conversation.nativeSessionId }; break
      default: throw new Error(`Unknown agent task conversation: ${JSON.stringify(conversation satisfies never)}`)
    }
    const parent = spec.link.terminal.parent
    return { ok: true, value: {
      kind: 'agent', directory, title: spec.title,
      agent: { agentId, ...accountId === undefined ? {} : { accountId }, ...launch, initialPrompt: spec.prompt,
        ...model === undefined ? {} : { model }, ...effort === undefined ? {} : { effort } },
      ...parent === undefined ? {} : { parent: { sessionId: parent.sessionId, kind: parent.kind } },
    } }
  }

  /** The fields a terminal cannot honor, by their path in the spec. */
  private static unsupportedOf(spec: AgentTaskPtySpec): string[] {
    const policy = AgentTaskPty.policyConst
    return [
      ...spec.result === null ? [] : ['result'],
      ...spec.tools.length === 0 ? [] : ['tools'],
      ...spec.questions ? ['questions'] : [],
      ...spec.policy.shell === policy.shell && spec.policy.writes === policy.writes && spec.policy.approvals === policy.approvals ? [] : ['policy'],
      ...spec.input === 'trusted' ? [] : ['input'],
      ...spec.readableDirs.length === 0 ? [] : ['readableDirs'],
      ...spec.systemAppend === undefined ? [] : ['systemAppend'],
      ...spec.link.terminal.scriptOf === undefined ? [] : ['link.terminal.scriptOf'],
      ...spec.link.terminal.permission === undefined ? [] : ['link.terminal.permission'],
    ]
  }
}
