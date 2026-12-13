import { expect, test } from 'vitest'

import type { JamatMcpServerOptions } from '../../lib-orchestrator/agentTasks/jamatMcpView'
import type { RemoteControlDescriptor, RemoteControlRequest } from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { JamatMcpApp, type JamatMcpAppDeps } from './app'

const argv = ['--config-identity', 'cfg', '--channel', 'production', '--task', 'task-1', '--tools', 'operator_ask,conflict_decide']
const descriptor = { address: '127.0.0.1', port: 1, token: 'control' } as RemoteControlDescriptor

function deps(overrides: Partial<JamatMcpAppDeps> = {}): {
  deps: JamatMcpAppDeps; errors: string[]; reads: string[]; requests: RemoteControlRequest<'agentTasks.tool'>[]; served: JamatMcpServerOptions[]
} {
  const errors: string[] = []
  const reads: string[] = []
  const requests: RemoteControlRequest<'agentTasks.tool'>[] = []
  const served: JamatMcpServerOptions[] = []
  return {
    errors, reads, requests, served,
    deps: {
      env: { JAMAT_V3_TASK_TOKEN: 'task-token' },
      stderr: (text) => { errors.push(text) },
      descriptor: (configIdentity, channel) => {
        reads.push(`${configIdentity}/${channel}`)
        return { ok: true, value: descriptor }
      },
      execute: async (_descriptor, request) => {
        requests.push(request)
        return { protocol: request.protocol, requestId: request.requestId, operation: request.operation, operationId: request.operationId ?? null,
          ok: true, value: { ok: true, text: 'Your question waits for the person.' } }
      },
      serve: async (options) => { served.push(options) },
      ...overrides,
    },
  }
}

test('an unknown argument exits 2 naming it, before the token or anything else is read', async () => {
  const run = deps({ env: {} })
  expect(await JamatMcpApp.run([...argv, '--bogus', 'x'], run.deps)).toBe(2)
  expect(run.errors).toStrictEqual(['Unknown argument --bogus\n'])
  expect(run.reads).toStrictEqual([])
  expect(run.served).toStrictEqual([])
})

test('no token exits 2 before any read', async () => {
  const run = deps({ env: {} })
  expect(await JamatMcpApp.run(['--task', 't', '--config-identity', 'x', '--channel', 'y'], run.deps)).toBe(2)
  expect(run.errors).toStrictEqual(['JAMAT_V3_TASK_TOKEN is missing\n'])
  expect(run.reads).toStrictEqual([])
  expect(run.served).toStrictEqual([])
})

test('a value it cannot use exits 2 once the token is there', async () => {
  const run = deps()
  expect(await JamatMcpApp.run(['--config-identity', 'cfg', '--channel', 'y', '--task', 't', '--tools', 'operator_ask'], run.deps)).toBe(2)
  expect(run.errors).toStrictEqual(['Argument --channel must be production or development, not y\n'])
  const tools = deps()
  expect(await JamatMcpApp.run(['--config-identity', 'cfg', '--channel', 'production', '--task', 't', '--tools', 'shell'], tools.deps)).toBe(2)
  expect(tools.errors).toStrictEqual(['Argument --tools names an unknown Jamat tool "shell"\n'])
})

test('serves the named tools without reading the instance, and a call reaches the control client as agentTasks.tool', async () => {
  const run = deps()
  expect(await JamatMcpApp.run(argv, run.deps)).toBe(0)
  expect(run.served.map((options) => options.tools)).toStrictEqual([['operator_ask', 'conflict_decide']])
  expect(run.reads).toStrictEqual([])
  const answer = await run.served[0]!.call('operator_ask', { question: 'Keep mine?' })
  expect(answer).toStrictEqual({ ok: true, text: 'Your question waits for the person.' })
  expect(run.reads).toStrictEqual(['cfg/production'])
  expect(run.requests.length).toBe(1)
  const request = run.requests[0]!
  expect(request.operation).toBe('agentTasks.tool')
  expect(typeof request.operationId).toBe('string')
  expect(request.body).toStrictEqual({ taskId: 'task-1', token: 'task-token', tool: 'operator_ask', input: { question: 'Keep mine?' } })
  expect(!argv.includes('task-token')).toBeTruthy()
})

test('no descriptor or a refused request is a tool error', async () => {
  const missing = deps({ descriptor: () => ({ ok: false, error: { code: 'unavailable', detail: 'No running AppClientUI control descriptor is published' } }) })
  await JamatMcpApp.run(argv, missing.deps)
  expect(await missing.served[0]!.call('operator_ask', { question: 'Why?' })).toStrictEqual({ ok: false, text: 'Jamat could not take the call: No running AppClientUI control descriptor is published' })
  expect(missing.requests).toStrictEqual([])
  const refused = deps({ execute: async (_descriptor, request) => ({ protocol: request.protocol, requestId: request.requestId, operation: request.operation,
    operationId: request.operationId ?? null, ok: false, error: { code: 'unavailable', detail: 'Agent task tools are not served by this build' } }) })
  await JamatMcpApp.run(argv, refused.deps)
  expect(await refused.served[0]!.call('conflict_decide', {})).toStrictEqual({ ok: false, text: 'Jamat could not take the call: Agent task tools are not served by this build' })
})
