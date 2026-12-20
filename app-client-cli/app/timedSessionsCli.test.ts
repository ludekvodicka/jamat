import { describe, expect, it, vi } from 'vitest'

import type { RemoteControlDescriptor, RemoteControlRequestUnion } from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import { RemoteControlConst } from '../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { AppClientCli } from './app'

function makeDescriptor(registryOperations: string[] = [
  'timedSessions.list',
  'timedSessions.get',
  'timedSessions.preview',
  'timedSessions.create',
  'timedSessions.update',
  'timedSessions.delete',
  'timedSessions.setEnabled',
  'timedSessions.runNow',
  'timedSessions.close',
  'timedSessions.history',
]): RemoteControlDescriptor {
  return {
    schemaVersion: 1,
    protocol: RemoteControlConst.protocol,
    configIdentity: '11111111-1111-4111-8111-111111111111',
    runtimeChannel: 'development',
    instanceId: 'inst-1',
    pid: 1234,
    startedAt: 1,
    applicationVersion: '3.25.0',
    address: '127.0.0.1',
    port: 43210,
    token: 'tok',
    operations: [...RemoteControlConst.descriptorOperations],
    optionalOperations: ['agents.describe', 'accounts.list'],
    registryOperations,
    websocket: true,
  }
}

describe('app-client-cli timed-sessions', () => {
  function runCli(argv: string[], options?: {
    env?: NodeJS.ProcessEnv
    readMessage?: (file: string) => string
    descriptor?: RemoteControlDescriptor
    execute?: (request: RemoteControlRequestUnion) => Promise<unknown>
  }) {
    const out: string[] = []
    const requests: RemoteControlRequestUnion[] = []
    const cli = new AppClientCli(argv, {
      env: options?.env ?? {},
      cwd: () => 'D:/Work/Ai/SecurityAudits',
      readMessage: options?.readMessage ?? (() => 'Prompt from file'),
      discover: () => ({ ok: true, value: options?.descriptor ?? makeDescriptor() }),
      client: () => ({
        execute: async (request) => {
          requests.push(request)
          if (options?.execute) return await options.execute(request) as never
          if (request.operation === 'agents.describe')
            return {
              protocol: RemoteControlConst.protocol,
              requestId: request.requestId,
              operation: request.operation,
              operationId: null,
              ok: true,
              value: {
                agents: [
                  { agentId: 'claude', configuredModel: 'opus', models: [{ id: 'opus', label: 'Opus', kind: 'alias', context: 200_000, efforts: ['low', 'medium', 'high', 'xhigh'] }] },
                  { agentId: 'codex', configuredModel: 'gpt-5.6-sol', models: [{ id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', kind: 'version', context: 272_000, efforts: ['high'] }] },
                ],
              },
            }
          if (request.operation === 'accounts.list')
            return {
              protocol: RemoteControlConst.protocol,
              requestId: request.requestId,
              operation: request.operation,
              operationId: null,
              ok: true,
              value: [{ agentId: 'claude', accountId: 'mhc-acct-1', label: 'MHC-Claude', state: 'active' }],
            } as unknown as never
          return {
            protocol: RemoteControlConst.protocol,
            requestId: request.requestId,
            operation: request.operation,
            operationId: request.operationId ?? null,
            ok: true,
            value: { ok: true },
          } as unknown as never
        },
        executeLocal: vi.fn(),
        executeRemote: vi.fn(),
        watchEvents: vi.fn(),
      }),
      requestId: () => 'req-1',
      operationId: () => 'op-1',
      write: (line) => out.push(line),
    })
    return { cli, out, requests }
  }

  it('creates a weekly schedule with --from-self, pinned account label lookup, and agents.describe validation', async () => {
    const { cli, out, requests } = runCli([
      'timed-sessions', 'create',
      '--from-self',
      '--name', 'Morning MHC security scan',
      '--weekly', 'mo,tu,we,th,fr',
      '--at', '07:30',
      '--agent', 'claude',
      '--model', 'opus',
      '--effort', 'high',
      '--account', 'MHC-Claude',
      '--title', 'Morning MHC scan {date}',
      '--color', 'teal',
      '--group', 'pinned',
      '--on-overlap', 'skip',
      '--missed-policy', 'catch-up',
      '--missed-window-hours', '12',
      '--prompt', 'Run morning MHC report.',
    ], {
      env: { JAMAT_V3_SESSION_ID: '11111111-1111-4111-8111-111111111111' },
    })

    const code = await cli.run()
    expect(code).toBe(0)
    expect(requests.map((r) => r.operation)).toEqual(['accounts.list', 'agents.describe', 'timedSessions.create'])
    const createReq = requests[2] as unknown as { body: { fromSessionId: string; schedule: Record<string, unknown> } }
    expect(createReq.body.fromSessionId).toBe('11111111-1111-4111-8111-111111111111')
    expect(createReq.body.schedule).toMatchObject({
      name: 'Morning MHC security scan',
      enabled: true,
      schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], hour: 7, minute: 30 },
      isolation: { mode: 'wc' },
      launch: {
        agentId: 'claude',
        model: 'opus',
        effort: 'high',
        account: { mode: 'pinned', accountId: 'mhc-acct-1' },
        color: 'teal',
        groupId: 'pinned',
        openTab: false,
      },
      policies: {
        onOverlap: 'skip',
        onMissed: { mode: 'catch-up', maxWindowMinutes: 720 },
      },
    })
    expect(JSON.parse(out[0]!).ok).toBe(true)
  })

  it('supports --cron, --worktree, --prompt-file, --account auto, and --disabled', async () => {
    const { cli, requests } = runCli([
      'timed-sessions', 'create',
      '--category-id', 'ai',
      '--project-path', 'D:/Work/Ai/SecurityAudits',
      '--name', 'Weekly CVE audit',
      '--cron', '0 8 * * 1',
      '--worktree', 'weekly-cve',
      '--agent', 'claude',
      '--account', 'auto',
      '--prompt-file', 'prompt.md',
      '--open-tab',
      '--disabled',
    ], {
      readMessage: () => 'Audit CVEs weekly.',
    })

    const code = await cli.run()
    expect(code).toBe(0)
    const createReq = requests[0] as unknown as { body: { schedule: Record<string, unknown> } }
    expect(createReq.body.schedule).toMatchObject({
      enabled: false,
      schedule: { kind: 'cron', expression: '0 8 * * 1' },
      isolation: { mode: 'wt', slugPrefix: 'weekly-cve' },
      launch: {
        agentId: 'claude',
        account: { mode: 'auto' },
        prompt: 'Audit CVEs weekly.',
        openTab: true,
      },
    })
  })

  it('rejects unknown model against agents.describe before creating', async () => {
    const { cli, out, requests } = runCli([
      'timed-sessions', 'create',
      '--directory', 'D:/Work/Ai/SecurityAudits',
      '--name', 'Bad model test',
      '--daily', '--at', '08:00',
      '--agent', 'codex',
      '--model', 'gpt-5.2',
      '--prompt', 'Test',
    ])

    const code = await cli.run()
    expect(code).toBe(2)
    expect(requests.map((r) => r.operation)).toEqual(['agents.describe'])
    expect(JSON.parse(out[0]!).error.detail).toContain('gpt-5.2')
  })

  it('merges partial fields on timed-sessions update and supports list/get/enable/disable/pause-all/resume-all/run/history/preview/delete', async () => {
    const existingSchedule = {
      id: 'mhc-morning-scan',
      name: 'Morning MHC security scan',
      enabled: true,
      schedule: { kind: 'daily', hour: 7, minute: 30 },
      timezone: 'local',
      target: { mode: 'adHoc', path: 'D:/Work/Ai/SecurityAudits' },
      isolation: { mode: 'wc' },
      launch: { agentId: 'claude', model: 'opus', prompt: 'Old prompt', openTab: false },
      policies: { onOverlap: 'skip', onMissed: { mode: 'catch-up', maxWindowMinutes: 720 } },
    }
    const { cli, requests } = runCli([
      'timed-sessions', 'update',
      '--id', 'mhc-morning-scan',
      '--daily', '--at', '08:15',
      '--prompt', 'New prompt',
    ], {
      execute: async (req) => ({
        protocol: RemoteControlConst.protocol,
        requestId: req.requestId,
        operation: req.operation,
        operationId: req.operationId ?? null,
        ok: true,
        value: (req.operation as string) === 'timedSessions.get' ? { schedule: existingSchedule } : { schedule: existingSchedule },
      }),
    })

    expect(await cli.run()).toBe(0)
    expect(requests.map((r) => r.operation)).toEqual(['timedSessions.get', 'timedSessions.update'])
    const updateBody = (requests[1] as unknown as { body: { schedule: Record<string, unknown> } }).body.schedule
    expect(updateBody.schedule).toEqual({ kind: 'daily', hour: 8, minute: 15 })
    expect((updateBody.launch as Record<string, unknown>).prompt).toBe('New prompt')

    for (const [argv, expectedOp] of [
      [['timed-sessions', 'list'], 'timedSessions.list'],
      [['timed-sessions', 'get', '--id', 's1'], 'timedSessions.get'],
      [['timed-sessions', 'enable', '--id', 's1'], 'timedSessions.setEnabled'],
      [['timed-sessions', 'disable', '--id', 's1'], 'timedSessions.setEnabled'],
      [['timed-sessions', 'pause-all'], 'timedSessions.setEnabled'],
      [['timed-sessions', 'resume-all'], 'timedSessions.setEnabled'],
      [['timed-sessions', 'run', '--id', 's1'], 'timedSessions.runNow'],
      [['timed-sessions', 'delete', '--id', 's1'], 'timedSessions.delete'],
      [['timed-sessions', 'history', '--id', 's1', '--limit', '10'], 'timedSessions.history'],
      [['timed-sessions', 'preview', '--cron', '0 8 * * 1', '--count', '3'], 'timedSessions.preview'],
    ] as const) {
      const sub = runCli([...argv])
      expect(await sub.cli.run(), argv.join(' ')).toBe(0)
      expect(sub.requests[0]?.operation).toBe(expectedOp)
    }
  })

  it('returns unavailable when controller does not advertise timedSessions.*', async () => {
    const { cli, out } = runCli(['timed-sessions', 'list'], { descriptor: makeDescriptor([]) })
    expect(await cli.run()).toBe(6)
    expect(JSON.parse(out[0]!).error.code).toBe('unavailable')
  })

  it('accepts --on-overlap replace-completed on create and update and rejects unknown values', async () => {
    const created = runCli([
      'timed-sessions', 'create',
      '--directory', 'D:/Work/Tools',
      '--name', 'Jenkins tickets',
      '--cron', '30 7,13 * * 1-5',
      '--agent', 'antigravity',
      '--on-overlap', 'replace-completed',
      '--missed-policy', 'catch-up',
      '--missed-window-hours', '4',
      '--prompt', 'Sort Jenkins tickets.',
    ])
    expect(await created.cli.run()).toBe(0)
    const createBody = (created.requests[0] as unknown as { body: { schedule: { policies: { onOverlap: string; onMissed: unknown } } } }).body.schedule
    expect(createBody.policies).toEqual({ onOverlap: 'replace-completed', onMissed: { mode: 'catch-up', maxWindowMinutes: 240 } })

    const existingSchedule = {
      id: 'jenkins-tickets',
      name: 'Jenkins tickets',
      enabled: true,
      schedule: { kind: 'cron', expression: '30 7,13 * * 1-5' },
      timezone: 'local',
      target: { mode: 'adHoc', path: 'D:/Work/Tools' },
      isolation: { mode: 'wc' },
      launch: { agentId: 'antigravity', prompt: 'Sort Jenkins tickets.', openTab: false },
      policies: { onOverlap: 'skip', onMissed: { mode: 'catch-up', maxWindowMinutes: 240 } },
    }
    const updated = runCli([
      'timed-sessions', 'update',
      '--id', 'jenkins-tickets',
      '--on-overlap', 'replace-completed',
    ], {
      execute: async (req) => ({
        protocol: RemoteControlConst.protocol,
        requestId: req.requestId,
        operation: req.operation,
        operationId: req.operationId ?? null,
        ok: true,
        value: { schedule: existingSchedule },
      }),
    })
    expect(await updated.cli.run()).toBe(0)
    const updateBody = (updated.requests[1] as unknown as { body: { schedule: { policies: { onOverlap: string } } } }).body.schedule
    expect(updateBody.policies.onOverlap).toBe('replace-completed')

    const bad = runCli([
      'timed-sessions', 'create',
      '--directory', 'D:/Work/Tools',
      '--name', 'Bad overlap',
      '--daily', '--at', '08:00',
      '--agent', 'antigravity',
      '--on-overlap', 'replace-all',
      '--prompt', 'Test',
    ])
    expect(await bad.cli.run()).toBe(2)
    expect(JSON.parse(bad.out[0]!).error.detail).toContain('replace-completed')
  })

  it('handles --auto-close / --no-auto-close on create and update and preserves existing value on update', async () => {
    const withFlag = runCli([
      'timed-sessions', 'create',
      '--directory', 'D:/Work/Tools',
      '--name', 'Auto close on',
      '--daily', '--at', '08:00',
      '--agent', 'claude',
      '--auto-close',
      '--prompt', 'Check build.',
    ])
    expect(await withFlag.cli.run()).toBe(0)
    const createdWith = (withFlag.requests[0] as unknown as { body: { schedule: { policies: Record<string, unknown> } } }).body.schedule
    expect(createdWith.policies.autoClose).toBe(true)

    const withoutFlag = runCli([
      'timed-sessions', 'create',
      '--directory', 'D:/Work/Tools',
      '--name', 'Auto close off',
      '--daily', '--at', '08:00',
      '--agent', 'claude',
      '--no-auto-close',
      '--prompt', 'Check build.',
    ])
    expect(await withoutFlag.cli.run()).toBe(0)
    const createdWithout = (withoutFlag.requests[0] as unknown as { body: { schedule: { policies: Record<string, unknown> } } }).body.schedule
    expect('autoClose' in createdWithout.policies).toBe(false)

    const conflict = runCli([
      'timed-sessions', 'create',
      '--directory', 'D:/Work/Tools',
      '--name', 'Conflict',
      '--daily', '--at', '08:00',
      '--agent', 'claude',
      '--auto-close',
      '--no-auto-close',
      '--prompt', 'Check build.',
    ])
    expect(await conflict.cli.run()).toBe(2)

    const existingWithAutoClose = {
      id: 'jenkins-tickets',
      name: 'Jenkins tickets',
      enabled: true,
      schedule: { kind: 'daily', hour: 8, minute: 0 },
      timezone: 'local',
      target: { mode: 'adHoc', path: 'D:/Work/Tools' },
      isolation: { mode: 'wc' },
      launch: { agentId: 'claude', prompt: 'Check build.', openTab: false },
      policies: { onOverlap: 'skip', onMissed: { mode: 'catch-up', maxWindowMinutes: 240 }, autoClose: true },
    }
    const stubExisting = async (req: RemoteControlRequestUnion) => ({
      protocol: RemoteControlConst.protocol,
      requestId: req.requestId,
      operation: req.operation,
      operationId: req.operationId ?? null,
      ok: true,
      value: { schedule: existingWithAutoClose },
    })

    // Update without either flag preserves autoClose: true.
    const kept = runCli(['timed-sessions', 'update', '--id', 'jenkins-tickets', '--name', 'Jenkins renamed'], { execute: stubExisting })
    expect(await kept.cli.run()).toBe(0)
    const keptPolicies = (kept.requests[1] as unknown as { body: { schedule: { policies: Record<string, unknown> } } }).body.schedule.policies
    expect(keptPolicies.autoClose).toBe(true)

    // Update with --no-auto-close removes autoClose.
    const turnedOff = runCli(['timed-sessions', 'update', '--id', 'jenkins-tickets', '--no-auto-close'], { execute: stubExisting })
    expect(await turnedOff.cli.run()).toBe(0)
    const offPolicies = (turnedOff.requests[1] as unknown as { body: { schedule: { policies: Record<string, unknown> } } }).body.schedule.policies
    expect('autoClose' in offPolicies).toBe(false)

    // Update with --auto-close turns it on.
    const existingWithout = { ...existingWithAutoClose, policies: { onOverlap: 'skip', onMissed: { mode: 'skip' } } }
    const turnedOn = runCli(['timed-sessions', 'update', '--id', 'jenkins-tickets', '--auto-close'], {
      execute: async (req) => ({
        protocol: RemoteControlConst.protocol,
        requestId: req.requestId,
        operation: req.operation,
        operationId: req.operationId ?? null,
        ok: true,
        value: { schedule: existingWithout },
      }),
    })
    expect(await turnedOn.cli.run()).toBe(0)
    const onPolicies = (turnedOn.requests[1] as unknown as { body: { schedule: { policies: Record<string, unknown> } } }).body.schedule.policies
    expect(onPolicies.autoClose).toBe(true)
  })

  it('plans timed-sessions close with --self or --session-id and refuses invalid selectors', async () => {
    const bySelf = runCli(['timed-sessions', 'close', '--self'], {
      env: { JAMAT_V3_SESSION_ID: 'sess-self-1' },
    })
    expect(await bySelf.cli.run()).toBe(0)
    expect(bySelf.requests[0]).toMatchObject({ operation: 'timedSessions.close', body: { sessionId: 'sess-self-1' } })

    const byId = runCli(['timed-sessions', 'close', '--session-id', 'sess-explicit-2'])
    expect(await byId.cli.run()).toBe(0)
    expect(byId.requests[0]).toMatchObject({ operation: 'timedSessions.close', body: { sessionId: 'sess-explicit-2' } })

    const missingBoth = runCli(['timed-sessions', 'close'])
    expect(await missingBoth.cli.run()).toBe(2)

    const both = runCli(['timed-sessions', 'close', '--self', '--session-id', 'sess-1'], {
      env: { JAMAT_V3_SESSION_ID: 'sess-self-1' },
    })
    expect(await both.cli.run()).toBe(2)

    const selfNoEnv = runCli(['timed-sessions', 'close', '--self'])
    expect(await selfNoEnv.cli.run()).toBe(2)
  })
})
