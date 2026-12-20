import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionsSnapshot } from '../sessionManager/sessionManagerApi.types'
import type { SnapinDefinition } from './shared/snapinContract'
import { SnapinStore } from './shared/snapinStore'
import { SnapinsManager } from './snapinsManager'
import type { SnapinForm, SnapinsSettings, SnapinView } from './snapinsApi.types'
import { SnapinGate, SnapinTestRig } from './shared/snapinTestFixtures'

describe('SnapinsManager scheduling views', () => {
  let rig: SnapinTestRig
  beforeEach(async () => { rig = await SnapinTestRig.create() })
  afterEach(async () => { await rig.close(); vi.restoreAllMocks() })

  it('keeps identically titled projects in separate groups', async () => {
    await rig.item('one'); await rig.item('two')
    await rig.list()
    const view = await rig.manager.view('test')
    if (!view.ok) throw new Error(view.detail)
    expect(view.value.sections.find((section) => section.kind === 'items')).toMatchObject({ groups: [
      { title: 'Project', items: [{ key: 'one' }] }, { title: 'Project', items: [{ key: 'two' }] },
    ] })
  })

  it('lists a held item without a project, refuses Solve and queued launch, then resolves its configured target', async () => {
    const item = await rig.item('waiting', 'wt')
    const directory = item.projectDirectory
    item.projectDirectory = ''
    item.group = 'Configuration'
    item.hold = 'Choose a project in Settings'
    item.selectable = false
    rig.items.get('test')!.push({ ...item, key: 'cwd-hold', group: 'Existing project', projectDirectory: process.cwd() })
    await rig.list()
    const view = await rig.manager.view('test')
    if (!view.ok) throw new Error(view.detail)
    expect(view.value.state).toBe('idle')
    expect(view.value.sections.find(section => section.kind === 'items')).toMatchObject({ groups: [
      { title: 'Configuration', items: [{ key: item.key, state: 'held', hold: item.hold, selectable: false }] },
      { title: 'Existing project', items: [{ key: 'cwd-hold', state: 'held', selectable: false }] },
    ] })
    expect(rig.report).not.toHaveBeenCalled()
    await rig.press('solveAll')
    await rig.press('solveSelected', [item.key])
    expect(rig.store().current.queue).toEqual([])
    expect(rig.store().current.attempts).toEqual([])
    expect(rig.definitions[0]!.launchSpec).not.toHaveBeenCalled()
    expect(rig.sessions.createSession).not.toHaveBeenCalled()

    await rig.store().update(doc => ({ ...doc, queue: [{ itemKey: item.key, addedAt: rig.now }] }))
    await rig.tick()
    expect(rig.store().current.queue).toEqual([{ itemKey: item.key, addedAt: rig.now }])
    expect(rig.store().current.attempts).toEqual([])
    expect(rig.definitions[0]!.launchSpec).not.toHaveBeenCalled()
    expect(rig.sessions.createSession).not.toHaveBeenCalled()

    const alias = join(rig.root, 'configured-alias')
    await symlink(directory, alias, 'junction')
    item.projectDirectory = alias
    delete item.hold
    item.selectable = true
    rig.now += 10_000
    await rig.list()
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
    expect(rig.definitions[0]!.launchSpec).toHaveBeenCalledOnce()
    expect(vi.mocked(rig.definitions[0]!.launchSpec).mock.calls[0]![2].projectDirectory).toBe(await realpath(directory))
    expect(rig.store().current.queue).toEqual([])
    expect(rig.store().current.attempts).toMatchObject([{ itemKey: item.key, projectDirectory: await realpath(directory) }])
    expect(rig.report).not.toHaveBeenCalled()
  })

  it.each([
    { hold: undefined, selectable: true },
    { hold: 'Choose a project', selectable: true },
    { hold: undefined, selectable: false },
  ])('refuses an empty project unless both held and nonselectable: %o', async flags => {
    const item = await rig.item('invalid', 'wt')
    Object.assign(item, flags, { projectDirectory: '' })
    await rig.list()
    const view = await rig.manager.view('test')
    if (!view.ok) throw new Error(view.detail)
    expect(view.value.state).toBe('unavailable')
    expect(view.value.sections.find(section => section.kind === 'items')).toMatchObject({ groups: [] })
    expect(rig.report).toHaveBeenCalledOnce()
    expect(rig.report).toHaveBeenCalledWith(expect.stringContaining('realpath'))
    await rig.press('solveAll')
    expect(rig.store().current.queue).toEqual([])
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
  })

  it.each(['solveAll', 'solveSelected'])('keeps completed keys ineligible through %s and admits a new key', async action => {
    const first = await rig.item(`main:records.commit:${'a'.repeat(64)}`, 'wt', 'test', rig.root)
    await rig.list()
    await rig.press('solveSelected', [first.key])
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
    const session = rig.snapshot.sessions[0]!
    session.life = 'ended'
    session.worktreeView = { version: 1, phase: 'landed', outOfDate: 0, conflicts: 0, summary: '' }
    vi.mocked(rig.definitions[0]!.evidence).mockResolvedValueOnce({ published: true, detail: 'landed' })
    await rig.tick()
    expect(rig.store().current.attempts[0]?.phase).toBe('completed')

    rig.now += 30_000
    await rig.list()
    const view = await rig.manager.view('test')
    if (!view.ok) throw new Error(view.detail)
    expect(view.value.sections.find(section => section.kind === 'items')).toMatchObject({ groups: [
      { items: [{ key: first.key, state: 'done', selectable: false }] },
    ] })
    expect(await rig.press('restart', [first.key])).toMatchObject({ ok: false, code: 'invalid-items' })
    await rig.press(action, [first.key])
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
    expect(rig.store().current.queue).toEqual([])

    await rig.store().update(doc => ({ ...doc, queue: [{ itemKey: first.key, addedAt: rig.now }] }))
    await rig.tick()
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
    expect(rig.store().current.queue).toEqual([])

    const fresh = await rig.item(`main:records.commit:${'b'.repeat(64)}`, 'wt', 'test', rig.root)
    rig.now += 30_000
    await rig.list()
    const freshView = await rig.manager.view('test')
    if (!freshView.ok) throw new Error(freshView.detail)
    const rows = freshView.value.sections.flatMap(section => section.kind === 'items' ? section.groups.flatMap(group => group.items) : [])
    expect(rows.find(row => row.key === fresh.key)).toMatchObject({ state: 'ready', selectable: true })
    await rig.press(action, [fresh.key])
    expect(rig.sessions.createSession).toHaveBeenCalledTimes(2)
    expect(rig.store().current.attempts.map(attempt => attempt.itemKey)).toEqual([first.key, fresh.key])
  })

  it('opens the newest worker and returns distinct missing/broker refusals', async () => {
    await rig.item('one'); await rig.list()
    expect(await rig.press('openWorker', ['one'])).toMatchObject({ ok: false, code: 'no-session' })
    await rig.press('solveSelected', ['one'])
    expect(await rig.press('openWorker', ['one'])).toMatchObject({ ok: true })
    expect(rig.sessions.openTerminal).toHaveBeenCalledWith(rig.store().current.attempts[0]?.sessionId)
    vi.mocked(rig.sessions.openTerminal).mockResolvedValueOnce({ error: 'window gone' })
    expect(await rig.press('openWorker', ['one'])).toMatchObject({ ok: false, code: 'tab-unavailable', detail: 'window gone' })
  })

  it('waits for a fresh kind-settings listing while preserving the ten-second throttle', async () => {
    const item = await rig.item('one', 'wc')
    await rig.list()
    rig.settings.kinds.test = { modes: { [item.projectDirectory]: 'wt' } }
    item.mode = 'wt'
    await rig.press('solveSelected', ['one'])
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    expect(rig.definitions[0]!.list).toHaveBeenCalledOnce()
    rig.now += 10_000
    await rig.tick()
    expect(rig.store().current.attempts[0]?.mode).toBe('wt')
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
  })

  it('holds on a foreign junction alias and retries unavailable foreign directories', async () => {
    const item = await rig.item('one')
    const foreign = SnapinTestRig.session('foreign')
    const alias = join(rig.root, 'alias')
    await symlink(item.projectDirectory, alias, 'junction')
    foreign.directory = { mode: 'adHoc', path: alias }
    rig.snapshot.sessions.push(foreign)
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    expect(JSON.stringify(await rig.manager.view('test'))).toContain('session Worker works here')
    foreign.directory = { mode: 'adHoc', path: join(rig.root, 'unavailable') }
    await rig.tick()
    expect(rig.report).toHaveBeenCalled()
    expect(rig.manager['timer']).not.toBeNull()
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    await mkdir(foreign.directory.path)
    await rig.tick()
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
  })

  it.each([['release', 'restart'], ['restart', 'release']])('applies %s then %s without resurrecting a released lease', async (first, second) => {
    const item = await rig.item('one')
    await rig.attempt({ phase: 'ended', endedReason: 'ended-without-result', projectDirectory: item.projectDirectory })
    await rig.list()
    vi.mocked(rig.sessions.createSession).mockResolvedValue({ ok: false, code: 'invalid-spec', detail: 'x' })
    await Promise.all([rig.manager.press('test', `shared.${first}`, ['one']), rig.manager.press('test', `shared.${second}`, ['one'])])
    await rig.tick()
    expect(rig.store().current.attempts.some((a) => a.leaseHeld)).toBe(false)
    expect(rig.store().current.attempts[1]).toMatchObject({ endedReason: 'create-refused:invalid-spec' })
    expect(rig.store().current.attempts[1]?.leaseFrom).toBeUndefined()
  })

  it('names a live older lease holder and opens holder and newest separately', async () => {
    await rig.item('one')
    const a = await rig.attempt({ phase: 'ended', sessionId: 'holder' })
    await rig.attempt({ phase: 'completed', sessionId: 'latest', leaseHeld: false, resultsSettled: true })
    rig.snapshot.sessions.push(SnapinTestRig.session('holder', a.attemptId), SnapinTestRig.session('latest', undefined, 'ended'))
    await rig.tick()
    expect(await rig.press('release', ['one'])).toMatchObject({ ok: false, code: 'session-live', detail: expect.stringContaining(a.attemptId.slice(0, 8)) })
    await rig.press('openHolder', ['one']); await rig.press('openWorker', ['one'])
    expect(rig.sessions.openTerminal).toHaveBeenNthCalledWith(1, 'holder')
    expect(rig.sessions.openTerminal).toHaveBeenNthCalledWith(2, 'latest')
  })

  it('applies Release after an awaited settle and logs the stale command once', async () => {
    const a = await rig.attempt({ phase: 'review' })
    await rig.tick()
    const gate = new SnapinGate()
    vi.mocked(rig.definitions[0]!.evidence).mockImplementationOnce(async () => {
      await gate.hold()
      return { published: true, detail: 'published' }
    })
    rig.now += 30_000
    const ticking = rig.tick()
    await gate.reached
    expect(await rig.manager.press('test', 'shared.release', [a.itemKey])).toMatchObject({ ok: true })
    gate.release(); await ticking
    expect(rig.store().current.attempts[0]).toMatchObject({ phase: 'completed', leaseHeld: false })
    expect((await rig.manager['kinds'].get('test')!.log.read()).filter((line) => line.text.includes('Release no longer applies'))).toHaveLength(1)
  })

  it('refuses live Release and allows it after the session ends', async () => {
    const a = await rig.attempt()
    const session = SnapinTestRig.session('worker', a.attemptId)
    rig.snapshot.sessions.push(session)
    await rig.tick()
    expect(await rig.press('release', ['one'])).toMatchObject({ ok: false, code: 'session-live' })
    session.life = 'ended'
    expect(await rig.press('release', ['one'])).toMatchObject({ ok: true })
    expect(rig.store().current.attempts[0]).toMatchObject({ phase: 'ended', endedReason: 'released', leaseHeld: false })
  })

  it('returns a refused replacement lease to its predecessor and reads that holder on the next Restart', async () => {
    const item = await rig.item('one')
    const a = await rig.attempt({ phase: 'ended', projectDirectory: item.projectDirectory })
    await rig.list()
    vi.mocked(rig.sessions.createSession).mockResolvedValue({ ok: false, code: 'invalid-spec', detail: 'x' })
    await rig.press('restart', ['one'])
    expect(rig.store().current.attempts[0]?.leaseHeld).toBe(true)
    await rig.press('restart', ['one'])
    expect(rig.store().current.attempts[2]?.leaseFrom).toBe(a.attemptId)
    expect(rig.store().current.attempts[0]?.leaseHeld).toBe(true)
    await rig.press('release', ['one'])
    expect(rig.store().current.attempts.some((attempt) => attempt.leaseHeld)).toBe(false)
  })

  it('keeps an older WC holder visible after a WT Restart completes and releases it explicitly', async () => {
    const item = await rig.item('one', 'wt')
    const a = await rig.attempt({ phase: 'ended', mode: 'wc', projectDirectory: item.projectDirectory })
    await rig.list(); await rig.press('restart', ['one'])
    expect(rig.store().current.attempts[1]).toMatchObject({ mode: 'wt', leaseHeld: false })
    expect(rig.store().current.attempts[1]?.leaseFrom).toBeUndefined()
    vi.mocked(rig.definitions[0]!.evidence).mockResolvedValue({ published: true, detail: 'published' })
    await rig.tick()
    expect(rig.store().current.attempts[1]?.phase).toBe('completed')
    expect(JSON.stringify(await rig.manager.view('test'))).toContain(`WC lease held by attempt ${a.attemptId.slice(0, 8)}`)
    await rig.press('release', ['one'])
    expect(rig.store().current.attempts[0]?.leaseHeld).toBe(false)
  })

  it('refuses Restart after the item disappears', async () => {
    await rig.attempt({ phase: 'ended' })
    await rig.tick()
    expect(await rig.press('restart', ['one'])).toMatchObject({ ok: false, code: 'invalid-items' })
  })

  it('reads fresh foreign-session facts after an awaited settle before WC admission', async () => {
    const item = await rig.item('next')
    const a = await rig.attempt({ itemKey: 'old', mode: 'wt', leaseHeld: false })
    rig.snapshot.sessions.push(SnapinTestRig.session('old', a.attemptId))
    await rig.tick()
    await rig.store().update((doc) => ({ ...doc, queue: [{ itemKey: 'next', addedAt: rig.now }] }))
    const gate = new SnapinGate()
    vi.mocked(rig.definitions[0]!.evidence).mockImplementationOnce(async () => {
      await gate.hold()
      return { published: false }
    })
    rig.now += 30_000
    const ticking = rig.tick()
    await gate.reached
    const foreign = SnapinTestRig.session('foreign')
    foreign.directory = { mode: 'adHoc', path: item.projectDirectory }
    rig.snapshot.sessions.push(foreign)
    gate.release(); await ticking
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    expect(JSON.stringify(await rig.manager.view('test'))).toContain('session Worker works here')
  })
})

