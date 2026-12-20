import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ConfigStore } from '../../../lib-orchestrator/configStore/configStore'
import { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlPeerConst } from '../../../lib-orchestrator/remoteControl/remoteControlPeerProtocol'
import { TimedSessionsStore } from '../../../lib-orchestrator/timedSessions/timedSessionsStore'
import { TimedSessionsManager } from './timedSessionsManager'
import { TimedSessionsOperations } from './timedSessionsOperations'

describe('TimedSessionsOperations', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const dir of dirs.splice(0))
      await rm(dir, { recursive: true, force: true })
  })

  it('registers all 9 local-only timedSessions.* operations and rejects unknown keys', async () => {
    const root = await mkdtemp(join(tmpdir(), 'jamat-timed-ops-'))
    dirs.push(root)
    const configStore = ConfigStore.load(join(root, 'config'), {
      snapshotsDirectory: join(root, 'snapshots'),
      report: () => undefined,
    })
    const store = new TimedSessionsStore({ directory: join(root, 'timed'), report: () => undefined })
    const manager = new TimedSessionsManager({
      configStore,
      store,
      sessions: {
        snapshot: () => ({
          revision: 1,
          reconciled: true,
          host: { presence: 'running', hostVersion: '1', hostInstanceId: 'h1', liveCount: 0, lastStartError: null },
          categories: [],
          sessions: [],
          orphans: [],
        }),
        createSession: async () => ({ ok: true, value: { sessionId: 's1', tabTitle: '101 - Test' } }),
        closeSession: async () => ({ ok: true, value: undefined }),
      },
      onChanged: () => undefined,
      report: () => undefined,
    })

    const registry = new RemoteControlRegistry({ onError: () => undefined })
    new TimedSessionsOperations(manager).register(registry)

    const expectedOps = [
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
    ]
    for (const opName of expectedOps) {
      expect(registry.names()).toContain(opName)
      expect(RemoteControlPeerConst.controlOperations).not.toContain(opName)
    }

    const cliContext = { callerId: 'cli-1', callerKind: 'local-cli' as const, allowedOperations: registry.names() }
    const winContext = { callerId: 'win-main', callerKind: 'window' as const, allowedOperations: registry.names() }

    const preview = await registry.execute({
      protocol: 'appjamat-v3-control.v1',
      requestId: 'r1',
      operation: 'timedSessions.preview',
      body: { schedule: { kind: 'daily', hour: 7, minute: 30 }, timezone: 'UTC', count: 3 },
    }, cliContext)
    expect(preview.ok).toBe(true)

    const badBody = await registry.execute({
      protocol: 'appjamat-v3-control.v1',
      requestId: 'r2',
      operation: 'timedSessions.list',
      body: { extraKey: true },
    }, cliContext)
    expect(badBody.ok).toBe(false)
    if (!badBody.ok) expect(badBody.error.code).toBe('invalid-request')

    const created = await registry.execute({
      protocol: 'appjamat-v3-control.v1',
      requestId: 'r3',
      operationId: 'op-create-1',
      operation: 'timedSessions.create',
      body: {
        schedule: {
          name: 'Daily test',
          schedule: { kind: 'daily', hour: 8, minute: 0 },
          target: { mode: 'adHoc', path: root },
          isolation: { mode: 'wc' },
          launch: { agentId: 'claude', prompt: 'Hello', openTab: false },
          policies: { onOverlap: 'skip', onMissed: { mode: 'skip' } },
        },
      },
    }, cliContext)
    expect(created.ok).toBe(true)
    if (created.ok) {
      const value = created.value as { schedule: { id: string; origin?: { kind: string } } }
      expect(value.schedule.id).toBe('daily-test')
      expect(value.schedule.origin?.kind).toBe('cli')
    }

    const run = await registry.execute({
      protocol: 'appjamat-v3-control.v1',
      requestId: 'r4',
      operationId: 'op-run-1',
      operation: 'timedSessions.runNow',
      body: { scheduleId: 'daily-test' },
    }, winContext)
    expect(run.ok).toBe(true)

    const history = await registry.execute({
      protocol: 'appjamat-v3-control.v1',
      requestId: 'r5',
      operation: 'timedSessions.history',
      body: { scheduleId: 'daily-test', limit: 10 },
    }, winContext)
    expect(history.ok).toBe(true)
    if (history.ok) {
      const value = history.value as { runs: readonly { status: string }[] }
      expect(value.runs).toHaveLength(1)
      expect(value.runs[0]?.status).toBe('started')
    }

    const closeMissing = await registry.execute({
      protocol: 'appjamat-v3-control.v1',
      requestId: 'r6',
      operationId: 'op-close-1',
      operation: 'timedSessions.close',
      body: { sessionId: 'unknown-session' },
    }, cliContext)
    expect(closeMissing.ok).toBe(false)
    if (!closeMissing.ok) expect(closeMissing.error.code).toBe('not-found')

    const closeExtraKey = await registry.execute({
      protocol: 'appjamat-v3-control.v1',
      requestId: 'r7',
      operationId: 'op-close-2',
      operation: 'timedSessions.close',
      body: { sessionId: 's1', extra: 1 },
    }, cliContext)
    expect(closeExtraKey.ok).toBe(false)
    if (!closeExtraKey.ok) expect(closeExtraKey.error.code).toBe('invalid-request')
  })
})
