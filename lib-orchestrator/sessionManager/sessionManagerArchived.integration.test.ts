import { describe, expect, it, vi } from 'vitest'
import type { RuntimeInspectResult, RuntimeRef } from '../../app-host/app/wire/hostWire.js'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HostDescriptorPaths } from '../hostClient/hostDescriptorPaths'
import { CommandInvoker } from '../shared/commandInvoker'
import { OrchestratorPaths } from '../shared/orchestratorPaths'
import { SvnInvoker } from '../svn/svnInvoker'
import { SvnWorktreeManager } from '../svn/svnWorktreeManager'
import { WorktreeLease } from '../worktrees/worktreeLease'
import type { SessionRecord } from './records/sessionRecord.types'
import { SessionManager } from './sessionManager'
import { SessionRecordsArchive } from './records/sessionRecordsArchive'
import { WorkFixtures } from './workState/fixtures/workFixtures'
import { ScreenTail } from './workState/screenTail'
import { createSessionManagerFixture, type World } from './fixtures/sessionManagerFixture'

describe('lib-orchestrator/sessionManager/sessionManager', () => {
  const { runtime, writable, reconciled, world, clientOf, valueOf, sessionOf, recordsFileOf, seedRecords, recordOf, storedRecord } = createSessionManagerFixture()

  describe('archived records', () => {
    function archiveFileOf(context: World): string {
      return SessionRecordsArchive.fileOf(recordsFileOf(context))
    }

    function seedArchive(context: World, records: SessionRecord[]): void {
      writeFileSync(archiveFileOf(context), JSON.stringify({ schemaVersion: 1, savedAt: 1, records }), 'utf8')
    }

    it('lists archived agent sessions in history and counts their numbers, but leaves them out of the snapshot', async () => {
      const context = await world()
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      seedRecords(context, [recordOf(context, 'active', { endedAt: 3_000 })])
      seedArchive(context, [recordOf(context, 'archived', { kind: 'agent', directory, title: '041 - old work', endedAt: 2_000,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'old-native' } })])
      const client = clientOf(context)

      expect((await client.manager.localHistory()).map((row) => [row.nativeSessionId, row.title])).toEqual([['old-native', '041 - old work']])
      expect(await client.manager.nextSessionNumber(directory.projectPath)).toEqual({ ok: true, value: { token: '042' } })
      expect(client.manager.snapshot().sessions.map((session) => session.sessionId)).toEqual(['active'])
      expect(client.manager.usageRecords().map((record) => record.nativeSessionId)).toContain('old-native')
    })

    it('resolves favorite records from active records and archive, including ad-hoc sessions, omitting shells', async () => {
      const context = await world()
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      const adHocPath = join(context.categoryRoot, '..', 'agent_extensions')
      seedRecords(context, [
        recordOf(context, 'live-agent', { kind: 'agent', directory, title: '001 - live', life: 'live',
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'nat-live' } }),
        recordOf(context, 'shell-row', { kind: 'shell', directory, title: 'plain shell' }),
      ])
      seedArchive(context, [
        recordOf(context, 'arch-project', { kind: 'agent', directory, title: '002 - archived', endedAt: 2_000,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'nat-arch' } }),
        recordOf(context, 'arch-adhoc', { kind: 'agent', directory: { mode: 'adHoc', path: adHocPath }, title: 'Ad-hoc notes', endedAt: 3_000,
          agent: { agentId: 'codex', launchMode: 'new', nativeSessionId: 'nat-adhoc' } }),
      ])
      const client = clientOf(context)

      const favorites = await client.manager.favoriteRecords(['live-agent', 'arch-project', 'arch-adhoc', 'shell-row', 'missing'])
      expect(favorites.map((row) => [row.sessionId, row.active, row.project.kind])).toEqual([
        ['live-agent', true, 'project'],
        ['arch-project', false, 'project'],
        ['arch-adhoc', false, 'adHoc'],
      ])
    })

    it('moves an archived session back to the records before it reopens it', async () => {
      const context = await world()
      context.publishDescriptor()
      seedRecords(context, [])
      seedArchive(context, [recordOf(context, 'archived', { title: 'old shell', endedAt: 2_000 })])
      const client = clientOf(context)
      await client.start()
      await writable(client)

      expect(await client.manager.reopenSession('archived')).toMatchObject({ ok: true })

      expect(storedRecord(context, 'archived')?.title).toBe('old shell')
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records).toEqual([])
      await vi.waitFor(() => expect(sessionOf(client, 'archived')?.life).toBe('live'), { timeout: 5_000 })
    }, 20_000)

    it('opens an archived agent session from history as the same session, back in the records', async () => {
      const context = await world()
      context.publishDescriptor()
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      seedRecords(context, [])
      seedArchive(context, [recordOf(context, 'archived-agent', { kind: 'agent', directory, title: '007 - old work', endedAt: 2_000,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'old-native' } })])
      const client = clientOf(context)
      await client.start()
      await writable(client)

      const references = valueOf(await client.manager.historyReferences(directory)).references
      expect(references.map((reference) => reference.sessionId)).toEqual(['archived-agent'])
      const opened = valueOf(await client.manager.openHistorySession({ directory, agentId: 'claude', nativeSessionId: 'old-native',
        providerName: 'Provider task', providerActive: false }))

      expect(opened.sessionId).toBe('archived-agent')
      expect(storedRecord(context, 'archived-agent')?.title).toBe('007 - old work')
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records).toEqual([])
    }, 20_000)

    it('forks an archived agent session or re-runs a retired-worktree archived session without stranding the archived row in active records', async () => {
      const context = await world()
      context.publishDescriptor()
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      seedRecords(context, [])
      seedArchive(context, [
        recordOf(context, 'archived-fork', {
          kind: 'agent',
          directory,
          title: '008 - fork source',
          endedAt: 2_000,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-fork-src' },
        }),
        recordOf(context, 'archived-retired', {
          kind: 'agent',
          directory,
          title: '009 - retired worktree',
          endedAt: 3_000,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-retired-wt' },
          retiredWorktree: {
            kind: 'svn',
            worktreePath: join(context.categoryRoot, 'Alpha', '.worktrees', 'done'),
            removedAt: 2_500,
            revisions: ['r99'],
          },
        }),
      ])
      const client = clientOf(context)
      await client.start()
      await writable(client)

      const forked = valueOf(await client.manager.openHistorySession({
        directory,
        agentId: 'claude',
        nativeSessionId: 'native-fork-src',
        providerName: 'Fork source',
        providerActive: false,
        action: 'fork',
      }))
      expect(forked.sessionId).not.toBe('archived-fork')
      expect(storedRecord(context, 'archived-fork')).toBeUndefined()
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records.map((r: SessionRecord) => r.sessionId)).toContain('archived-fork')

      const rerunRetired = valueOf(await client.manager.openHistorySession({
        directory,
        agentId: 'claude',
        nativeSessionId: 'native-retired-wt',
        providerName: 'Retired worktree',
        providerActive: false,
        action: 'rerun',
      }))
      expect(rerunRetired.sessionId).not.toBe('archived-retired')
      expect(storedRecord(context, 'archived-retired')).toBeUndefined()
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records.map((r: SessionRecord) => r.sessionId)).toContain('archived-retired')
    }, 20_000)

    it('prefers an active ended match over an archived match and still refuses rerunning a running session (V4)', async () => {
      const context = await world()
      context.publishDescriptor()
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      const hostId = context.host.descriptor().hostInstanceId
      context.runtimes.set('live-match', runtime('live-match', { alive: true }))
      seedRecords(context, [
        recordOf(context, 'active-ended', {
          kind: 'agent',
          directory,
          title: '015 - active ended',
          endedAt: 4_000,
          exitCode: 1,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'shared-native' },
        }),
        recordOf(context, 'live-match', {
          kind: 'agent',
          directory,
          title: '016 - live',
          life: 'live',
          binding: { hostInstanceId: hostId, generation: 1 },
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'running-native' },
        }),
      ])
      seedArchive(context, [
        recordOf(context, 'archived-older', {
          kind: 'agent',
          directory,
          title: '014 - archived older',
          endedAt: 9_000,
          completed: true,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'shared-native' },
        }),
      ])
      const client = clientOf(context)
      await client.start()
      await writable(client)

      const refused = await client.manager.openHistorySession({
        directory,
        agentId: 'claude',
        nativeSessionId: 'running-native',
        providerName: 'Running',
        providerActive: false,
        action: 'rerun',
      })
      expect(refused).toMatchObject({ ok: false, code: 'invalid-spec' })

      const opened = valueOf(await client.manager.openHistorySession({
        directory,
        agentId: 'claude',
        nativeSessionId: 'shared-native',
        providerName: 'Shared',
        providerActive: false,
        action: 'rerun',
      }))
      expect(opened.sessionId).toBe('active-ended')
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records.map((r: SessionRecord) => r.sessionId)).toEqual(['archived-older'])
    }, 20_000)

    it('migrates cleanly ended sessions on startup while keeping crashed and landed rows in the active snapshot', async () => {
      const context = await world()
      context.publishDescriptor()
      seedRecords(context, [
        recordOf(context, 'clean-legacy', { endedAt: Date.now() - 1_000, completed: true, stopRequested: true }),
        recordOf(context, 'crashed', { endedAt: Date.now() - 1_000, exitCode: 1 }),
        recordOf(context, 'landed-waiting', {
          endedAt: Date.now() - 1_000,
          completed: true,
          stopRequested: true,
          retiredWorktree: {
            kind: 'svn',
            worktreePath: join(context.categoryRoot, 'Alpha', '.worktrees', 'wt1'),
            ownerDir: join(context.categoryRoot, 'Alpha'),
            removedAt: Date.now() - 2_000,
            revisions: ['r42'],
            landed: [{ repository: 'http://svn.test/repo', revision: 42, label: 'receipt' }],
          },
        }),
      ])
      const client = clientOf(context)
      await client.start()
      await writable(client)

      await vi.waitFor(() => {
        expect(storedRecord(context, 'clean-legacy')).toBeUndefined()
        expect(client.manager.snapshot().sessions.map((session) => session.sessionId)).toEqual(['crashed', 'landed-waiting'])
      }, { timeout: 5_000 })
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records.map((record: SessionRecord) => record.sessionId)).toEqual(['clean-legacy'])

      // Second restart moves 0 additional records.
      await client.stop()
      const restarted = clientOf(context)
      await restarted.start()
      await writable(restarted)
      expect(restarted.manager.snapshot().sessions.map((session) => session.sessionId)).toEqual(['crashed', 'landed-waiting'])
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records.map((record: SessionRecord) => record.sessionId)).toEqual(['clean-legacy'])
    }, 20_000)

    it('auto-archives a clean exit on reconcile, accepts removeSession/eraseSession on archived ids, and guards live eraseSession', async () => {
      const context = await world()
      context.publishDescriptor()
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      const hostId = context.host.descriptor().hostInstanceId
      context.host.handle('runtime.stop', (body) => {
        const id = (body.target as { runtimeSessionId: string }).runtimeSessionId
        context.runtimes.set(id, runtime(id, { alive: false, exitCode: 0, exitReason: 'stopped', exitedAt: Date.now() }))
        return { body: { servedByHostInstanceId: hostId, target: body.target, diagnostic: 'stopped' } }
      })
      context.runtimes.set('clean-exit', runtime('clean-exit', { alive: false, exitCode: 0, exitReason: 'process-exit', exitedAt: Date.now() }))
      context.runtimes.set('live-erase', runtime('live-erase', { alive: true }))
      seedRecords(context, [
        recordOf(context, 'clean-exit', {
          kind: 'agent',
          directory,
          title: '020 - clean exit',
          life: 'live',
          binding: { hostInstanceId: hostId, generation: 1 },
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-clean-exit' },
        }),
        recordOf(context, 'live-erase', {
          kind: 'agent',
          directory,
          title: '021 - live erase',
          life: 'live',
          binding: { hostInstanceId: hostId, generation: 1 },
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-live-erase' },
        }),
      ])
      const client = clientOf(context)
      await client.start()
      await writable(client)

      // Clean exit moves automatically to archive.
      await vi.waitFor(() => {
        expect(storedRecord(context, 'clean-exit')).toBeUndefined()
      }, { timeout: 5_000 })
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records.map((record: SessionRecord) => record.sessionId)).toEqual(['clean-exit'])

      // V2: removeSession on an already-archived id succeeds without error.
      expect(await client.manager.removeSession('clean-exit')).toEqual({ ok: true, value: undefined })

      // V15: eraseSession on a live session stops it and erases cleanly without auto-archive racing it.
      const erasedLive = await client.manager.eraseSession('live-erase')
      expect(erasedLive).toMatchObject({ ok: true })
      expect(storedRecord(context, 'live-erase')).toBeUndefined()
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records.map((record: SessionRecord) => record.sessionId)).toEqual(['clean-exit'])

      // V2: eraseSession on an already-archived id restores and deletes it permanently.
      const erasedArchived = await client.manager.eraseSession('clean-exit')
      expect(erasedArchived).toMatchObject({ ok: true })
      expect(storedRecord(context, 'clean-exit')).toBeUndefined()
      expect(JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records).toEqual([])
    }, 20_000)

    it('closeSession stops, reconciles and removes live, starting-unlaunched and auto-archived sessions', async () => {
      const context = await world()
      context.publishDescriptor()
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      const hostId = context.host.descriptor().hostInstanceId
      context.host.handle('runtime.stop', (body) => {
        const id = (body.target as { runtimeSessionId: string }).runtimeSessionId
        context.runtimes.set(id, runtime(id, { alive: false, exitCode: 0, exitReason: 'stopped', exitedAt: Date.now() }))
        return { body: { servedByHostInstanceId: hostId, target: body.target, diagnostic: 'stopped' } }
      })
      context.runtimes.set('live-close', runtime('live-close', { alive: true }))
      seedRecords(context, [
        recordOf(context, 'live-close', {
          kind: 'agent',
          directory,
          title: '022 - live close',
          life: 'live',
          binding: { hostInstanceId: hostId, generation: 1 },
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-live-close' },
        }),
        recordOf(context, 'starting-close', {
          kind: 'agent',
          directory,
          title: '023 - starting close',
          life: 'starting',
          binding: null,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-starting-close' },
        }),
      ])
      const removedIds: string[] = []
      const client = clientOf(context, { onRemovedItself: (id) => removedIds.push(id) })
      await client.start()
      await writable(client)

      expect(await client.manager.closeSession('live-close')).toEqual({ ok: true, value: undefined })
      expect(storedRecord(context, 'live-close')).toBeUndefined()
      expect(await client.manager.closeSession('starting-close')).toEqual({ ok: true, value: undefined })
      expect(storedRecord(context, 'starting-close')).toBeUndefined()
      // Already archived id succeeds cleanly as well.
      expect(await client.manager.closeSession('live-close')).toEqual({ ok: true, value: undefined })
      expect(removedIds).toEqual(['live-close', 'starting-close', 'live-close'])
    }, 20_000)

    it('re-archives a reopened archived session once it finishes cleanly again', async () => {
      const context = await world()
      context.publishDescriptor()
      const hostId = context.host.descriptor().hostInstanceId
      context.host.handle('runtime.stop', (body) => {
        const id = (body.target as { runtimeSessionId: string }).runtimeSessionId
        context.runtimes.set(id, runtime(id, { alive: false, exitCode: 0, exitReason: 'stopped', exitedAt: Date.now() }))
        return { body: { servedByHostInstanceId: hostId, target: body.target, diagnostic: 'stopped' } }
      })
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      seedRecords(context, [])
      seedArchive(context, [recordOf(context, 'reopened-agent', {
        kind: 'agent',
        directory,
        title: '030 - reopen me',
        endedAt: 2_000,
        completed: true,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-reopen-30' },
      })])
      const client = clientOf(context)
      await client.start()
      await writable(client)

      expect(await client.manager.reopenSession('reopened-agent')).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(sessionOf(client, 'reopened-agent')?.life).toBe('live'), { timeout: 5_000 })
      expect(await client.manager.finalizeSession('reopened-agent')).toMatchObject({ ok: true })

      await vi.waitFor(() => {
        expect(storedRecord(context, 'reopened-agent')).toBeUndefined()
        const archived = JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records as SessionRecord[]
        expect(archived.map((record) => record.sessionId)).toEqual(['reopened-agent'])
      }, { timeout: 5_000 })
    }, 20_000)

    it('archives an ended agent session on removeSession and keeps it in localHistory while eraseSession leaves neither copy', async () => {
      const context = await world()
      context.publishDescriptor()
      const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
      const typedAt = Date.now() - 500
      seedRecords(context, [
        recordOf(context, 'closed-agent', {
          kind: 'agent',
          directory,
          title: '011 - closed work',
          endedAt: Date.now() - 1_000,
          lastUserInputAt: typedAt,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-closed' },
        }),
        recordOf(context, 'erased-agent', {
          kind: 'agent',
          directory,
          title: '012 - erased work',
          endedAt: Date.now() - 1_000,
          agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-erased' },
        }),
      ])
      const client = clientOf(context)
      await client.start()
      await writable(client)

      expect(await client.manager.removeSession('closed-agent')).toEqual({ ok: true, value: undefined })
      expect(storedRecord(context, 'closed-agent')).toBeUndefined()
      const archived = JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records as SessionRecord[]
      expect(archived.map((record) => [record.sessionId, record.lastUserInputAt])).toEqual([['closed-agent', typedAt]])
      expect((await client.manager.localHistory()).find((row) => row.nativeSessionId === 'native-closed')?.lastActivity).toBe(typedAt)

      expect(await client.manager.eraseSession('erased-agent')).toMatchObject({ ok: true })
      expect(storedRecord(context, 'erased-agent')).toBeUndefined()
      const archivedAfterErase = JSON.parse(readFileSync(archiveFileOf(context), 'utf8')).records as SessionRecord[]
      expect(archivedAfterErase.map((record) => record.sessionId)).toEqual(['closed-agent'])
    }, 20_000)
  })

  it('uses persisted user input and ignores newer runtime starts and output in history', async () => {
    const context = await world()
    context.publishDescriptor()
    context.runtimes.set('running-history', runtime('running-history', { startedAt: 5_000, lastOutputAt: 9_000 }))
    seedRecords(context, [recordOf(context, 'running-history', {
      kind: 'agent', life: 'live',
      lastUserInputAt: 2_000,
      binding: { hostInstanceId: context.host.descriptor().hostInstanceId, generation: 1 },
      directory: { mode: 'project', categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'live-native', model: 'saved-model' },
    })])
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)
    const revision = client.manager.snapshot().revision
    expect(await client.manager.localHistory()).toEqual([expect.objectContaining({
      nativeSessionId: 'live-native', createdAt: 1_000, lastActivity: 2_000, active: true,
    })])
    expect(client.manager.snapshot().revision).toBe(revision)
  })

  it('keeps accepted terminal input in history immediately and flushes it when the client closes', async () => {
    const context = await world()
    context.publishDescriptor()
    const live = runtime('history-input')
    context.runtimes.set(live.runtimeSessionId, live)
    seedRecords(context, [recordOf(context, live.runtimeSessionId, {
      kind: 'agent', life: 'live',
      binding: { hostInstanceId: context.host.descriptor().hostInstanceId, generation: 1 },
      directory: { mode: 'project', categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') },
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'history-native' },
    })])
    const client = clientOf(context, {
      terminalSocketFactory: (deps) => ({
        connect: () => undefined,
        close: () => undefined,
        send: (message) => {
          if (message.type === 'terminal.attach')
            deps.onFrame({ type: 'terminal.attached', writer: true, session: live })
        },
      }),
    })
    // The first listing is held so the attach is asked for after `writable` and before anything has
    // bound `history-input` to its runtime. That ordering used to arrive only under a loaded full
    // suite, and failed there; held, it arrives on every run.
    // The client boots `start()` unawaited, as the app does: awaited, it waits on the held listing
    // until the 15 s request timeout instead of the release below.
    const listing = context.host.hold('runtime.list')
    const started = client.start()
    await writable(client)
    listing.release()
    await started
    await reconciled(client)
    expect((await client.manager.terminals.attach('history-panel', { sessionId: live.runtimeSessionId, size: null }, {
      source: 'local', onFrame: () => undefined,
    }))).toEqual({ ok: true })
    await client.manager.terminals.input('history-panel', '\x1b[1;2R')
    expect((await client.manager.localHistory())[0]?.lastActivity).toBeNull()
    const before = Date.now()
    expect((await client.manager.terminals.input('history-panel', 'actual prompt\r'))).toEqual({ kind: 'sent' })
    const lastUsed = (await client.manager.localHistory())[0]?.lastActivity
    expect(lastUsed).toBeGreaterThanOrEqual(before)
    await client.manager.terminals.resize('history-panel', 110, 30)
    await client.manager.terminals.input('history-panel', '\x1b[I')
    expect((await client.manager.localHistory())[0]?.lastActivity).toBe(lastUsed)
    await client.stop()
    expect(storedRecord(context, live.runtimeSessionId)?.lastUserInputAt).toBe(lastUsed)
    expect((await clientOf(context).manager.localHistory())[0]?.lastActivity).toBe(lastUsed)
    expect(client.errors).toEqual([])
  })

  it('still persists received activity when the gateway drain rejects', async () => {
    const context = await world()
    context.publishDescriptor()
    context.runtimes.set('drain-failure', runtime('drain-failure'))
    seedRecords(context, [recordOf(context, 'drain-failure', { life: 'live',
      binding: { hostInstanceId: context.host.descriptor().hostInstanceId, generation: 1 } })])
    const client = clientOf(context, { closeTerminals: async () => { throw new Error('gateway disconnected') } })
    await client.start()
    await writable(client)
    await reconciled(client)
    const at = Date.now()
    client.manager.terminalActivity.userInput([{ sessionId: 'drain-failure', at }])
    await client.stop()
    expect(storedRecord(context, 'drain-failure')?.lastUserInputAt).toBe(at)
    expect(client.errors).toContain('Terminal drain failed: gateway disconnected')
  })

  it('records forwarded Host OOM diagnostics in the orchestration gate', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    client.manager.noteHostError('Host recorded ERR_WORKER_OUT_OF_MEMORY')
    const created = await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: context.categoryRoot } })
    expect(created).toMatchObject({ ok: false, detail: expect.stringContaining('ERR_WORKER_OUT_OF_MEMORY') })
    expect(client.errors).toEqual(['Host recorded ERR_WORKER_OUT_OF_MEMORY'])
  })

  it('reads an agent session\'s input box off the Host projection and refuses what has none', async () => {
    const context = await world()
    context.publishDescriptor()
    const binding = { hostInstanceId: context.host.descriptor().hostInstanceId, generation: 1 }
    const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
    for (const id of ['composer-agent', 'composer-shell', 'composer-blind'])
      context.runtimes.set(id, runtime(id))
    seedRecords(context, [
      recordOf(context, 'composer-agent', {
        kind: 'agent', life: 'live', binding, directory,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'composer-native' },
      }),
      recordOf(context, 'composer-shell', { kind: 'shell', life: 'live', binding, directory }),
      recordOf(context, 'composer-blind', {
        kind: 'agent', life: 'live', binding, directory,
        agent: { agentId: 'codex', launchMode: 'new' },
      }),
      recordOf(context, 'composer-gone', {
        kind: 'agent', life: 'lost', binding: null, directory,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'composer-gone-native' },
      }),
    ])
    const fixture = WorkFixtures.all().find((candidate) => candidate.file === 'claude-live-composer-text.json')
    if (fixture === undefined) throw new Error('missing work fixture claude-live-composer-text.json')
    context.screens.set('composer-agent', fixture.frame.wideScreenTail)
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)
    // The listing keeps the runtime; only `runtime.inspect` refuses it.
    context.host.handle('runtime.inspect', (body) => {
      const target = body.target as RuntimeRef
      const session = context.runtimes.get(target.runtimeSessionId)
      if (session === undefined || target.runtimeSessionId === 'composer-blind')
        return { status: 404, body: { error: 'no such runtime' } }
      return {
        body: {
          session,
          projection: { ...session, raw: '', screen: context.screens.get(target.runtimeSessionId) ?? '' },
        } satisfies RuntimeInspectResult,
      }
    })

    expect(await client.manager.terminalComposer('composer-agent')).toEqual({
      ok: true,
      reading: {
        agentId: 'claude',
        alive: true,
        hint: 'idle',
        composer: { state: 'text', text: 'Reply with the single word pong and nothing else.' },
        queuedRow: false,
        queuedCount: 0,
        echoHead: null,
        pastePlaceholders: 0,
        onlyPlaceholders: false,
      },
    })
    expect(await client.manager.terminalComposer('nobody')).toEqual({ ok: false, code: 'unknown-session' })
    expect(await client.manager.terminalComposer('composer-gone')).toEqual({ ok: false, code: 'not-live' })
    expect(await client.manager.terminalComposer('composer-shell')).toEqual({ ok: false, code: 'not-agent' })
    expect(await client.manager.terminalComposer('composer-blind')).toEqual({ ok: false, code: 'no-projection' })
  })

  it('reads a tall Antigravity composer box through composerViewConst while keeping work hint on the 16-row frame', async () => {
    const context = await world()
    context.publishDescriptor()
    const binding = { hostInstanceId: context.host.descriptor().hostInstanceId, generation: 1 }
    const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
    context.runtimes.set('composer-agy', runtime('composer-agy'))
    seedRecords(context, [recordOf(context, 'composer-agy', {
      kind: 'agent', life: 'live', binding, directory,
      agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: 'agy-native' },
    })])
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)
    const rule = '─'.repeat(120)
    const draftLines = [
      '2 conflicts wait for the worker in Q:\\Project\\.worktrees\\116.',
      ...Array.from({ length: 32 }, (_, index) => `detail line ${index + 1}`),
      "'--all' '--option' 'merged'",
    ]
    const screenLines = [
      '  Previous reply',
      rule,
      `> ${draftLines[0]}`,
      ...draftLines.slice(1).map((line) => `  ${line}`),
      rule,
      'auto · Gemini 4 Neon · high',
    ]
    const views: ({ screenScrollbackRows?: number } | undefined)[] = []
    context.host.handle('runtime.inspect', (body) => {
      const target = body.target as RuntimeRef
      const session = context.runtimes.get(target.runtimeSessionId)!
      views.push(body.view as { screenScrollbackRows?: number } | undefined)
      return {
        body: {
          session,
          projection: { ...session, raw: '', screen: '', screenLines, screenLinesStyled: true },
        } satisfies RuntimeInspectResult,
      }
    })

    expect(await client.manager.terminalComposer('composer-agy')).toEqual({
      ok: true,
      reading: {
        agentId: 'antigravity',
        alive: true,
        hint: 'unknown',
        composer: { state: 'text', text: draftLines.join('\n') },
        queuedRow: false,
        queuedCount: 0,
        echoHead: null,
        pastePlaceholders: 0,
        onlyPlaceholders: false,
      },
    })
    expect(views.filter((view) => view?.screenScrollbackRows === ScreenTail.composerRowsConst))
      .toEqual([ScreenTail.composerViewConst])
  })

  it('reads an agent session\'s whole draft off one viewport inspect and refuses what has none', async () => {
    const context = await world()
    context.publishDescriptor()
    const binding = { hostInstanceId: context.host.descriptor().hostInstanceId, generation: 1 }
    const directory = { mode: 'project' as const, categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') }
    for (const id of ['content-agent', 'content-shell', 'content-blind', 'content-plain', 'content-dialog'])
      context.runtimes.set(id, runtime(id))
    const claude = (id: string) => recordOf(context, id, {
      kind: 'agent', life: 'live', binding, directory,
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: `${id}-native` },
    })
    seedRecords(context, [
      claude('content-agent'),
      recordOf(context, 'content-shell', { kind: 'shell', life: 'live', binding, directory }),
      claude('content-blind'),
      claude('content-plain'),
      claude('content-dialog'),
      recordOf(context, 'content-gone', {
        kind: 'agent', life: 'lost', binding: null, directory,
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'content-gone-native' },
      }),
    ])
    const fixtureOf = (file: string) => {
      const found = WorkFixtures.all().find((candidate) => candidate.file === file)
      if (found === undefined) throw new Error(`missing work fixture ${file}`)
      return found
    }
    const text = fixtureOf('claude-live-composer-text.json')
    const dialog = fixtureOf('claude-live-permission-prompt.json')
    const client = clientOf(context)
    await client.start()
    await writable(client)
    await reconciled(client)
    const views: ({ screenScrollbackRows?: number } | undefined)[] = []
    context.host.handle('runtime.inspect', (body) => {
      const target = body.target as RuntimeRef
      const session = context.runtimes.get(target.runtimeSessionId)
      if (session === undefined || target.runtimeSessionId === 'content-blind')
        return { status: 404, body: { error: 'no such runtime' } }
      views.push(body.view as { screenScrollbackRows?: number } | undefined)
      const rows = target.runtimeSessionId === 'content-dialog'
        ? dialog.frame.wideScreenTail.split('\n')
        : text.frame.wideScreenTail.split('\n')
      // An older Host sends rows without the style marker; they cannot tell a dim placeholder.
      const styled = target.runtimeSessionId !== 'content-plain'
      return {
        body: {
          session,
          projection: { ...session, raw: '', screen: '', screenLines: rows, ...(styled ? { screenLinesStyled: true } : {}) },
        } satisfies RuntimeInspectResult,
      }
    })

    expect(await client.manager.terminalComposerContent('content-agent')).toEqual({
      ok: true,
      reading: {
        agentId: 'claude',
        alive: true,
        hint: 'idle',
        content: text.expected.content,
      },
    })
    // The work-state monitor inspects too, with its own scrollback; only the read asks for none.
    expect(views.filter((view) => view?.screenScrollbackRows === 0)).toEqual([ScreenTail.viewportViewConst])
    expect(await client.manager.terminalComposerContent('content-dialog')).toMatchObject({
      ok: true,
      reading: { hint: 'blocked' },
    })
    expect(await client.manager.terminalComposerContent('nobody')).toEqual({ ok: false, code: 'unknown-session' })
    expect(await client.manager.terminalComposerContent('content-gone')).toEqual({ ok: false, code: 'not-live' })
    expect(await client.manager.terminalComposerContent('content-shell')).toEqual({ ok: false, code: 'not-agent' })
    expect(await client.manager.terminalComposerContent('content-blind')).toEqual({ ok: false, code: 'no-projection' })
    expect(await client.manager.terminalComposerContent('content-plain')).toEqual({ ok: false, code: 'no-viewport' })
  })

  it('classifies setup origins by current content and property hashes', async () => {
    const context = await world()
    const worktreePath = join(context.root, '.worktrees', 'setup')
    mkdirSync(worktreePath, { recursive: true })
    const file = join(worktreePath, 'lock')
    writeFileSync(file, 'setup')
    let properties = 'setup'
    const svn = vi.spyOn(SvnInvoker.prototype, 'run').mockImplementation(async (_cwd, args) => ({ code: 0, failure: null, stderr: '',
      stdout: args[0] === 'proplist' ? `<properties><target path="lock"><property name="fixture">${properties}</property></target></properties>` : '<status><target path="." /></status>' }))
    const baseline = await new SvnWorktreeManager(new SvnInvoker()).commitHashes(worktreePath, ['lock'])
    if (!baseline.ok) throw new Error(baseline.detail)
    seedRecords(context, [recordOf(context, 'setup', { worktree: { kind: 'svn', worktreePath, repositoryRoot: context.root,
      branch: 'https://svn.test/app', baseCommit: 'r1', setupBaseline: { at: 1, hashes: baseline.value } } })])
    const client = clientOf(context)
    try {
      await client.start()
      expect(await client.manager.setupPaths('setup', [file, join(context.root, 'outside')])).toEqual({ ok: true, value: [file] })
      properties = 'worker'
      expect(await client.manager.setupPaths('setup', [file])).toEqual({ ok: true, value: [] })
      properties = 'setup'
      writeFileSync(file, 'worker')
      expect(await client.manager.setupPaths('setup', [file])).toEqual({ ok: true, value: [] })
    }
    finally { svn.mockRestore() }
  })

  it('names the Host, the catalog and where every session belongs', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const inProject = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'project', categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') },
    }))
    const elsewhere = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: join(context.root, 'elsewhere') },
    }))

    const snapshot = client.manager.snapshot()
    expect(snapshot.categories).toEqual([{ id: 'code', label: 'Code', path: context.categoryRoot }])
    expect(snapshot.host).toMatchObject({
      presence: 'running',
      hostVersion: '0.0.0-fake',
      hostInstanceId: 'fake-host-1',
      liveCount: 2,
      lastStartError: null,
    })
    const project = snapshot.sessions.find((session) => session.sessionId === inProject.sessionId)
    expect(project?.project).toEqual({
      kind: 'project',
      categoryId: 'code',
      projectName: 'Alpha',
      projectPath: join(context.categoryRoot, 'Alpha'),
    })
    expect(project?.life).toBe('live')
    // Nothing classifies a plain terminal, and no worktree was asked for.
    expect(project?.activity).toBeNull()
    expect(project?.worktree).toBeUndefined()
    const adHoc = snapshot.sessions.find((session) => session.sessionId === elsewhere.sessionId)
    expect(adHoc?.project.kind).toBe('adHoc')
    expect(await client.manager.workingContext(inProject.sessionId)).toEqual({
      ok: true,
      value: {
        sessionId: inProject.sessionId,
        cwd: join(context.categoryRoot, 'Alpha'),
        agent: null,
        worktree: null,
      },
    })
    expect(await client.manager.workingContext('unknown')).toMatchObject({
      ok: false,
      code: 'unknown-session',
    })
    expect(client.errors).toEqual([])
  }, 20_000)

  /**
   * The block a person copies to tell a SECOND agent which conversation is meant. The transcript is
   * the one line a snapshot cannot answer, so what is checked here is that it is looked for against
   * the cwd the agent was really started in - a transcript found for another directory would name
   * somebody else's conversation.
   */
  it('writes down a session so another agent knows which conversation it is', async () => {
    const context = await world()
    context.publishDescriptor()
    const asked: { cwd: string; nativeSessionId: string }[] = []
    const client = clientOf(context, {
      transcripts: {
        resolve: (input) => {
          asked.push({ cwd: input.cwd, nativeSessionId: input.nativeSessionId })
          return Promise.resolve({
            agentId: 'claude' as const,
            nativeSessionId: input.nativeSessionId,
            file: `C:/transcripts/${input.nativeSessionId}.jsonl`,
            mtimeMs: 1,
            size: 2,
          })
        },
      },
    })
    await client.start()
    await writable(client)

    const created = valueOf(await client.manager.createSession({
      kind: 'agent',
      agent: { agentId: 'claude', mode: 'new', nativeSessionId: 'native-9' },
      directory: { mode: 'project', categoryId: 'code', projectPath: join(context.categoryRoot, 'Alpha') },
    }))
    const reference = valueOf(await client.manager.sessionReference(created.sessionId))

    expect(reference.text).toBe([
      'AppJamatV3 session',
      'reference version: 2',
      'computer: "TEST-PC"',
      'route: local',
      `controller config identity: ${JSON.stringify(context.configIdentity)}`,
      'controller channel: development',
      `session: ${JSON.stringify(sessionOf(client, created.sessionId)?.title)}`,
      'agent: claude',
      'agent session id: "native-9"',
      `working directory: ${JSON.stringify(join(context.categoryRoot, 'Alpha'))}`,
      'transcript: "C:/transcripts/native-9.jsonl"',
      `jamat session id: ${JSON.stringify(created.sessionId)}`,
    ].join('\n'))
    expect(asked).toEqual([{
      cwd: join(context.categoryRoot, 'Alpha'),
      nativeSessionId: 'native-9',
    }])
    expect(await client.manager.sessionReference('unknown'))
      .toMatchObject({ ok: false, code: 'not-found' })
    expect(client.errors).toEqual([])
  }, 20_000)

  it('keeps transcript provenance after a worktree is gone and falls back for old records', async () => {
    const context = await world()
    const originalWorktree = join(context.root, '.worktrees', 'merged-away')
    seedRecords(context, [
      recordOf(context, 'provenance', {
        kind: 'agent',
        agent: {
          agentId: 'claude',
          launchMode: 'new',
          nativeSessionId: 'native-1',
          model: 'claude-opus-5[1m]',
        },
        directory: {
          mode: 'project',
          categoryId: 'code',
          projectPath: join(context.categoryRoot, 'Alpha'),
        },
        transcriptCwd: originalWorktree,
        worktree: undefined,
        life: 'ended',
        binding: null,
      }),
      recordOf(context, 'old-record', {
        kind: 'agent',
        agent: { agentId: 'codex', launchMode: 'new', nativeSessionId: 'native-2' },
        directory: { mode: 'adHoc', path: join(context.root, 'legacy-cwd') },
        life: 'ended',
        binding: null,
      }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()

    expect(await client.manager.transcriptContext('provenance')).toEqual({
      ok: true,
      value: {
        agentId: 'claude',
        cwd: originalWorktree,
        nativeSessionId: 'native-1',
        // The tier this session was founded on, which its transcript never states: the status bar
        // draws a fifth of the window without it.
        launchModel: 'claude-opus-5[1m]',
        startedAt: 1_000,
      },
    })
    expect(await client.manager.workingContext('provenance')).toMatchObject({
      ok: true,
      value: { cwd: join(context.categoryRoot, 'Alpha') },
    })
    expect(await client.manager.transcriptContext('old-record')).toEqual({
      ok: true,
      value: {
        agentId: 'codex',
        cwd: join(context.root, 'legacy-cwd'),
        nativeSessionId: null,
        launchModel: null,
        startedAt: 1_000,
      },
    })
  }, 20_000)

  /**
   * The name a tab takes, composed here and nowhere else: four surfaces open a tab for a session,
   * and a title alone - `001` - names nothing a person can pick a tab by. It travels twice, on the
   * create for whoever opens the tab straight away and on the snapshot for whoever opens it later.
   */
  it('names a tab after the place a session runs in, then the session', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    // Taken before the create, the way the create card takes it: a title may carry a number only
    // once the counter has handed that number out.
    const alpha = join(context.categoryRoot, 'Alpha')
    const token = valueOf(await client.manager.allocateSessionNumber(alpha)).token
    const numbered = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'project', categoryId: 'code', projectPath: alpha },
      title: token,
    }))
    const adHoc = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: join(context.root, 'elsewhere') },
      title: 'scratch',
    }))
    // Nothing names a place here, and the account the home directory belongs to is not one.
    const home = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'default' },
      title: 'quick look',
    }))

    expect(numbered.tabTitle).toBe('Alpha - 001')
    expect(sessionOf(client, numbered.sessionId)?.tabTitle).toBe('Alpha - 001')
    expect(adHoc.tabTitle).toBe('elsewhere - 001 - scratch')
    expect(home.tabTitle).toBe('Terminal - quick look')
    expect(client.errors).toEqual([])
  }, 20_000)

  it.each(['Alpha', 'ProductivityTools/Jamat'])('numbers a directory create at catalog root %s and recovers its counter', async (projectName) => {
    const context = await world()
    writeFileSync(join(context.configDir, 'config.json'), JSON.stringify({
      schemaVersion: 1,
      categories: [{ id: 'code', label: 'Code', path: context.categoryRoot, flattenFolders: ['ProductivityTools'] }],
    }))
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const projectPath = join(context.categoryRoot, projectName)
    const directory = { mode: 'adHoc', path: `${projectPath.replaceAll('\\', '/')}/` } as const
    const created = valueOf(await client.manager.createSession({
      kind: 'agent', directory, agent: { agentId: 'codex', mode: 'new' }, title: 'Fix the parser',
    }))

    expect(created).toMatchObject({ sessionId: expect.any(String), number: '001', tabTitle: `${projectName} - 001 - Fix the parser` })
    expect(storedRecord(context, created.sessionId)?.directory)
      .toEqual({ mode: 'project', categoryId: 'code', projectPath })
    expect(sessionOf(client, created.sessionId)?.titleParts)
      .toEqual({ number: '001', sessionNumber: '001', reference: null, name: 'Fix the parser' })
    expect(await client.manager.workingContext(created.sessionId)).toMatchObject({ ok: true, value: { cwd: projectPath } })
    expect(directory.mode).toBe('adHoc')

    const refused = await client.manager.createSession({ kind: 'shell', directory, title: '2026 plan' })
    expect(refused).toMatchObject({ ok: false, code: 'invalid-spec' })
    const custom = valueOf(await client.manager.createSession({ kind: 'shell', directory, number: 'i76', title: 'Ticket' }))
    expect(custom.number).toBe('002-i76')
    expect(sessionOf(client, custom.sessionId)?.titleParts)
      .toEqual({ number: '002-i76', sessionNumber: '002', reference: 'i76', name: 'Ticket' })
    expect([custom.tabTitle, sessionOf(client, custom.sessionId)?.tabTitle]).toEqual([`${projectName} - 002 - i76 - Ticket`, `${projectName} - 002 - i76 - Ticket`])

    await client.stop()
    rmSync(OrchestratorPaths.sessionNumbersFile(context.configIdentity, 'development'))
    const restarted = clientOf(context)
    await restarted.start()
    await writable(restarted)
    const next = valueOf(await restarted.manager.createSession({ kind: 'shell', directory, title: 'Next task' }))
    expect(next.number).toBe('003')
  }, 20_000)

  it('measures how long a create waited in the session queue and in its closing reconcile', async () => {
    const context = await world()
    context.publishDescriptor()
    const operations: string[] = []
    const client = clientOf(context, { perf: {
      span: (_name, work) => work(),
      operation: (name, work) => { operations.push(name); return work() },
    } })
    await client.start()
    await writable(client)
    operations.length = 0
    valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: context.root }, title: 'Measured' }))
    expect(operations).toContain('sessions.queue')
    expect(operations).toContain('sessions.reconcile')
  }, 20_000)

  it('keeps ad-hoc creates in their requested directory and counts only the directories outside the catalog', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    for (const [path, number] of [[join(context.categoryRoot, 'Alpha', 'src'), undefined], [context.categoryRoot, '001'], [join(context.root, 'elsewhere'), '001'], [context.categoryRoot, '002']] as const) {
      const directory = { mode: 'adHoc', path } as const
      const created = valueOf(await client.manager.createSession({ kind: 'shell', directory, title: 'Inspect' }))
      expect(created.number).toBe(number)
      expect(storedRecord(context, created.sessionId)?.directory).toEqual(directory)
      expect(await client.manager.workingContext(created.sessionId)).toMatchObject({ ok: true, value: { cwd: path } })
    }
  }, 20_000)

  it('opens a provider history conversation through the derived operation and names its tab',
    async () => {
      const context = await world()
      context.publishDescriptor()
      const client = clientOf(context)
      await client.start()
      await writable(client)

      const opened = valueOf(await client.manager.openHistorySession({
        directory: {
          mode: 'project',
          categoryId: 'code',
          projectPath: join(context.categoryRoot, 'Alpha'),
        },
        agentId: 'claude',
        nativeSessionId: 'native-1',
        providerName: 'Provider task',
        providerActive: false,
      }))

      expect(opened.tabTitle).toBe('Alpha - 001 - Provider task')
      expect(storedRecord(context, opened.sessionId)?.agent).toEqual({
        agentId: 'claude',
        accountId: 'main',
        launchMode: 'resume',
        nativeSessionId: 'native-1',
        identityLaunchId: expect.any(String),
      })
      expect(valueOf(await client.manager.historyReferences({
        mode: 'project',
        categoryId: 'code',
        projectPath: join(context.categoryRoot, 'Alpha'),
      })).references).toEqual([expect.objectContaining({
        sessionId: opened.sessionId,
        agentId: 'claude',
        nativeSessionId: 'native-1',
        title: '001 - Provider task',
      })])
      expect(client.errors).toEqual([])
    }, 20_000)

  // Nothing is finished the moment it is created, and a session that is still running has no
  // ending to read either.
  it('answers a fresh session with a reconciled snapshot and no ending', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const created = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: join(context.root, 'elsewhere') },
    }))

    // Nobody has looked yet is a different answer from nothing is running, and one surface acts on
    // the difference: before the first answered listing this is false.
    expect(client.manager.snapshot().reconciled).toBe(true)
    expect(sessionOf(client, created.sessionId)?.completed).toBeUndefined()
    expect(sessionOf(client, created.sessionId)?.outcome).toBeUndefined()
    expect(client.errors).toEqual([])
  }, 20_000)

  it('registers notify only after a successful create and reads durable events by session id', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    // Manual section ids: the four bot sections are gone since 2026-11-25.
    const notify = { sessionId: 'parent', text: 'child moved or ended', onGroups: ['priority', 'unknown-group'] }
    expect(await client.manager.createSession({ kind: 'agent', directory: { mode: 'default' }, notify }))
      .toMatchObject({ ok: false })
    expect(valueOf(await client.manager.notifies({})).notifies).toEqual([])
    const plain = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'default' } }))
    expect(valueOf(await client.manager.notifies({ sessionId: plain.sessionId })).notifies).toEqual([])
    const first = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'default' }, notify }))
    const second = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'default' }, notify: { ...notify, onGroups: [] } }))
    const store = client.manager.sessionNotifyStore()
    await store.watch(first.sessionId, { ...notify, text: 'must not replace the original watch' })
    await store.observe(first.sessionId, { life: 'live', group: 'priority', state: null }, 10)
    await store.note(store.pending().map((event) => event.id), 'delivered', 11)
    await store.observe(first.sessionId, { life: 'live', group: 'pinned', state: null }, 12)
    await store.observe(first.sessionId, { life: 'gone', group: 'pinned', state: null }, Date.now())
    await store.note(store.pending().map((event) => event.id), 'delivered', Date.now())
    const expected = { sessionId: first.sessionId, target: 'parent', text: notify.text, onGroups: notify.onGroups, onStates: [], events: [
      { cause: 'group:priority', at: 10, state: 'delivered', attempts: 0, settledAt: 11 },
      { cause: 'ended', at: expect.any(Number), state: 'delivered', attempts: 0, settledAt: expect.any(Number) },
    ] }
    expect(valueOf(await client.manager.notifies({})).notifies).toEqual([
      expected, { sessionId: second.sessionId, target: 'parent', text: notify.text, onGroups: [], onStates: [], events: [] },
    ])
    expect(valueOf(await client.manager.notifies({ sessionId: first.sessionId })).notifies).toEqual([expected])
    expect(valueOf(await client.manager.notifies({ sessionId: 'unknown' })).notifies).toEqual([])
    const reloaded = clientOf(context)
    expect(valueOf(await reloaded.manager.notifies({ sessionId: first.sessionId })).notifies).toEqual([expected])
    expect(client.errors).toEqual([])
    expect(reloaded.errors).toEqual([])
  }, 20_000)

  // The replay may still start the record an undecided create left, and that session has to wake
  // the target like one whose create succeeded. A refused create ended its record and wakes nobody.
  it('registers notify for the record an undecided create left, never for a refused one', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const watch = vi.spyOn(client.manager.sessionNotifyStore(), 'watch')
    const notify = { sessionId: 'parent', text: 'left record woke', onGroups: [] }

    context.host.handle('runtime.create', () => ({ status: 400, body: { error: 'launch.cwd must be an existing directory' } }))
    const refused = await client.manager.createSession({ kind: 'shell', directory: { mode: 'default' }, notify })
    expect(refused).toMatchObject({ ok: false, code: 'op-rejected' })
    expect(refused).not.toHaveProperty('recordedSessionId')
    expect(watch).not.toHaveBeenCalled()
    expect(valueOf(await client.manager.notifies({})).notifies).toEqual([])

    context.host.handle('runtime.create', () => ({ status: 500, body: { error: 'internal error' } }))
    const left = await client.manager.createSession({ kind: 'shell', directory: { mode: 'default' }, notify })
    if (left.ok || left.recordedSessionId === undefined) throw new Error(`expected a left record, got ${JSON.stringify(left)}`)
    expect(left.code).toBe('op-rejected')
    expect(sessionOf(client, left.recordedSessionId)?.life).toBe('starting')
    expect(watch).toHaveBeenCalledTimes(1)
    expect(watch).toHaveBeenCalledWith(left.recordedSessionId, notify)
    expect(valueOf(await client.manager.notifies({ sessionId: left.recordedSessionId })).notifies).toEqual([
      { sessionId: left.recordedSessionId, target: 'parent', text: notify.text, onGroups: [], onStates: [], events: [] },
    ])
  }, 20_000)

  it('carries a colour to the snapshot, and takes it off the record when it is cleared', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const session = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: join(context.root, 'elsewhere') },
    }))
    expect(sessionOf(client, session.sessionId)?.color).toBeUndefined()

    const painted = client.manager.snapshot().revision
    expect(await client.manager.setSessionColor(session.sessionId, 'teal'))
      .toEqual({ ok: true, value: undefined })
    expect(sessionOf(client, session.sessionId)?.color).toBe('teal')
    // The colour is content, so the revision it changed has to move with it or no window redraws.
    expect(client.manager.snapshot().revision).toBeGreaterThan(painted)

    expect(await client.manager.setSessionColor(session.sessionId, null))
      .toEqual({ ok: true, value: undefined })
    expect(sessionOf(client, session.sessionId)?.color).toBeUndefined()
    expect(storedRecord(context, session.sessionId)).not.toHaveProperty('color')
    expect(client.errors).toEqual([])
  }, 20_000)

  it('answers the ticket facet of the create spec in the snapshot', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const ticket = { tickets: [{ tracker: 'svntea-1', project: 'applications/Jamat', ticket: '114' }], stage: 'plan' as const,
      group: 'tickets:0123456789abcdef', plan: null }
    const session = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: join(context.root, 'elsewhere') },
      ticket,
    }))
    expect(sessionOf(client, session.sessionId)?.ticket).toEqual(ticket)
    expect(storedRecord(context, session.sessionId)?.ticket).toEqual(ticket)
    expect(client.errors).toEqual([])
  }, 20_000)

  it('carries a bot state to the snapshot, and a repeated write moves no revision', async () => {
    const context = await world()
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const session = valueOf(await client.manager.createSession({
      kind: 'shell',
      directory: { mode: 'adHoc', path: join(context.root, 'elsewhere') },
    }))
    const before = client.manager.snapshot().revision
    expect(await client.manager.setAutomationState(session.sessionId, 'waiting'))
      .toEqual({ ok: true, value: { changed: true } })
    expect(sessionOf(client, session.sessionId)?.automationState).toBe('waiting')
    const after = client.manager.snapshot().revision
    expect(after).toBeGreaterThan(before)

    expect(await client.manager.setAutomationState(session.sessionId, 'waiting'))
      .toEqual({ ok: true, value: { changed: false } })
    expect(client.manager.snapshot().revision).toBe(after)

    expect(await client.manager.setAutomationState(session.sessionId, null))
      .toEqual({ ok: true, value: { changed: true } })
    expect(sessionOf(client, session.sessionId)?.automationState).toBeUndefined()
    expect(storedRecord(context, session.sessionId)).not.toHaveProperty('automationState')
    expect(client.errors).toEqual([])
  }, 20_000)

  /**
   * A colour is decoration, so a name this build cannot draw costs the decoration and nothing else.
   * Dropping the record over it would lose somebody the session to save the paint.
   */
  it('loads a record whose colour it does not know, and leaves that session unpainted', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 's1', { color: 'chartreuse' as never, life: 'lost' })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    expect(sessionOf(client, 's1')?.title).toBe('s1')
    expect(sessionOf(client, 's1')?.color).toBeUndefined()
    expect(client.errors).toEqual([])
  }, 20_000)

  it('splits every title into its parts, and carries a note to the snapshot', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 's1', { title: '014 - alpha', note: 'why this one exists', life: 'lost' }),
      recordOf(context, 's2', { title: 'plain shell', life: 'lost' }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()

    expect(sessionOf(client, 's1')?.titleParts)
      .toEqual({ number: '014', sessionNumber: '014', reference: null, name: 'alpha' })
    expect(sessionOf(client, 's1')?.note).toBe('why this one exists')
    expect(sessionOf(client, 's2')?.titleParts)
      .toEqual({ number: null, sessionNumber: null, reference: null, name: 'plain shell' })
    expect(sessionOf(client, 's2')).not.toHaveProperty('note')
  }, 20_000)

  it('carries the create operation id of a record to the snapshot, and leaves it absent otherwise', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 's1', { callerOperationId: 'op-create', life: 'lost' }),
      recordOf(context, 's2', { life: 'lost' }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()

    expect(sessionOf(client, 's1')?.callerOperationId).toBe('op-create')
    expect(sessionOf(client, 's2')).not.toHaveProperty('callerOperationId')
  }, 20_000)

  it('composes the parent link with sameProject from both bindings, and leaves a session without one untouched', async () => {
    const context = await world()
    const alpha = join(context.categoryRoot, 'Alpha')
    const scratch = join(context.root, 'scratch')
    seedRecords(context, [
      recordOf(context, 'p', { directory: { mode: 'project', categoryId: 'code', projectPath: alpha }, life: 'lost' }),
      // Its directory lies outside the catalog; only the worktree's owner makes it Alpha's.
      recordOf(context, 'worktree-child', {
        directory: { mode: 'adHoc', path: join(context.root, 'Alpha-worktrees', 'fix') },
        worktree: { worktreePath: join(context.root, 'Alpha-worktrees', 'fix'), branch: 'jamat/fix', baseCommit: 'abc123', repositoryRoot: alpha },
        parent: { sessionId: 'p', kind: 'worktree' },
      }),
      recordOf(context, 'other-project', {
        directory: { mode: 'project', categoryId: 'code', projectPath: join(context.categoryRoot, 'Beta') },
        parent: { sessionId: 'p', kind: 'ticket' },
      }),
      recordOf(context, 'ad-hoc', { directory: { mode: 'adHoc', path: scratch } }),
      recordOf(context, 'ad-hoc-child', { directory: { mode: 'adHoc', path: scratch }, parent: { sessionId: 'ad-hoc', kind: 'worker' } }),
      recordOf(context, 'orphan', { directory: { mode: 'project', categoryId: 'code', projectPath: alpha }, parent: { sessionId: 'removed', kind: 'worker' } }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()

    expect(sessionOf(client, 'worktree-child')?.parent).toEqual({ sessionId: 'p', kind: 'worktree', sameProject: true })
    expect(sessionOf(client, 'other-project')?.parent).toEqual({ sessionId: 'p', kind: 'ticket', sameProject: false })
    expect(sessionOf(client, 'ad-hoc-child')?.parent).toEqual({ sessionId: 'ad-hoc', kind: 'worker', sameProject: true })
    expect(sessionOf(client, 'orphan')?.parent).toEqual({ sessionId: 'removed', kind: 'worker', sameProject: false })
    expect(sessionOf(client, 'p')).not.toHaveProperty('parent')
    expect(await client.manager.children('p')).toEqual({ ok: true, value: { children: [
      expect.objectContaining({ sessionId: 'worktree-child', kind: 'worktree', sameProject: true, life: sessionOf(client, 'worktree-child')?.life }),
      expect.objectContaining({ sessionId: 'other-project', kind: 'ticket', sameProject: false }),
    ] } })
    expect(await client.manager.children('removed'))
      .toEqual({ ok: true, value: { children: [expect.objectContaining({ sessionId: 'orphan', kind: 'worker', sameProject: false })] } })
    expect(await client.manager.children('worktree-child')).toEqual({ ok: true, value: { children: [] } })
    // No record binds to `none` (an empty cwd), so the rule is asked directly.
    expect(SessionManager['sameProject']({ kind: 'none' }, { kind: 'none' })).toBe(false)
    expect(client.errors).toEqual([])
  }, 20_000)

  it('refuses a colour that is not in the palette', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 's1', { life: 'lost' })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()

    const refusal = await client.manager.setSessionColor('s1', 'chartreuse' as never)
    expect(refusal.ok).toBe(false)
    if (!refusal.ok) expect(refusal.code).toBe('invalid-spec')
    expect(storedRecord(context, 's1')).not.toHaveProperty('color')
  }, 20_000)

  it('saves the details as one revision, and answers whether the title moved', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 's1', { title: '014 - alpha', life: 'lost' })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()

    const before = client.manager.snapshot().revision
    expect(await client.manager.setSessionDetails('s1', {
      name: 'beta',
      note: 'why this one exists',
      color: 'teal',
    })).toEqual({ ok: true, value: { titleChanged: true, notifyAgent: null } })
    expect(sessionOf(client, 's1')?.title).toBe('014 - beta')
    expect(sessionOf(client, 's1')?.note).toBe('why this one exists')
    expect(sessionOf(client, 's1')?.color).toBe('teal')
    // The details are content, so the revision has to move with them or no window redraws.
    expect(client.manager.snapshot().revision).toBeGreaterThan(before)
    expect(storedRecord(context, 's1')?.title).toBe('014 - beta')
    expect(client.errors).toEqual([])
  }, 20_000)

  /**
   * The one place the rules live. Every row here is a refusal the library would make anyway, asked
   * before the item is drawn instead of after it is clicked.
   */
  it('says which operations each session admits, off the record alone', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 'claude-live', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1' },
        life: 'live',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      }),
      recordOf(context, 'antigravity-live', {
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: 'agy-1' },
        life: 'live',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      }),
      recordOf(context, 'codex-nameless', {
        kind: 'agent',
        agent: { agentId: 'codex', launchMode: 'new' },
        life: 'lost',
      }),
      recordOf(context, 'claude-forked', {
        kind: 'agent',
        agent: {
          agentId: 'claude', launchMode: 'fork', forkParentId: 'native-1', nativeSessionId: 'native-3',
        },
        life: 'lost',
      }),
      recordOf(context, 'claude-forked-legacy', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'fork', forkParentId: 'native-1' },
        life: 'lost',
      }),
      recordOf(context, 'claude-resolver', {
        kind: 'agent',
        agent: {
          agentId: 'claude', launchMode: 'fork', forkParentId: 'native-1',
          nativeSessionId: 'native-4', oneShot: true,
        },
        life: 'ended',
        scriptOf: { sessionId: 'claude-live', phase: 'after', scriptId: 'merge-resolve', name: 'resolver' },
      }),
      recordOf(context, 'shell-lost', { life: 'lost' }),
      recordOf(context, 'shell-installing', {
        life: 'live',
        scriptOf: { sessionId: 'claude-waiting', phase: 'before', scriptId: 'setup', name: 'setup' },
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      }),
      recordOf(context, 'claude-waiting', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-2' },
        life: 'ended',
        pendingSetup: { setupSessionId: 'shell-installing' },
        worktree: {
          worktreePath: join(context.root, 'repo', '.worktrees', 'waiting'),
          branch: 'jamat/waiting',
          baseCommit: 'abc1234',
          repositoryRoot: join(context.root, 'repo'),
        },
      }),
    ])
    // Without a runtime behind it the reconciler relabels that record `lost`, and the compact this
    // row is here to show would go with it.
    context.runtimes.set('claude-live', runtime('claude-live'))
    context.runtimes.set('antigravity-live', runtime('antigravity-live'))
    // A runtime for the installer too, or the reconciler relabels it mid-assertion and its
    // admits depend on which pass won.
    context.runtimes.set('shell-installing', runtime('shell-installing'))
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    /*
     * The last four of each list are the sessions tree's row actions, here since 2026-08-24. They
     * were decided by the row until then, out of four fields of `SessionInfo`, and had drifted
     * twice - a Rerun every fork refused, and a Discard worktree offered while a resolver was still
     * standing in that directory.
     */
    // Restart is the stop-and-reopen operation, so it applies while the session is live. A lost
    // screen still gets Reconnect because the terminal panel branches on `life` before `admits`.
    expect(sessionOf(client, 'claude-live')?.admits)
      .toEqual(['newBeside', 'fork', 'compact', 'restart', 'finalize', 'erase'])
    // Antigravity CLI has no fork switch, so a live agy session with a conversation id still admits no fork.
    expect(sessionOf(client, 'antigravity-live')?.admits)
      .toEqual(['newBeside', 'compact', 'restart', 'finalize', 'erase'])
    // Codex reports its id afterwards or not at all, and resuming "the most recent session on this
    // machine" would land on an unrelated one, so neither fork nor restart is offered.
    expect(sessionOf(client, 'codex-nameless')?.admits).toEqual(['newBeside', 'remove', 'erase'])
    // A fork names its own conversation now, so it forks and restarts like anything else.
    expect(sessionOf(client, 'claude-forked')?.admits)
      .toEqual(['newBeside', 'fork', 'restart', 'remove', 'erase'])
    // A fork taken before forks were given ids stays refused: nothing can name its conversation
    // after the fact, so the way on is to remove the row and fork the parent again.
    expect(sessionOf(client, 'claude-forked-legacy')?.admits).toEqual(['newBeside', 'remove', 'erase'])
    // A resolver carries an id like any other fork, and is still not forkable: the worktree it
    // stands in goes when the merge it is settling is done.
    expect(sessionOf(client, 'claude-resolver')?.admits).toEqual(['newBeside', 'remove'])
    expect(sessionOf(client, 'shell-lost')?.admits).toEqual(['restart', 'remove'])
    // Both halves of an install are held by that flow: the installer, and the session waiting on it.
    // The installer is LIVE, so the only thing to do with it is the finish that stops it: the
    // setup flow holds the record, which is what keeps `restart` off it.
    expect(sessionOf(client, 'shell-installing')?.admits).toEqual(['finalize'])
    // And the session waiting on a failed install: no finish, because there is nothing to bring
    // home from a worktree the install never finished, and the retry that is the way out of it.
    expect(sessionOf(client, 'claude-waiting')?.admits)
      .toEqual(['newBeside', 'fork', 'remove', 'erase', 'retrySetup'])
    expect(client.errors).toEqual([])
  }, 20_000)

  it('admits fork for Antigravity when agentTasks offers forkStored, excluding nameless, script runs and retired worktrees', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 'agy-named', {
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: 'agy-1' },
        life: 'live',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      }),
      recordOf(context, 'agy-nameless', {
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new' },
        life: 'lost',
      }),
      recordOf(context, 'agy-script', {
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: 'agy-2' },
        life: 'ended',
        scriptOf: { sessionId: 'agy-named', phase: 'after', scriptId: 'merge-resolve', name: 'resolver' },
      }),
      recordOf(context, 'agy-retired', {
        kind: 'agent',
        agent: { agentId: 'antigravity', launchMode: 'new', nativeSessionId: 'agy-3' },
        life: 'ended',
        retiredWorktree: { kind: 'svn', worktreePath: join(context.root, 'repo', '.worktrees', 'retired'), revisions: ['r10'], removedAt: 1_000 },
      }),
    ])
    context.runtimes.set('agy-named', runtime('agy-named'))
    context.publishDescriptor()
    const client = clientOf(context)
    let forkStoredCap = true
    client.manager.setAgentTasks({
      capabilitiesOf: (agentId: string) => agentId === 'antigravity'
        ? { efforts: [], result: 'tool', fork: true, forkStored: forkStoredCap, terminalTools: false,
          enforces: { shellDeny: true, shellAsk: true, writesNone: true, writePaths: true } }
        : null,
      list: () => [],
      info: () => null,
      start: async () => ({ ok: false, code: 'unsupported', detail: 'unused' }),
      command: async () => ({ ok: false, code: 'unsupported', detail: 'unused' }),
      terminalToolsOf: () => null,
      forkStored: async () => ({ ok: false, detail: 'unused' }),
    })
    await client.start()
    await writable(client)

    expect(sessionOf(client, 'agy-named')?.admits).toContain('fork')
    expect(sessionOf(client, 'agy-nameless')?.admits).not.toContain('fork')
    expect(sessionOf(client, 'agy-script')?.admits).not.toContain('fork')
    expect(sessionOf(client, 'agy-retired')?.admits).not.toContain('fork')

    forkStoredCap = false
    client.manager.agentTasksChanged()
    expect(sessionOf(client, 'agy-named')?.admits).not.toContain('fork')
    expect(client.errors).toEqual([])
  }, 20_000)

  // The record is `ended` with no runtime, yet nothing ran: the surfaces say it waits rather than failed.
  it('composes a setup waiting for command approval as a wait without a verdict', async () => {
    const context = await world()
    seedRecords(context, [recordOf(context, 'approval', {
      kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-approval' },
      life: 'ended',
      endedReason: 'Setup waits for command approval',
      pendingSetup: { setupSessionId: 'setup-approval', agreement: { hash: 'hash-1', commands: ['pnpm install'] } },
      worktree: {
        worktreePath: join(context.root, 'repo', '.worktrees', 'approval'),
        branch: 'jamat/approval',
        baseCommit: 'abc1234',
        repositoryRoot: join(context.root, 'repo'),
      },
    })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const info = sessionOf(client, 'approval')
    expect(info?.awaitsSetupApproval).toBe(true)
    expect(info?.outcome).toBeUndefined()
    expect(client.errors).toEqual([])
  }, 20_000)

  /*
   * The one row action that needs a SECOND record, and the defect that sent the other four here:
   * `WorktreeMergeFlow.refuse` also refuses a discard while the RESOLVER is live - an agent standing
   * in that same directory, whose life the primary record says nothing about. A conflicted merge is
   * `ended` by then. The row drew "Discard worktree…", the two clicks it takes were answered
   * `live-refused`, and a button whose only answer is a refusal is worse than no button.
   */
  it('admits no discard while a resolver is still standing in that worktree', async () => {
    const context = await world()
    const worktree = {
      worktreePath: join(context.root, '.worktrees', '015'),
      branch: 'jamat/015',
      baseCommit: 'abc123',
      repositoryRoot: context.root,
    }
    seedRecords(context, [
      recordOf(context, 'merging', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1' },
        life: 'ended',
        worktree,
        worktreeMerge: {
          phase: 'resolving',
          resolveSessionId: 'resolver',
          startedAt: 1,
        },
      }),
      recordOf(context, 'resolver', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'fork', oneShot: true },
        scriptOf: { sessionId: 'merging', phase: 'after', scriptId: 'merge-resolve', name: 'resolver' },
        life: 'live',
        // Started now: a Git resolver past its 20 minutes is stopped by the reconciler.
        createdAt: Date.now(),
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      }),
      recordOf(context, 'settled', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-2' },
        life: 'ended',
        worktree,
      }),
      recordOf(context, 'installed-for', { life: 'ended', worktree }),
      recordOf(context, 'install', {
        scriptOf: { sessionId: 'installed-for', phase: 'before', scriptId: 'setup', name: 'setup' },
        commands: [{ command: 'pnpm install', cwd: worktree.worktreePath }],
        life: 'live',
        binding: { hostInstanceId: 'fake-host-1', generation: 1 },
      }),
    ])
    // The resolver needs a RUNTIME, or the reconciler relabels it and the guard has nothing
    // live to refuse for.
    context.runtimes.set('resolver', runtime('resolver'))
    context.runtimes.set('install', runtime('install'))
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    expect(sessionOf(client, 'merging')?.admits).not.toContain('discardWorktree')
    // And the same record with nobody resolving it does admit one, so this is the resolver's doing
    // rather than the worktree's.
    expect(sessionOf(client, 'settled')?.admits).toContain('discardWorktree')
    // Any run of the session, not only the resolver: an install still running stands in it too.
    expect(sessionOf(client, 'installed-for')?.admits).not.toContain('discardWorktree')
    // The wire keeps the old name for the link the record now carries as `scriptOf`.
    expect(sessionOf(client, 'resolver')?.resolveFor).toBe('merging')
    expect(sessionOf(client, 'resolver')?.setupFor).toBeUndefined()
    expect(client.errors).toEqual([])
  }, 20_000)

  // An install waiting out a refused launch names nothing on the Host, and its gate still waits on it:
  // `dismiss` refuses it, so the row must not offer Remove.
  it('admits no remove on a run its gate still waits for', async () => {
    const context = await world()
    seedRecords(context, [
      recordOf(context, 'waiting', {
        life: 'starting',
        pendingSetup: { setupSessionId: 'install' },
        pendingOperationId: 'operation-waiting',
        pendingOperationKind: 'create',
      }),
      recordOf(context, 'install', {
        life: 'starting',
        commands: [{ command: 'pnpm install', cwd: context.root }],
        scriptOf: { sessionId: 'waiting', phase: 'before', scriptId: 'setup', name: 'setup' },
        pendingOperationId: 'operation-install',
        pendingOperationKind: 'create',
        launchWait: { attempts: 6, lastAttemptAt: Date.now(), reason: 'the Host refused the launch' },
      }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const install = sessionOf(client, 'install')
    expect(install?.life).toBe('starting')
    expect(install?.admits).not.toContain('remove')
    expect(await client.manager.removeSession('install')).toMatchObject({ ok: false, code: 'live-refused' })
    expect(client.errors).toEqual([])
  }, 20_000)

  /*
   * A tombstone names a directory that is gone, so nothing may start its conversation again: the
   * project directory would be the only place left, and the work was never there.
   */
  it('offers no restart or fork for a tombstone, shows where its work went, and refuses the restart', async () => {
    const context = await world()
    const revision = 'https://svn.example.test/repos/app:r42'
    seedRecords(context, [
      recordOf(context, 'retired', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1' },
        directory: { mode: 'project', categoryId: 'c1', projectPath: context.root },
        completed: true,
        retiredWorktree: {
          worktreePath: join(context.root, '.worktrees', '014-fix'),
          kind: 'svn',
          revisions: [revision],
          removedAt: 2_000,
        },
      }),
      recordOf(context, 'interrupted', {
        kind: 'agent',
        agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-2' },
        directory: { mode: 'project', categoryId: 'c1', projectPath: context.root },
        worktree: {
          worktreePath: join(context.root, '.worktrees', '015-next'),
          branch: 'https://svn.example.test/repos/app/trunk',
          baseCommit: 'r41',
          repositoryRoot: context.root,
          kind: 'svn',
        },
        worktreeFinish: { phase: 'reviewing', startedAt: 1_500 },
      }),
    ])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const retired = sessionOf(client, 'retired')
    expect(retired?.admits).not.toContain('restart')
    expect(retired?.admits).not.toContain('fork')
    expect(retired?.admits).toContain('remove')
    expect(retired?.retiredWorktree).toEqual({
      worktreePath: join(context.root, '.worktrees', '014-fix'),
      revisions: [revision],
    })
    const refused = await client.manager.restartSession('retired')
    expect(refused).toMatchObject({ ok: false, code: 'worktree-removed' })
    expect(refused.ok ? '' : refused.detail).toContain(revision)

    // The finish that was running when the last client went is gone with it, so the record holds
    // an outcome rather than a phase, and the session is no longer held by a finish.
    expect(sessionOf(client, 'interrupted')?.worktree?.kind).toBe('svn')
    expect(sessionOf(client, 'interrupted')?.admits).toContain('remove')
    expect(storedRecord(context, 'interrupted')?.worktreeFinish).toBeUndefined()
    expect(storedRecord(context, 'interrupted')?.worktreeOutcome?.result).toBe('interrupted')
  }, 20_000)

  /*
   * A committed Finish leaves a landed row until its main copy holds what it committed. The main copy
   * here is no working copy, so svn answers nothing: the row stays, "behind" is unknown, and an
   * UPDATE that starts waits for the person. Which live sessions an UPDATE would change files under
   * is the part this test is about.
   */
  it('keeps a landed row with UPDATE and Remove, names the live sessions of its main copy and starts an UPDATE without confirming them (Finish 072)', async () => {
    const context = await world()
    const owner = join(context.root, 'owner')
    mkdirSync(join(owner, 'src'), { recursive: true })
    mkdirSync(join(context.root, 'elsewhere'), { recursive: true })
    const landed = { repository: 'https://svn.example.test/repos/app', revision: 52, label: 'receipt' as const }
    seedRecords(context, [recordOf(context, 'landed', {
      kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1' },
      directory: { mode: 'adHoc', path: owner },
      retiredWorktree: {
        worktreePath: join(owner, '.worktrees', '014-fix'), kind: 'svn', revisions: ['https://svn.example.test/repos/app:r52'],
        removedAt: 2_000, ownerDir: owner, landed: [landed],
      },
    })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    const row = sessionOf(client, 'landed')
    let releaseWrite: () => void = () => {}
    const heldWrite = new Promise<void>((done) => { releaseWrite = done })
    let ownerHeld = false
    const mainLease = client.manager.svnCommands.lease.within(owner, 'update', async () => { ownerHeld = true; await heldWrite })
    await vi.waitFor(() => expect(ownerHeld).toBe(true), { timeout: 8000 })
    const externalWrite = vi.fn(async () => {})
    const pendingWrite = client.manager.withinSvnWrite(join(owner, 'src'), [], externalWrite)
    await Promise.resolve()
    expect(externalWrite).not.toHaveBeenCalled()
    releaseWrite()
    await mainLease
    await pendingWrite
    expect(externalWrite).toHaveBeenCalledTimes(1)
    expect(row?.retiredWorktree?.landing).toEqual({ mainCopy: owner, behind: null, newest: ['https://svn.example.test/repos/app:r52'] })
    expect(row?.completed).toBeUndefined()
    expect(row?.admits).toEqual(expect.arrayContaining(['updateMain', 'remove']))
    for (const operation of ['finalize', 'restart', 'fork'] as const) expect(row?.admits).not.toContain(operation)

    const first = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: owner }, title: 'one' }))
    const second = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: join(owner, 'src') }, title: 'two' }))
    valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: join(context.root, 'elsewhere') }, title: 'away' }))
    const live = [
      { sessionId: first.sessionId, title: '001 - one', number: '001' },
      { sessionId: second.sessionId, title: '001 - two', number: '001' },
    ]
    const wait = valueOf(await client.manager.updateMain('landed', undefined, 'window'))
    expect(storedRecord(context, 'landed')?.svnAction).toMatchObject({ actionId: wait.actionId, stage: 'main-update' })
    const waitingStep = sessionOf(client, 'landed')?.actions?.sections.at(-1)?.rounds.at(-1)?.steps.at(-1)
    expect(waitingStep).toMatchObject({ title: 'Update main copy', state: 'waits', body: { kind: 'sessions', sessions: live } })
    const third = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: owner }, title: 'three' }))
    expect(sessionOf(client, 'landed')?.actions?.sections.at(-1)?.actions[0].confirmLive).toEqual([first.sessionId, second.sessionId, third.sessionId])
    expect(storedRecord(context, 'landed')?.svnAction?.stage).toBe('main-update')

    // A press starts it with three sessions live; an older caller's list that names only one is not compared.
    // svn cannot read this main copy, so it waits for the person.
    expect(await client.manager.updateMain('landed', [first.sessionId], 'cli'))
      .toMatchObject({ ok: true, value: { sessionId: 'landed' } })
    await vi.waitFor(() => {
      expect(storedRecord(context, 'landed')?.svnAction).toMatchObject({ actionId: wait.actionId, kind: 'update-main', root: owner, needs: { kind: 'svn-failed' } })
      expect(sessionOf(client, 'landed')?.svnAction).toMatchObject({ kind: 'update-main', needsKind: 'svn-failed' })
    }, { timeout: 10_000 })

    // A live session in the main copy has no landed row; svn decides whether its directory is a main copy.
    expect(await client.manager.updateMain(first.sessionId, [], 'cli')).toMatchObject({ ok: false, code: 'invalid-spec' })

    for (const id of [first.sessionId, second.sessionId, third.sessionId]) context.runtimes.delete(id)
    await client.manager.stopSession(first.sessionId)
    expect(sessionOf(client, 'landed')?.actions?.sections.at(-1)?.actions[0].confirmLive).toEqual([])
    expect(await client.manager.updateMain('landed', [first.sessionId, second.sessionId, third.sessionId], 'window'))
      .toMatchObject({ ok: true, value: { sessionId: 'landed' } })
    await vi.waitFor(() => expect(storedRecord(context, 'landed')?.svnAction?.needs?.kind).toBe('svn-failed'), { timeout: 10_000 })

    // Remove takes the landed row away at once.
    expect(await client.manager.removeSession('landed')).toEqual({ ok: true, value: undefined })
    expect(sessionOf(client, 'landed')).toBeUndefined()
  }, 20_000)

  it('names no session live in the main copy of an UPDATE while the Host is stopped, and says that is unknown (UA1-J08-6)', async () => {
    const context = await world()
    const owner = join(context.root, 'owner')
    mkdirSync(owner, { recursive: true })
    seedRecords(context, [recordOf(context, 'landed', {
      kind: 'agent',
      agent: { agentId: 'claude', launchMode: 'new', nativeSessionId: 'native-1' },
      directory: { mode: 'adHoc', path: owner },
      retiredWorktree: {
        worktreePath: join(owner, '.worktrees', '014-fix'), kind: 'svn', revisions: ['https://svn.example.test/repos/app:r52'],
        removedAt: 2_000, ownerDir: owner, landed: [{ repository: 'https://svn.example.test/repos/app', revision: 52, label: 'receipt' }],
      },
    })])
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)
    const shell = valueOf(await client.manager.createSession({ kind: 'shell', directory: { mode: 'adHoc', path: owner }, title: 'shell' }))
    valueOf(await client.manager.updateMain('landed', undefined, 'window'))
    const update = () => sessionOf(client, 'landed')?.actions?.sections.at(-1)
    expect(update()?.rounds.at(-1)?.steps.at(-1)?.body).toEqual({ kind: 'sessions', sessions: [{ sessionId: shell.sessionId, title: '001 - shell', number: '001' }] })

    const file = HostDescriptorPaths.descriptorFile(context.configIdentity, 'development')
    context.host.handle('host.stop', () => {
      context.host.publish({ kind: 'host-stopping' })
      rmSync(file)
      return { body: { stopping: true, live: context.runtimes.size } }
    })
    expect(await client.manager.stopHost('fake-host-1')).toEqual({ ok: true, value: { warnings: [] } })
    await vi.waitFor(() => expect(client.manager.snapshot().host.presence).toBe('unreachable'))
    expect(storedRecord(context, shell.sessionId)?.life).toBe('live')
    expect(update()?.rounds.at(-1)?.steps.at(-1)?.body).toEqual({ kind: 'sessions', sessions: [], liveUnknown: true })
    expect(update()?.actions[0]).toMatchObject({ id: 'update-main', confirmLive: [] })
    expect(await client.manager.updateMain('landed', [shell.sessionId], 'cli')).toMatchObject({ ok: true, value: { sessionId: 'landed' } })
  }, 20_000)

  /*
   * A reviewed commit from a working-copy root that holds several projects is one coordinated commit:
   * it waits for and holds the lease of each project its paths lie in, and the root's own lease for a
   * file that lies in none. Without paths such a root still owns nothing. Real svn; skipped where
   * svnadmin is missing.
   */
  it('leases every project of a coordinated commit from a working-copy root that holds them', { timeout: 30_000 }, async (runner) => {
    const context = await world()
    const repository = join(context.root, 'repository')
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repository], cwd: context.root, env: process.env })
    if (created.failure !== null || created.code !== 0) return runner.skip()
    const checkout = await new SvnInvoker().run(context.root, ['checkout', '--non-interactive', pathToFileURL(repository).href, context.categoryRoot])
    expect(checkout.code, checkout.stderr).toBe(0)
    const zone = context.categoryRoot
    const product = join(zone, 'Portfolio')
    const member = join(zone, 'Tools', 'Member')
    mkdirSync(product, { recursive: true })
    mkdirSync(member, { recursive: true })
    writeFileSync(join(product, '.appgroup'), '{"kind":"product"}')
    writeFileSync(join(zone, 'Tools', '.appgroup'), '{"kind":"collection"}')
    context.publishDescriptor()
    const client = clientOf(context)
    await client.start()
    await writable(client)

    await expect(client.manager.withinSvnWrite(zone, [], async () => {})).rejects.toThrow(/holds other projects/)
    let releaseUpdate: () => void = () => {}
    const heldUpdate = new Promise<void>((done) => { releaseUpdate = done })
    let productHeld = false
    const update = client.manager.svnCommands.lease.within(product, 'update', async () => { productHeld = true; await heldUpdate })
    await vi.waitFor(() => expect(productHeld).toBe(true), { timeout: 8000 })
    const leases: boolean[] = []
    const commit = client.manager.withinSvnWrite(zone, [join(product, 'Web', 'app.ts'), join(member, 'src', 'a.ts'), join(zone, 'CLAUDE.md')],
      async () => { for (const root of [product, member, zone]) leases.push(existsSync(WorktreeLease.fileOf(root))) })
    await Promise.resolve()
    expect(leases).toEqual([])
    releaseUpdate()
    await update
    await commit
    expect(leases).toEqual([true, true, true])

    // Project-root directory target (property change / deletion on `member` itself) leases `member`, not `zone` (WS-CON-05, #60).
    const directLeases: { member: boolean; zone: boolean } = { member: false, zone: false }
    await client.manager.withinSvnWrite(zone, [member], async () => {
      directLeases.member = existsSync(WorktreeLease.fileOf(member))
      directLeases.zone = existsSync(WorktreeLease.fileOf(zone))
    })
    expect(directLeases).toEqual({ member: true, zone: false })
  })

  /*
   * The person updates the main copy with another client. The poll reads "behind" from the server
   * and whether the main copy holds the landed revision locally; once it does, the row goes the way
   * a Remove takes it. Real svn on a disposable repository; skipped where svnadmin is missing.
   */
})