describe('SnapinsManager', () => {
  let directory: string
  let manager: SnapinsManager
  let now: number
  let snapshot: SessionsSnapshot
  let definition: SnapinDefinition
  let settings: SnapinsSettings
  const changed = vi.fn()
  const report = vi.fn()
  const snapshotRead = vi.fn(() => snapshot)
  // The ticks a wake or press started, reruns included: a tick writes the state files, and on a loaded
  // machine that takes longer than `vi.waitFor`'s 1 s.
  const ticked = async (): Promise<void> => { while (manager['ticking']) await manager['ticking'] }
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'snapins-manager-'))
    now = 100
    snapshot = { revision: 0, reconciled: true, sessions: [], categories: [], orphans: [],
      host: { presence: 'running', hostVersion: null, hostInstanceId: null, liveCount: 0, lastStartError: null } }
    definition = { kind: 'test', title: 'Test', colour: 'cyan', menuOrder: 1,
      settings: { fields: async () => [], validate: () => null },
      list: vi.fn<SnapinDefinition['list']>(async () => ({ ok: true, items: [] })), launchSpec: async () => ({ hold: 'not ready' }),
      evidence: async () => ({ published: false }), solveAllOrder: (items) => items,
      press: async () => ({ kind: 'refused', code: 'unknown-action', detail: 'unknown' }) }
    vi.clearAllMocks()
    settings = { limit: 4, agents: ['claude'], workerPrompts: {}, kinds: {} }
    manager = new SnapinsManager({ directory, definitions: [definition], now: () => now, onChanged: changed, report,
      settings: () => settings,
      ports: { sessions: { snapshot: snapshotRead, versioningMode: () => 'checkpoints', openTerminal: async () => 'missing-session',
        createSession: async () => { throw new Error('must not launch') }, worktreeResults: async () => ({ ok: true, value: { results: [] } }),
        acknowledgeWorktreeResult: async (actionId) => ({ ok: true, value: { actionId } }),
        seedCommitActions: async (_sessionId, actions) => ({ ok: true, value: { seeded: actions.length } }) },
        svn: { urlOf: async () => ({ ok: true, value: '' }), listAtHead: async () => ({ ok: true, value: [] }),
          changedNames: async () => ({ ok: true, value: [] }), externals: async () => ({ ok: true, value: [] }) },
        projects: { projects: async () => [] } } })
  })
  afterEach(async () => {
    await manager.stop()
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  it('coalesces five wake calls during a tick into exactly one rerun', async () => {
    const gate = new SnapinGate()
    vi.mocked(definition.list).mockImplementationOnce(async () => {
      await gate.hold()
      return { ok: true, items: [] }
    })
    await manager.press('test', 'shared.refresh')
    await gate.reached
    for (let i = 0; i < 5; i++) manager.wake()
    gate.release()
    await ticked()
    expect(snapshotRead).toHaveBeenCalledTimes(2)
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('keeps the view revision and lists neither on a read nor on a wake', async () => {
    manager.wake()
    await ticked()
    expect(changed).toHaveBeenCalledTimes(1)
    const first = await manager.view('test')
    expect(snapshotRead).toHaveBeenCalledTimes(1)
    manager.wake()
    await ticked()
    expect(snapshotRead).toHaveBeenCalledTimes(2)
    now += 60_000
    expect(await manager.view('test')).toEqual(first)
    manager.wake()
    await ticked()
    expect(snapshotRead).toHaveBeenCalledTimes(3)
    expect(changed).toHaveBeenCalledTimes(1)
    expect(definition.list).not.toHaveBeenCalled()
    await manager.press('test', 'shared.refresh')
    await ticked()
    expect(definition.list).toHaveBeenCalledOnce()
  })

  it('reports a rejected tick and accepts a subsequent wake', async () => {
    snapshotRead.mockImplementationOnce(() => { throw new Error('snapshot failed') })
    manager.wake()
    await ticked()
    expect(report).toHaveBeenCalledTimes(1)
    manager.wake()
    await ticked()
    expect(manager.list().kinds[0].state).toBe('unconfigured')
    expect(report).toHaveBeenCalledTimes(1)
  })

  it('queues commands before reconcile and applies each as one write in arrival order', async () => {
    snapshot.reconciled = false
    const writes = vi.spyOn(SnapinStore.prototype, 'update')
    expect(await manager.press('test', 'shared.refresh')).toMatchObject({ ok: true })
    expect(await manager.press('test', 'shared.refresh')).toMatchObject({ ok: true })
    await ticked()
    expect(changed).toHaveBeenCalled()
    expect(writes).not.toHaveBeenCalled()
    snapshot.reconciled = true
    manager.wake()
    await ticked()
    expect(writes).toHaveBeenCalledTimes(2)
  })

  it('stops further writes in a kind after the first write refusal', async () => {
    snapshot.reconciled = false
    const writes = vi.spyOn(SnapinStore.prototype, 'update').mockResolvedValue(false)
    await manager.press('test', 'shared.refresh')
    await manager.press('test', 'shared.refresh')
    await ticked()
    expect(changed).toHaveBeenCalled()
    snapshot.reconciled = true
    manager.wake()
    await ticked()
    expect(writes).toHaveBeenCalledTimes(1)
    await manager.stop()
    expect(writes).toHaveBeenCalledTimes(1)
  })

  it('returns explicit refusals and prevents all wakes after stop', async () => {
    expect(await manager.view('gone')).toMatchObject({ ok: false, code: 'unknown-kind' })
    expect(await manager.press('test', 'gone')).toMatchObject({ ok: false, code: 'unknown-action' })
    await manager.stop()
    manager.wake()
    expect(snapshotRead).not.toHaveBeenCalled()
    expect(await manager.press('test', 'shared.refresh')).toMatchObject({ ok: false, code: 'stopping' })
  })

  it('offers configured agents only for nonblank templates containing the pass placeholder', async () => {
    manager.wake()
    await ticked()
    expect(changed).toHaveBeenCalledOnce()
    settings.workerPrompts.claude = 'work {pass}'
    expect(manager.list().kinds[0].state).toBe('idle')
    settings.workerPrompts.claude = ' '
    expect(manager.list().kinds[0].state).toBe('unconfigured')
    settings.workerPrompts.claude = 'work without a pass'
    expect(manager.list().kinds[0].state).toBe('unconfigured')
  })

  it('keeps the last listing and queue on failure and clears unavailable on recovery', async () => {
    const item = { key: 'one', title: 'One', group: 'Project', mode: 'wt' as const, projectDirectory: directory,
      selectable: true, actions: [], payload: {} }
    vi.mocked(definition.list).mockResolvedValueOnce({ ok: true, items: [item] })
    const state = new SnapinStore(join(directory, 'test'), 'test', { now: () => now, report })
    await state.read()
    await state.update((doc) => ({ ...doc, queue: [{ itemKey: 'one', addedAt: now }] }))
    manager.wake()
    await ticked()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(definition.list).toHaveBeenCalledOnce()
    now += 10_000
    vi.mocked(definition.list).mockResolvedValueOnce({ ok: false, detail: 'source unavailable' })
    await manager.press('test', 'shared.refresh')
    await ticked()
    expect(manager.list().kinds[0].state).toBe('unavailable')
    expect(changed).toHaveBeenCalledTimes(2)
    expect(await manager.view('test')).toMatchObject({ ok: true, value: { sections: [
      { kind: 'notice', text: 'source unavailable' }, { kind: 'items', groups: [{ items: [{ key: 'one' }] }] }, { kind: 'log' },
    ] } })
    const unchanged = new SnapinStore(join(directory, 'test'), 'test', { now: () => now, report })
    expect(await unchanged.read()).toMatchObject({ ok: true, document: { queue: [{ itemKey: 'one' }] } })
    now += 10_000
    vi.mocked(definition.list).mockResolvedValueOnce({ ok: true, items: [item] })
    await manager.press('test', 'shared.refresh')
    await ticked()
    expect(manager.list().kinds[0].state).toBe('unconfigured')
  })

  it('waits for an in-flight tick on stop', async () => {
    const gate = new SnapinGate()
    vi.mocked(definition.list).mockImplementationOnce(async () => {
      await gate.hold()
      return { ok: true, items: [] }
    })
    await manager.press('test', 'shared.refresh')
    await gate.reached
    let stopped = false
    const stopping = manager.stop().then(() => { stopped = true })
    await Promise.resolve()
    expect(stopped).toBe(false)
    gate.release()
    await stopping
    expect(stopped).toBe(true)
  })
})

describe('SnapinsManager source hooks', () => {
  let rig: SnapinTestRig
  let definition: SnapinDefinition
  beforeEach(async () => {
    rig = await SnapinTestRig.create()
    definition = rig.definitions[0]!
  })
  afterEach(async () => { await rig.close(); vi.restoreAllMocks() })

  it('calls a source press once at request time with scope, item keys and value, before any tick', async () => {
    const press = vi.fn<SnapinDefinition['press']>(async () => ({ kind: 'refused', code: 'invalid-value', detail: 'pick a level' }))
    definition.press = press
    const wake = vi.spyOn(rig.manager, 'wake')
    expect(await rig.manager.press('test', 'source.solve', ['t1', 't2'], { scope: 'p1', value: { level: 'plan' } }))
      .toEqual({ ok: false, code: 'invalid-value', detail: 'pick a level' })
    expect(press).toHaveBeenCalledOnce()
    expect(press.mock.calls[0]![2]).toEqual({ actionId: 'source.solve', scope: 'p1', itemKeys: ['t1', 't2'], value: { level: 'plan' } })
    expect(wake).not.toHaveBeenCalled()
    expect(rig.manager['kinds'].get('test')!.commands).toEqual([])
  })

  it('returns the form of an input answer without queuing, waking or marking the source changed', async () => {
    const form: SnapinForm = { title: 'Solve 2 tickets', submit: 'Solve', fields: [
      { kind: 'select', id: 'level', label: 'Level', value: '', options: [{ value: 'plan', label: 'plan' }], required: true }] }
    definition.press = vi.fn<SnapinDefinition['press']>(async () => ({ kind: 'input', form }))
    const wake = vi.spyOn(rig.manager, 'wake')
    expect(await rig.manager.press('test', 'source.solve', ['t1'])).toEqual({ ok: true, value: { input: form } })
    expect(wake).not.toHaveBeenCalled()
    expect(rig.manager['kinds'].get('test')!).toMatchObject({ commands: [], sourceChanged: false, relist: false })
  })

  it('answers refused unknown-action from Review todos style sources without a declared item action', async () => {
    expect(await rig.manager.press('test', 'source.anything')).toMatchObject({ ok: false, code: 'unknown-action' })
  })

  it('relists before applying a Solve that a source press queued while a tick was running', async () => {
    await rig.list()
    const launcher = rig.manager['kinds'].get('test')!.launcher!
    const gate = new SnapinGate()
    const bind = launcher.bindUnbound.bind(launcher)
    vi.spyOn(launcher, 'bindUnbound').mockImplementationOnce(async (guard) => { await gate.hold(); return bind(guard) })
    rig.manager.wake()
    await gate.reached
    await rig.item('g1')
    definition.press = vi.fn<SnapinDefinition['press']>(async () => ({ kind: 'done', enqueue: ['g1'] }))
    expect(await rig.manager.press('test', 'source.solve', ['t1'])).toMatchObject({ ok: true })
    gate.release()
    while (rig.manager['ticking']) await rig.manager['ticking']
    expect(rig.store().current.queue.some((entry) => entry.itemKey === 'g1')
      || rig.store().current.attempts.some((attempt) => attempt.itemKey === 'g1')).toBe(true)
  })

  it('relists after a done answer with enqueue, then queues the key and skips a completed one with a log line', async () => {
    await rig.item('g1'); await rig.item('g2')
    await rig.list()
    await rig.attempt({ itemKey: 'g2', phase: 'completed', completedAt: rig.now })
    rig.now += 1_000
    definition.press = vi.fn<SnapinDefinition['press']>(async () => ({ kind: 'done', enqueue: ['g1', 'g2'] }))
    const listed = vi.mocked(definition.list).mock.calls.length
    expect(await rig.manager.press('test', 'source.solve', ['t1'])).toEqual({ ok: true, value: { accepted: true } })
    while (rig.manager['ticking']) await rig.manager['ticking']
    expect(vi.mocked(definition.list).mock.calls.length).toBe(listed + 1)
    expect(rig.store().current.queue.some((entry) => entry.itemKey === 'g2')).toBe(false)
    expect(rig.store().current.queue.some((entry) => entry.itemKey === 'g1')
      || rig.store().current.attempts.some((attempt) => attempt.itemKey === 'g1')).toBe(true)
    const view = await rig.manager.view('test')
    if (!view.ok) throw new Error(view.detail)
    expect(view.value.sections.find((section) => section.kind === 'log')).toMatchObject({
      lines: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('Skipped g2') })]) })
  })

  it('releases the WC lease an ended attempt kept on a done answer with release, so a later Start is admitted', async () => {
    const item = await rig.item('g1')
    await rig.list()
    const ended = await rig.attempt({ itemKey: 'g1', phase: 'ended', endedReason: 'ended-without-result', endedAt: rig.now, leaseHeld: true,
      projectDirectory: item.projectDirectory, outcome: { kind: 'analysis', detail: 'plan approval: docs/plan.md\nmore', at: rig.now } })
    await rig.tick()
    const view = rig.context().items().find((entry) => entry.key === 'g1')
    expect(view).toMatchObject({ phase: 'ended', attemptId: ended.attemptId, endedReason: 'ended-without-result', detail: 'plan approval: docs/plan.md' })
    await rig.press('solveSelected', ['g1'])
    expect(rig.store().current.queue).toEqual([expect.objectContaining({ itemKey: 'g1' })])
    await rig.tick()
    expect(rig.store().current.attempts).toHaveLength(1)
    expect(rig.manager['kinds'].get('test')!.holds.get('g1')).toBe('working copy busy')
    await rig.press('dequeue', ['g1'])
    definition.press = vi.fn<SnapinDefinition['press']>(async () => ({ kind: 'done', release: ['g1'] }))
    expect(await rig.manager.press('test', 'source.release', ['g1'])).toEqual({ ok: true, value: { accepted: true } })
    while (rig.manager['ticking']) await rig.manager['ticking']
    expect(rig.store().current.attempts[0]).toMatchObject({ attemptId: ended.attemptId, phase: 'ended', leaseHeld: false })
    await rig.press('solveSelected', ['g1'])
    await rig.tick()
    expect(rig.store().current.attempts).toHaveLength(2)
    expect(rig.store().current.attempts[1]).toMatchObject({ itemKey: 'g1', leaseHeld: true })
  })

  it('passes the scope and its item views to sections and refuses a scope of a source without sections', async () => {
    ;(await rig.item('one')).scope = 'p1'
    await rig.item('two')
    await rig.list()
    expect(await rig.manager.view('test', 'x')).toMatchObject({ ok: false, code: 'unknown-scope' })
    const unscoped = await rig.manager.view('test')
    const sections = vi.fn<NonNullable<SnapinDefinition['sections']>>(async (_ctx, _values, view) =>
      [{ kind: 'progress', rows: [{ label: 'scope', value: String(view.scope) }] }])
    definition.sections = sections
    const scoped = await rig.manager.view('test', 'p1')
    if (!scoped.ok || !unscoped.ok) throw new Error('view refused')
    expect(sections.mock.calls[0]![2]).toMatchObject({ scope: 'p1', limit: 4, items: [expect.objectContaining({ key: 'one', scope: 'p1', phase: 'ready' })] })
    expect(scoped.value.scope).toBe('p1')
    const kinds = (view: SnapinView) => view.sections.map((section) => section.kind).filter((kind) => kind !== 'notice')
    expect(kinds(scoped.value)).toEqual(['progress'])
    const whole = await rig.manager.view('test')
    if (!whole.ok) throw new Error(whole.detail)
    expect(kinds(whole.value)).toEqual(['progress', 'log'])
    expect(sections.mock.calls[1]![2].scope).toBeNull()
    expect(sections.mock.calls[1]![2].items.map((item) => item.key)).toEqual(['one', 'two'])
    delete definition.sections
    expect(await rig.manager.view('test')).toEqual(unscoped)
  })

  it('calls shown with the scope of a shared refresh', async () => {
    const shown = vi.fn<NonNullable<SnapinDefinition['shown']>>()
    definition.shown = shown
    await rig.manager.press('test', 'shared.refresh', [], { scope: 'p1' })
    expect(shown).toHaveBeenCalledWith(expect.anything(), {}, 'p1')
  })

  it('bumps the revision once and pushes on changed outside a tick, and relists inside the throttle on invalidate', async () => {
    await rig.list()
    const before = await rig.manager.view('test')
    if (!before.ok) throw new Error(before.detail)
    rig.changed.mockClear()
    rig.context().changed()
    while (rig.manager['ticking']) await rig.manager['ticking']
    const after = await rig.manager.view('test')
    if (!after.ok) throw new Error(after.detail)
    expect(after.value.revision).toBe(before.value.revision + 1)
    expect(rig.changed).toHaveBeenCalledOnce()
    expect(rig.changed).toHaveBeenCalledWith('test')
    const listed = vi.mocked(definition.list).mock.calls.length
    rig.now += 1_000
    rig.context().invalidate()
    while (rig.manager['ticking']) await rig.manager['ticking']
    expect(vi.mocked(definition.list).mock.calls.length).toBe(listed + 1)
  })

  it('returns from stop within two seconds when a definition stop never settles', async () => {
    vi.useFakeTimers()
    try {
      definition.stop = () => new Promise<void>(() => {})
      const stopping = rig.manager.stop()
      await vi.advanceTimersByTimeAsync(2_000)
      await stopping
    } finally { vi.useRealTimers() }
  })
})

