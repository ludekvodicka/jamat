import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import type { AgentTaskToolAnswer } from '../agentTasksApi.types'
import type { JamatToolName } from '../jamatTools'
import { JamatMcpServer } from './jamatMcpServer'

async function connected(tools: readonly JamatToolName[], answer: AgentTaskToolAnswer = { ok: true, text: 'done' }):
  Promise<{ client: Client; calls: { tool: JamatToolName; input: unknown }[] }> {
  const calls: { tool: JamatToolName; input: unknown }[] = []
  const server = JamatMcpServer.create({ tools, call: async (tool, input) => {
    calls.push({ tool, input })
    return answer
  } })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1.0.0' })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
  return { client, calls }
}

describe('JamatMcpServer', () => {
  it('lists exactly the tools named at start', async () => {
    const { client } = await connected(['operator_ask', 'conflict_decide'])
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(['conflict_decide', 'operator_ask'])
  })

  it('forwards a call to the caller and returns its text', async () => {
    const { client, calls } = await connected(['operator_ask'])
    const result = await client.callTool({ name: 'operator_ask', arguments: { question: 'Keep mine?' } })
    expect(calls).toEqual([{ tool: 'operator_ask', input: { question: 'Keep mine?' } }])
    expect(result).toEqual({ content: [{ type: 'text', text: 'done' }] })
  })

  it('answers a refusal with isError', async () => {
    const { client } = await connected(['operator_ask'], { ok: false, text: 'Refused' })
    expect(await client.callTool({ name: 'operator_ask', arguments: { question: 'Keep mine?' } }))
      .toEqual({ content: [{ type: 'text', text: 'Refused' }], isError: true })
  })

  it('never reaches the caller for an unnamed tool or an input its schema refuses', async () => {
    const { client, calls } = await connected(['operator_ask'])
    const unnamed = await client.callTool({ name: 'conflict_decide', arguments: { path: 'a', option: 'merged', reason: 'r' } }).catch((error: unknown) => error)
    expect(unnamed).toMatchObject({ isError: true })
    expect(await client.callTool({ name: 'operator_ask', arguments: { question: '' } })).toMatchObject({ isError: true })
    expect(calls).toEqual([])
  })
})
