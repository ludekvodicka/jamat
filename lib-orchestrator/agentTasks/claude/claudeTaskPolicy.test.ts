import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentTaskPermissionAnswer, AgentTaskSink } from '../agentTaskDriver.types'
import type { AgentTaskPolicy } from '../agentTasksApi.types'
import { ClaudeTaskPolicy, type ClaudeTaskPolicyContext } from './claudeTaskPolicy'

const root = process.platform === 'win32' ? 'C:\\work' : '/work'

function sinkAnswering(answer: AgentTaskPermissionAnswer): { sink: AgentTaskSink; asked: { tool: string; summary: string }[]; events: unknown[] } {
  const asked: { tool: string; summary: string }[] = []
  const events: unknown[] = []
  const sink: AgentTaskSink = {
    nativeId: () => undefined, event: (body) => { events.push(body) }, turnEnded: () => undefined, forkMissing: () => undefined, failed: () => undefined,
    permission: async (request) => {
      asked.push(request)
      return answer
    },
  }
  return { sink, asked, events }
}

function context(policy: Partial<AgentTaskPolicy>, jamatTools: ClaudeTaskPolicyContext['jamatTools'] = []): ClaudeTaskPolicyContext {
  return { policy: { shell: 'allow', writes: 'any', approvals: 'ask', ...policy }, cwd: root, jamatTools }
}

describe('ClaudeTaskPolicy', () => {
  it('denies an edit outside the write paths without asking, reports write-refused, and allows one inside (WS-AGT-15)', async () => {
    const { sink, asked, events } = sinkAnswering({ allow: true })
    const paths = context({ writes: { paths: [join(root, 'src')] } })
    expect(await ClaudeTaskPolicy.decide(paths, 'Edit', { file_path: join(root, 'other', 'a.ts') }, sink))
      .toMatchObject({ behavior: 'deny' })
    expect(await ClaudeTaskPolicy.decide(paths, 'Write', { file_path: join(root, 'src', '..', 'b.ts') }, sink))
      .toMatchObject({ behavior: 'deny' })
    expect(await ClaudeTaskPolicy.decide(paths, 'Edit', { file_path: join(root, 'src', 'deep', 'a.ts') }, sink))
      .toMatchObject({ behavior: 'allow' })
    expect(await ClaudeTaskPolicy.decide(paths, 'Edit', { file_path: join('src', 'relative.ts') }, sink))
      .toMatchObject({ behavior: 'allow' })
    expect(asked).toEqual([])
    expect(events).toEqual([
      { kind: 'write-refused', path: join(root, 'other', 'a.ts') },
      { kind: 'write-refused', path: join(root, 'b.ts') },
    ])
  })

  it('asks before a shell command under shell ask and allows it once the sink allows', async () => {
    const { sink, asked } = sinkAnswering({ allow: true })
    expect(await ClaudeTaskPolicy.decide(context({ shell: 'ask' }), 'Bash', { command: 'svn status' }, sink))
      .toEqual({ behavior: 'allow', updatedInput: { command: 'svn status' } })
    expect(asked).toEqual([{ tool: 'Bash', summary: 'svn status' }])
    const denied = sinkAnswering({ allow: false, reason: 'The person denied it' })
    expect(await ClaudeTaskPolicy.decide(context({ shell: 'ask' }), 'PowerShell', { command: 'ls' }, denied.sink))
      .toEqual({ behavior: 'deny', message: 'The person denied it' })
  })

  it('denies shell commands and writes by policy and lists them as disallowed', async () => {
    const { sink, asked } = sinkAnswering({ allow: true })
    const none = context({ shell: 'deny', writes: 'none' })
    expect(await ClaudeTaskPolicy.decide(none, 'Bash', { command: 'rm -rf .' }, sink)).toMatchObject({ behavior: 'deny' })
    expect(await ClaudeTaskPolicy.decide(none, 'Write', { file_path: join(root, 'a.ts') }, sink)).toMatchObject({ behavior: 'deny' })
    expect(asked).toEqual([])
    expect(ClaudeTaskPolicy.disallowedOf(none.policy)).toEqual(['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit'])
    expect(ClaudeTaskPolicy.disallowedOf(context({ shell: 'ask' }).policy)).toEqual([])
  })

  it('allows the task\'s own Jamat tools, denies another and sends every other tool to the approvals', async () => {
    const { sink, asked } = sinkAnswering({ allow: true })
    const tools = context({}, ['operator_ask'])
    expect(await ClaudeTaskPolicy.decide(tools, 'mcp__jamat__operator_ask', { question: 'Which?' }, sink)).toMatchObject({ behavior: 'allow' })
    expect(await ClaudeTaskPolicy.decide(tools, 'mcp__jamat__conflict_decide', {}, sink)).toMatchObject({ behavior: 'deny' })
    expect(asked).toEqual([])
    expect(await ClaudeTaskPolicy.decide(tools, 'WebFetch', { url: 'https://example.com' }, sink)).toMatchObject({ behavior: 'allow' })
    expect(asked).toEqual([{ tool: 'WebFetch', summary: 'https://example.com' }])
  })
})