describe('SnapinsManager explicit start', () => {
  let rig: SnapinTestRig
  beforeEach(async () => { rig = await SnapinTestRig.create() })
  afterEach(async () => { await rig.close(); vi.restoreAllMocks() })

  it('starts an item at once with four busy attempts, counts it, and a queued Solve item then waits', async () => {
    for (const key of ['b1', 'b2', 'b3', 'b4']) {
      await rig.item(key, 'wt')
      await rig.attempt({ itemKey: key, mode: 'wt', leaseHeld: false })
    }
    await rig.item('queued', 'wt')
    await rig.item('now', 'wt')
    await rig.tick()
    await rig.list(); await rig.press('solveSelected', ['queued'])
    expect(rig.sessions.createSession).not.toHaveBeenCalled()

    const started = await rig.manager.contextOf('test')!.startNow('now')
    expect(started).toMatchObject({ ok: true, sessionId: expect.any(String) })
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
    const attempt = rig.store().current.attempts.find((entry) => entry.itemKey === 'now')!
    expect(attempt).toMatchObject({ phase: 'pending', sessionId: started.ok ? started.sessionId : '' })
    expect(rig.store().current.queue.map((entry) => entry.itemKey)).toEqual(['queued'])

    // Ending one busy attempt frees a slot only for the queue if the explicit start is not counted; it is.
    await rig.store().update((doc) => { doc.attempts.find((entry) => entry.itemKey === 'b1')!.phase = 'ended'; return doc })
    await rig.tick()
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
  })

  it('refuses an unlisted item, a held one and one with a running attempt, without creating a session', async () => {
    await rig.item('held', 'wt')
    rig.items.get('test')![0]!.hold = 'binding broken'
    await rig.item('busy', 'wt')
    await rig.attempt({ itemKey: 'busy', mode: 'wt', leaseHeld: false })
    await rig.tick()
    const ctx = rig.manager.contextOf('test')!
    expect(await ctx.startNow('missing')).toEqual({ ok: false, detail: 'The item is not listed' })
    expect(await ctx.startNow('held')).toEqual({ ok: false, detail: 'binding broken' })
    expect(await ctx.startNow('busy')).toEqual({ ok: false, detail: 'The item already has a running attempt' })
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    expect(rig.manager.contextOf('nope')).toBeNull()
  })

  it('needs no worker template: the source names the prompt, and its refusal is answered', async () => {
    await rig.item('now', 'wt')
    rig.settings.workerPrompts = {}
    rig.settings.agents = []
    vi.mocked(rig.definitions[0]!.launchSpec).mockResolvedValueOnce({ directory: { mode: 'adHoc', path: rig.root }, title: 'Now', number: 'i1',
      promptTemplate: 'Stage {pass}', task: { agent: { agentId: 'antigravity' } }, work: { kind: 'fixture' } })
    await rig.tick()
    const ctx = rig.manager.contextOf('test')!
    expect(await ctx.startNow('now')).toMatchObject({ ok: true })
    expect(vi.mocked(rig.sessions.createSession).mock.calls[0]![0].agent).toMatchObject({ agentId: 'antigravity' })
    await rig.store().update((doc) => { doc.attempts[0]!.phase = 'ended'; return doc })
    vi.mocked(rig.definitions[0]!.launchSpec).mockResolvedValueOnce({ hold: 'all tickets of this group are closed' })
    expect(await ctx.startNow('now')).toEqual({ ok: false, detail: 'all tickets of this group are closed' })
  })
})

