import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AgentTaskPermissionAnswer, AgentTaskSink } from '../agentTaskDriver.types'
import { CodexTaskPolicy } from './codexTaskPolicy'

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

describe('CodexTaskPolicy', () => {
  it('enforces allow, deny and ask shell policies', async () => {
    const { sink, asked } = sinkAnswering({ allow: false, reason: 'denied' })
    expect(await CodexTaskPolicy.command({ shell: 'allow', writes: 'any', approvals: 'ask' }, 'svn status', sink)).toEqual({ decision: 'accept' })
    expect(await CodexTaskPolicy.command({ shell: 'deny', writes: 'any', approvals: 'ask' }, 'svn status', sink)).toEqual({ decision: 'decline' })
    expect(asked).toEqual([])
    expect(await CodexTaskPolicy.command({ shell: 'ask', writes: 'any', approvals: 'ask' }, 'svn status', sink)).toEqual({ decision: 'decline' })
    expect(asked).toEqual([{ tool: 'shell', summary: 'svn status' }])
  })

  it('declines writes outside policy paths and emits write-refused events (WS-AGT-15)', () => {
    const root = process.platform === 'win32' ? 'C:\\work' : '/work'
    const { sink, events } = sinkAnswering({ allow: true })
    const context = { policy: { shell: 'deny' as const, writes: { paths: [join(root, 'src')] }, approvals: 'ask' as const }, cwd: root, jamatTools: [] }
    expect(CodexTaskPolicy.fileChange(context, [join(root, 'other', 'a.ts')], sink)).toEqual({ decision: 'decline' })
    expect(CodexTaskPolicy.fileChange(context, [join(root, 'src', 'ok.ts')], sink)).toEqual({ decision: 'accept' })
    expect(events).toEqual([{ kind: 'write-refused', path: join(root, 'other', 'a.ts') }])
  })
})