describe('SnapinsManager explicit start in a working copy', () => {
  let rig: SnapinTestRig
  beforeEach(async () => { rig = await SnapinTestRig.create() })
  afterEach(async () => { await rig.close(); vi.restoreAllMocks() })

  it('refuses a WC start while another attempt holds the working copy or a foreign session works there', async () => {
    const shared = join(rig.root, 'Shared')
    await rig.item('holder', 'wc', 'test', shared)
    await rig.item('now', 'wc', 'test', shared)
    const holder = await rig.attempt({ itemKey: 'holder', title: 'Holder', projectDirectory: await realpath(shared) })
    await rig.tick()
    const ctx = rig.manager.contextOf('test')!
    expect(await ctx.startNow('now')).toEqual({ ok: false, detail: `working copy busy: Holder holds it (attempt ${holder.attemptId.slice(0, 8)})` })

    await rig.store().update((doc) => { doc.attempts[0]!.phase = 'ended'; doc.attempts[0]!.leaseHeld = false; return doc })
    rig.snapshot.sessions.push({ ...SnapinTestRig.session('mine'), title: 'Person', directory: { mode: 'adHoc', path: shared } } as never)
    expect(await ctx.startNow('now')).toEqual({ ok: false, detail: 'session Person works here' })
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
  })
})

describe('SnapinsManager attempt items', () => {
  let rig: SnapinTestRig
  beforeEach(async () => { rig = await SnapinTestRig.create() })
  afterEach(async () => { await rig.close(); vi.restoreAllMocks() })

  const plan = async (name = 'x-plan.md') => {
    const directory = join(rig.root, 'Project', '.aidocs', 'plans')
    await mkdir(directory, { recursive: true })
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(directory, name), '# plan\n')
    rig.manager['options'].ports.projects = { projects: async () => [{ categoryId: 'apps', categoryPath: rig.root, projectPath: join(rig.root, 'Project') }] }
    return realpath(join(directory, name))
  }

  it('sets a ticket session\'s items with its file, reports delivered ones and withdraws them with an empty list', async () => {
    const file = await plan()
    await rig.attempt({ itemKey: 'one', sessionId: 's1', mode: 'wt', leaseHeld: false })
    expect(rig.manager.itemsOf('s1')).toEqual({ ok: true, value: null })
    expect(await rig.manager.setItems('s1', { path: file, ids: ['U1', 'U2'] }))
      .toEqual({ ok: true, value: { path: file, set: ['U1', 'U2'], delivered: [], applied: [] } })
    expect(await rig.manager.deliver('s1', ['U1'])).toMatchObject({ ok: true, value: { delivered: ['U1'] } })
    expect(await rig.manager.deliver('s1', ['U3'])).toEqual({ ok: false, code: 'invalid-items', detail: 'U3 are not items of this attempt' })
    expect(await rig.manager.deliver('s1', ['U1&calc'])).toMatchObject({ ok: false, code: 'invalid-items' })
    expect(await rig.manager.deliver('s1', [])).toMatchObject({ ok: true, value: { delivered: [] } })
    expect(rig.changed).toHaveBeenCalledWith('test')
  })

  it('reads an attempt\'s items by its id and records applied ids of its set once', async () => {
    const file = await plan()
    const attempt = await rig.attempt({ itemKey: 'one', sessionId: 's1', mode: 'wt', leaseHeld: false })
    expect(rig.manager.attemptItems(attempt.attemptId)).toBeNull()
    expect(await rig.manager.markApplied(attempt.attemptId, ['U1'])).toBe(false)
    await rig.manager.setItems('s1', { path: file, ids: ['U1', 'U2'] })
    expect(await rig.manager.markApplied(attempt.attemptId, ['U1', 'U9'])).toBe(true)
    expect(await rig.manager.markApplied(attempt.attemptId, ['U1'])).toBe(true)
    expect(rig.manager.attemptItems(attempt.attemptId)).toEqual({ path: file, set: ['U1', 'U2'], delivered: [], applied: ['U1'] })
    expect(rig.manager.attemptItems('gone')).toBeNull()
  })

  it('counts per file the applied ids over the union of the item sets of its attempts', async () => {
    const file = await plan()
    const one = await rig.attempt({ itemKey: 'one', sessionId: 's1', mode: 'wt', leaseHeld: false })
    await rig.attempt({ itemKey: 'two', sessionId: 's2', mode: 'wt', leaseHeld: false })
    expect(rig.manager.itemProgress()).toEqual([])
    await rig.manager.setItems('s1', { path: file, ids: ['U1', 'U2'] })
    await rig.manager.setItems('s2', { path: file, ids: ['U3'] })
    await rig.manager.markApplied(one.attemptId, ['U1'])
    expect(rig.manager.itemProgress()).toEqual([{ path: file, applied: 1, total: 3 }])
  })

  it('refuses a session without an attempt, a path outside the catalog and an id another attempt of the file holds', async () => {
    const file = await plan()
    await rig.attempt({ itemKey: 'one', title: 'Holder', sessionId: 's1', mode: 'wt', leaseHeld: false })
    await rig.attempt({ itemKey: 'two', sessionId: 's2', mode: 'wt', leaseHeld: false })
    expect(await rig.manager.setItems('nobody', { ids: ['U1'] })).toMatchObject({ ok: false, code: 'no-attempt' })
    expect(await rig.manager.setItems('s1', { path: join(rig.root, 'missing.md'), ids: ['U1'] })).toMatchObject({ ok: false, code: 'not-a-file' })
    expect(await rig.manager.setItems('s1', { ids: ['U1'] })).toMatchObject({ ok: false, code: 'invalid-items' })
    await rig.manager.setItems('s1', { path: file, ids: ['U1', 'U2'] })
    const refused = await rig.manager.setItems('s2', { path: file, ids: ['U2', 'U3'] })
    expect(refused).toMatchObject({ ok: false, code: 'overlap' })
    expect(refused.ok ? '' : refused.detail).toMatch(/^U2 of .* are held by Holder/)
    expect(await rig.manager.setItems('s2', { path: file, ids: ['U3', 'U4'] })).toMatchObject({ ok: true })
  })

  it('releases the items of an ended WC attempt and clears what a released one delivered', async () => {
    const file = await plan()
    await rig.attempt({ itemKey: 'one', sessionId: 's1', mode: 'wc', leaseHeld: true, phase: 'working',
      items: { path: file, set: ['U1'], delivered: ['U1'], applied: [] } })
    await rig.attempt({ itemKey: 'two', sessionId: 's2', mode: 'wt', leaseHeld: false })
    expect(await rig.manager.setItems('s2', { path: file, ids: ['U1'] })).toMatchObject({ ok: false, code: 'overlap' })
    await rig.store().update((doc) => { doc.attempts[0]!.phase = 'ended'; return doc })
    expect(await rig.manager.setItems('s2', { path: file, ids: ['U1'] })).toMatchObject({ ok: true })
    await rig.tick()
    await rig.press('release', ['one'])
    expect(rig.store().current.attempts[0]!.items?.delivered).toEqual([])
  })
  it('lists attempts of any kind whose items name a file, oldest first, with their holds flag', async () => {
    const multi = await SnapinTestRig.create(['plans', 'tickets'])
    try {
      const file = join(multi.root, 'Project', '.aidocs', 'plans', 'a-plan.md')
      const other = join(multi.root, 'Project', '.aidocs', 'plans', 'b-plan.md')
      const newer = await multi.attempt({ itemKey: 't1', sessionId: 's2', mode: 'wt', phase: 'working', createdAt: 200, leaseHeld: false,
        items: { path: file, set: ['U2'], delivered: [], applied: [] } }, 'tickets')
      const older = await multi.attempt({ itemKey: 'p1', sessionId: 's1', mode: 'wt', phase: 'completed', createdAt: 100, leaseHeld: false,
        items: { path: file.toUpperCase(), set: ['U1'], delivered: ['U1'], applied: ['U1'] } }, 'plans')
      await multi.attempt({ itemKey: 'p2', sessionId: 's3', mode: 'wt', phase: 'working', createdAt: 150, leaseHeld: false,
        items: { path: other, set: ['U1'], delivered: [], applied: [] } }, 'plans')
      const listed = multi.manager.attemptsOf(file)
      expect(listed.map((row) => ({ id: row.record.attemptId, source: row.source, holds: row.holds }))).toEqual([
        { id: older.attemptId, source: 'plans', holds: false },
        { id: newer.attemptId, source: 'tickets', holds: true },
      ])
    } finally { await multi.close() }
  })

  it('finds an unsettled attempt carrying the same number on a file and clears once settled', async () => {
    const file = await plan()
    await rig.attempt({ itemKey: 'one', title: 'H1', sessionId: 's1', mode: 'wt', phase: 'working', leaseHeld: false,
      items: { path: file, set: ['U1'], delivered: [], applied: [] } })
    const session = SnapinTestRig.session('s1')
    session.title = '330-p261209-002e.H1 - H1'
    session.worktreeView = { phase: 'active' } as never
    rig.snapshot.sessions.push(session)

    const ctx = rig.manager.contextOf('test')!
    expect(ctx.numberHolder?.(file, 'p261209-002e.H1')).toEqual({ title: '330-p261209-002e.H1 - H1', sessionId: 's1' })
    expect(ctx.numberHolder?.(file, 'p261209-002e.H2')).toBeNull()

    await rig.store().update((doc) => { doc.attempts[0]!.phase = 'ended'; doc.attempts[0]!.endedReason = 'discarded'; return doc })
    session.worktreeView = { phase: 'removed' } as never
    expect(ctx.numberHolder?.(file, 'p261209-002e.H1')).toBeNull()
  })

  it('lists attempts of a single snap-in kind and itemKey oldest-first with holds', async () => {
    const first = await rig.attempt({ itemKey: 'tickets:aaaa', title: 'T1', sessionId: 's1', mode: 'wt', phase: 'completed', leaseHeld: false, createdAt: 100 })
    const second = await rig.attempt({ itemKey: 'tickets:aaaa', title: 'T2', sessionId: 's2', mode: 'wt', phase: 'working', leaseHeld: false, createdAt: 200 })
    await rig.attempt({ itemKey: 'tickets:bbbb', title: 'Other', sessionId: 's3', mode: 'wt', phase: 'working', leaseHeld: false, createdAt: 150 })
    expect(rig.manager.attemptsOfItem('test', 'tickets:aaaa').map((row) => ({ id: row.record.attemptId, holds: row.holds }))).toEqual([
      { id: first.attemptId, holds: false },
      { id: second.attemptId, holds: true },
    ])
    expect(rig.manager.attemptsOfItem('missing', 'tickets:aaaa')).toEqual([])
  })
})

describe('SnapinsManager WC start of an excluded caller', () => {
  let rig: SnapinTestRig
  beforeEach(async () => { rig = await SnapinTestRig.create() })
  afterEach(async () => { await rig.close(); vi.restoreAllMocks() })

  it('starts a WC item while its caller works in the copy', async () => {
    const shared = join(rig.root, 'Shared')
    const item = await rig.item('now', 'wc', 'test', shared)
    item.excludeSession = 'caller'
    rig.snapshot.sessions.push({ ...SnapinTestRig.session('caller'), title: 'Planner', directory: { mode: 'adHoc', path: shared } } as never)
    await rig.tick()
    expect(await rig.manager.contextOf('test')!.startNow('now')).toMatchObject({ ok: true })
  })

  it('still refuses a WC item for any other session in the copy', async () => {
    const shared = join(rig.root, 'Shared')
    const item = await rig.item('now', 'wc', 'test', shared)
    item.excludeSession = 'caller'
    for (const [id, title] of [['caller', 'Planner'], ['other', 'Other']])
      rig.snapshot.sessions.push({ ...SnapinTestRig.session(id!), title, directory: { mode: 'adHoc', path: shared } } as never)
    await rig.tick()
    expect(await rig.manager.contextOf('test')!.startNow('now')).toEqual({ ok: false, detail: 'session Other works here' })
  })
})
