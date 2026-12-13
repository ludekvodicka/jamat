import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentSettings } from '../../clientApi/agentSettings'
import { LaunchPlanner } from '../../sessionManager/launch/launchPlanner'
import { PassLauncher } from './passLauncher'
import { SnapinGate, SnapinTestRig } from './snapinTestFixtures'
import { TickGuard } from './tickGuard'

describe('pass launch', () => {
  let rig: SnapinTestRig
  beforeEach(async () => { rig = await SnapinTestRig.create(['test', 'other']) })
  afterEach(async () => { await rig.close(); vi.restoreAllMocks() })

  it.each([undefined, 'Direct task {pass}'])('uses source prompt %s or the configured default without changing the selected agent', async promptTemplate => {
    await rig.item('one', 'wt')
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementationOnce(async (_ctx, _values, item, id) => ({
      directory: { mode: 'adHoc', path: item.projectDirectory }, title: item.title, number: 'p1',
      worktreeSlug: id.slice(0, 8), promptTemplate, work: { kind: 'opaque-task', instruction: 'Implement and report ready' },
    }))
    await rig.list(); await rig.press('solveSelected', ['one'])
    const attempt = rig.store().current.attempts[0]!
    const spec = vi.mocked(rig.sessions.createSession).mock.calls[0]![0]
    expect(spec.agent?.agentId).toBe('claude')
    expect(spec.agent?.initialPrompt).toBe(`${promptTemplate === undefined ? 'Work' : 'Direct task'} "${rig.pass(attempt)}"`)
    expect(JSON.parse(await readFile(`${rig.pass(attempt)}/brief.json`, 'utf8')).work)
      .toEqual({ kind: 'opaque-task', instruction: 'Implement and report ready' })
  })

  it('starts the agent, model and effort the source names and gives the session the source facts', async () => {
    await rig.item('one', 'wt')
    const ticket = { tickets: [{ tracker: 'svntea-1', project: 'o/r', ticket: '7' }], stage: 'implement' as const, group: 'tickets:0123456789abcdef', plan: null }
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementationOnce(async (_ctx, _values, item, id) => ({
      directory: { mode: 'adHoc', path: item.projectDirectory }, title: item.title, number: 'i7', worktreeSlug: id.slice(0, 8),
      promptTemplate: 'Stage {pass}', task: { agent: { agentId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high' } },
      session: { ticket }, work: { kind: 'opaque-task' },
    }))
    await rig.list(); await rig.press('solveSelected', ['one'])
    const spec = vi.mocked(rig.sessions.createSession).mock.calls[0]![0]
    expect(spec.agent).toMatchObject({ agentId: 'antigravity', model: 'gemini-4-neon-high', effort: 'high' })
    expect(spec.agent?.initialPrompt).toMatch(/^Stage "/)
    expect(spec.ticket).toEqual(ticket)
    expect(rig.store().current.attempts[0]?.agentId).toBe('antigravity')
  })

  it('seeds the Finish actions the source names once the session exists, and logs a refused seed without failing the start', async () => {
    await rig.item('one', 'wt')
    await rig.item('two', 'wt')
    const finishActions = [{ id: 'ticket-close', kind: 'ticket.close', title: 'Close #7', payload: { comment: 'Done.' } }]
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementation(async (_ctx, _values, item, id) => ({
      directory: { mode: 'adHoc', path: item.projectDirectory }, title: item.title, number: 'i7', worktreeSlug: id.slice(0, 8),
      finishActions, work: { kind: 'opaque-task' } }))
    await rig.list(); await rig.press('solveSelected', ['one'])
    const sessionId = rig.store().current.attempts[0]!.sessionId
    expect(sessionId).toBeTruthy()
    expect(rig.sessions.seedCommitActions).toHaveBeenCalledExactlyOnceWith(sessionId, finishActions)
    vi.mocked(rig.sessions.seedCommitActions).mockResolvedValueOnce({ ok: false, code: 'not-found', detail: 'no review dialog' })
    await rig.press('solveSelected', ['two'])
    expect(rig.store().current.attempts.filter((attempt) => attempt.sessionId !== undefined)).toHaveLength(2)
    const view = await rig.manager.view('test')
    if (!view.ok) throw new Error(view.detail)
    expect(view.value.sections.find((section) => section.kind === 'log')).toMatchObject({
      lines: expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('the Finish actions were not seeded: no review dialog') })]) })
  })

  it('seeds nothing for a source without Finish actions', async () => {
    await rig.item('one', 'wt')
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(rig.store().current.attempts[0]!.sessionId).toBeTruthy()
    expect(rig.sessions.seedCommitActions).not.toHaveBeenCalled()
  })

  it('refuses a source agent without a prompt of its own and without a worker template', async () => {
    await rig.item('one', 'wt')
    vi.mocked(rig.definitions[0]!.launchSpec).mockResolvedValueOnce({ directory: { mode: 'adHoc', path: rig.root }, title: 'One', number: 'p1',
      task: { agent: { agentId: 'codex' } }, work: { kind: 'opaque-task' } })
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    expect(rig.store().current.attempts).toEqual([])
  })

  it('does not let a source prompt bypass configured-worker admission', async () => {
    await rig.item('one', 'wt')
    rig.settings.workerPrompts = {}
    vi.mocked(rig.definitions[0]!.launchSpec).mockResolvedValue({ directory: { mode: 'adHoc', path: rig.root },
      title: 'One', number: 'p1', promptTemplate: 'Direct task {pass}', work: { kind: 'opaque-task' } })
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    expect(rig.definitions[0]!.launchSpec).not.toHaveBeenCalled()
  })

  it('writes identity, brief and pending attempt before the single create and replaces every placeholder', async () => {
    await rig.item('r900', 'wt')
    const order: string[] = []
    const update = rig.store().update.bind(rig.store())
    vi.spyOn(rig.store(), 'update').mockImplementation(async (change) => {
      const current = rig.store().current
      const next = change(current)
      if (next.attempts.length > rig.store().current.attempts.length) {
        const attempt = next.attempts.at(-1)!
        expect(JSON.parse(await readFile(`${rig.pass(attempt)}/brief.json`, 'utf8')).attemptId).toBe(attempt.attemptId)
        order.push('brief-before-pending')
      }
      return update(() => next)
    })
    const launch = rig.definitions[0]!.launchSpec
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementation(async (...args) => {
      expect(args[3]).toMatch(/^[a-f\d-]{36}$/)
      order.push('spec')
      return { directory: { mode: 'adHoc', path: rig.root }, title: 'Todo', number: 'r900',
        worktreeSlug: args[3].slice(0, 8), work: { kind: 'fixture' } }
    })
    vi.mocked(rig.sessions.createSession).mockImplementation(async (spec, origin) => {
      const attempt = rig.store().current.attempts[0]!
      const brief = JSON.parse(await readFile(`${rig.pass(attempt)}/brief.json`, 'utf8'))
      expect(brief.attemptId).toBe(origin.callerOperationId)
      expect(spec.worktree).toMatchObject({ tag: attempt.attemptId, slug: attempt.attemptId.slice(0, 8) })
      expect(attempt.phase).toBe('pending')
      order.push('create')
      return { ok: true, value: { sessionId: 'worker', tabTitle: 'Todo' } }
    })
    await rig.list(); await rig.press('solveSelected', ['r900'])
    expect(order).toEqual(['spec', 'brief-before-pending', 'create'])
    expect(launch).toHaveBeenCalledOnce()
    expect(rig.presentation.setState).toHaveBeenCalledWith('worker', 'working')
    expect(PassLauncher.prompt('a {pass} b {pass}', 'C:\\a b')).toBe('a "C:\\a b" b "C:\\a b"')
  })

  it('never creates again after rejection and adopts by callerOperationId on the next tick', async () => {
    await rig.item('one')
    vi.mocked(rig.sessions.createSession).mockRejectedValueOnce(new Error('transport gone'))
    await rig.list(); await rig.press('solveSelected', ['one'])
    const attempt = rig.store().current.attempts[0]!
    expect(attempt.createUndecided).toBe(true)
    rig.snapshot.sessions.push(SnapinTestRig.session('found', attempt.attemptId))
    await rig.tick()
    expect(rig.store().current.attempts[0]).toMatchObject({ sessionId: 'found' })
    expect(rig.presentation.setState).toHaveBeenCalledWith('found', 'working')
    expect(rig.presentation.setNote).toHaveBeenCalledWith('found', 'Starting')
    expect(rig.store().current.attempts[0]?.createUndecided).toBeUndefined()
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
  })

  it('seeds the Finish actions once a session whose create answer was lost is adopted on a later tick', async () => {
    await rig.item('one')
    const finishActions = [{ id: 'ticket-close', kind: 'ticket.close', title: 'Close #7', payload: {} }]
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementationOnce(async (_ctx, _values, item, id) => ({
      directory: { mode: 'adHoc', path: item.projectDirectory }, title: item.title, number: 'i7', worktreeSlug: id.slice(0, 8),
      finishActions, work: { kind: 'opaque-task' } }))
    vi.mocked(rig.sessions.createSession).mockRejectedValueOnce(new Error('transport gone'))
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(rig.sessions.seedCommitActions).not.toHaveBeenCalled()
    rig.snapshot.sessions.push(SnapinTestRig.session('found', rig.store().current.attempts[0]!.attemptId))
    await rig.tick()
    expect(rig.sessions.seedCommitActions).toHaveBeenCalledExactlyOnceWith('found', finishActions)
    await rig.tick()
    expect(rig.sessions.seedCommitActions).toHaveBeenCalledOnce()
  })

  it('captures the granted prompt before a concurrent settings save removes it', async () => {
    await rig.item('one')
    const original = rig.definitions[0]!.launchSpec
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementationOnce(async (_ctx, _values, item, id) => {
      delete rig.settings.workerPrompts.claude
      return { directory: { mode: 'adHoc', path: item.projectDirectory }, title: item.title, number: item.key,
        worktreeSlug: id.slice(0, 8), work: { kind: 'fixture' } }
    })
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(original).toHaveBeenCalledOnce()
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
    expect(vi.mocked(rig.sessions.createSession).mock.calls[0]?.[0].agent?.initialPrompt).toContain('Work "')
    expect(rig.store().current.attempts[0]?.createUndecided).toBeUndefined()
  })

  it('does not create after stop during an awaited launch specification', async () => {
    await rig.item('one')
    const gate = new SnapinGate()
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementationOnce(async (_ctx, _values, item) => {
      await gate.hold()
      return { directory: { mode: 'adHoc', path: item.projectDirectory }, title: item.title, number: item.key, work: { kind: 'fixture' } }
    })
    await rig.list()
    const pressing = rig.press('solveSelected', ['one'])
    await gate.reached
    const stopping = rig.manager.stop()
    gate.release(); await pressing; await stopping
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    expect(rig.store().current.attempts).toEqual([])
  })

  it('binds a recorded refusal and releases an ordinary refusal lease', async () => {
    await rig.item('one'); await rig.item('two')
    vi.mocked(rig.sessions.createSession).mockResolvedValueOnce({ ok: false, code: 'host-unreachable', detail: 'replay', recordedSessionId: 'recorded' })
      .mockResolvedValueOnce({ ok: false, code: 'invalid-spec', detail: 'bad' })
    await rig.list(); await rig.press('solveAll')
    expect(rig.store().current.attempts[0]).toMatchObject({ sessionId: 'recorded', phase: 'pending' })
    expect(rig.store().current.attempts[1]).toMatchObject({ phase: 'ended', endedReason: 'create-refused:invalid-spec', leaseHeld: false })
  })

  it('requeues a setup agreement at the head and approves the exact hash', async () => {
    await rig.item('one', 'wt')
    vi.mocked(rig.sessions.createSession).mockResolvedValueOnce({ ok: false, code: 'setup-not-acknowledged', detail: 'approval', setup: { hash: 'hash', commands: ['setup'] } })
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(rig.store().current.queue[0]?.setupAgreement).toEqual({ hash: 'hash', commands: ['setup'] })
    const view = await rig.manager.view('test')
    expect(JSON.stringify(view)).toContain('Worktree commands need approval')
    await rig.press('approveSetup', ['one'])
    expect(vi.mocked(rig.sessions.createSession).mock.calls[1]?.[0].acknowledgeSetup).toBe('hash')
  })

  it('dequeues an item its source refuses at launch and keeps it held until the next listing', async () => {
    await rig.item('one')
    vi.mocked(rig.definitions[0]!.launchSpec).mockResolvedValueOnce({ hold: 'not committed' })
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(rig.store().current.queue).toEqual([])
    expect(JSON.stringify(await rig.manager.view('test'))).toContain('not committed')
    rig.now += 60_000; await rig.tick(); await rig.press('solveSelected', ['one'])
    expect(rig.definitions[0]!.launchSpec).toHaveBeenCalledOnce()
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    await rig.list(); await rig.press('solveSelected', ['one'])
    expect(rig.definitions[0]!.launchSpec).toHaveBeenCalledTimes(2)
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
  })

  /** U22 (D19): the worker is built from an agent task spec, and its create stays the one a plain worker always had. */
  it.each(['wc', 'wt'] as const)('creates a plain %s worker exactly as before it was built from a spec', async (mode) => {
    await rig.item('one', mode)
    await rig.list(); await rig.press('solveSelected', ['one'])
    const attempt = rig.store().current.attempts[0]!
    expect(vi.mocked(rig.sessions.createSession).mock.calls[0]).toEqual([{
      kind: 'agent', directory: { mode: 'adHoc', path: attempt.projectDirectory }, title: 'one', number: 'one', color: 'cyan',
      agent: { agentId: 'claude', mode: 'new', initialPrompt: `Work "${rig.pass(attempt)}"` },
      ...mode === 'wt' ? { worktree: { slug: attempt.attemptId.slice(0, 8), tag: attempt.attemptId } } : {},
    }, { callerOperationId: attempt.attemptId }])
  })

  it.each([
    [{ result: { kind: 'tickets-triage' } }, 'result'],
    [{ input: 'untrusted' as const }, 'input'],
  ])('refuses a source that asks %j of its worker before any inbox, attempt or lease, logging the field', async (task, field) => {
    await rig.item('one')
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementationOnce(async (_ctx, _values, item) => ({
      directory: { mode: 'adHoc', path: item.projectDirectory }, title: item.title, number: item.key, work: { kind: 'fixture' }, task }))
    await rig.list(); await rig.press('solveSelected', ['one'])
    const detail = `A terminal session cannot honor ${field} of the spec`
    expect(rig.sessions.createSession).not.toHaveBeenCalled()
    expect(rig.store().current).toMatchObject({ queue: [], attempts: [] })
    expect(existsSync(join(rig.directory, 'test', 'passes'))).toBe(false)
    await rig.manager['kinds'].get('test')!.pendingLogs
    const view = JSON.stringify(await rig.manager.view('test'))
    expect(view).toContain(`Skipped one: ${detail}`)
    rig.now += 60_000; await rig.tick(); await rig.press('solveSelected', ['one'])
    expect(rig.definitions[0]!.launchSpec).toHaveBeenCalledOnce()
  })

  it('coalesces simultaneous triggers with one slot', async () => {
    rig.settings.limit = 1; await rig.item('one'); await rig.item('two')
    await rig.list()
    await Promise.all([rig.manager.press('test', 'shared.solveSelected', ['one']), rig.manager.press('test', 'shared.solveSelected', ['two'])])
    await rig.tick()
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
    expect(rig.store().current.queue).toHaveLength(1)
  })

  it('aborts later grants only for the kind whose pending write failed', async () => {
    await rig.item('one'); await rig.item('two'); await rig.item('three', 'wc', 'other')
    await rig.tick()
    await rig.store().update((doc) => ({ ...doc, queue: ['one', 'two'].map((itemKey) => ({ itemKey, addedAt: rig.now })) }))
    await rig.store('other').update((doc) => ({ ...doc, queue: [{ itemKey: 'three', addedAt: rig.now }] }))
    vi.spyOn(rig.store(), 'update').mockResolvedValueOnce(false)
    await rig.tick()
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
    expect(rig.store('other').current.attempts).toHaveLength(1)
    expect(rig.store().current.attempts).toHaveLength(0)
  })

  it('keeps an answer after a binding write refusal and binds it before the next command', async () => {
    const item = await rig.item('one')
    await rig.tick()
    const store = rig.store()
    const update = store.update.bind(store)
    const writes = vi.spyOn(store, 'update').mockImplementationOnce(update).mockResolvedValueOnce(false)
    const launcher = rig.manager['kinds'].get('test')!.launcher!
    await launcher.launch({ kind: 'test', item, entry: { itemKey: item.key, addedAt: rig.now }, agentId: 'claude' }, new TickGuard(new Map([['test', store]])))
    expect(launcher.hasUnbound).toBe(true)
    expect(store.current.attempts[0]?.sessionId).toBeUndefined()
    writes.mockImplementation(update)
    await rig.press('pause')
    expect(store.current.attempts[0]?.sessionId).toBeDefined()
    expect(launcher.hasUnbound).toBe(false)
    expect(rig.sessions.createSession).toHaveBeenCalledOnce()
  })

  it('appends the agent language sentence once on PassLauncher.prompt and leaves unset prompts unchanged', () => {
    const sentence = AgentSettings.languageSentenceOf('Czech')!
    expect(PassLauncher.prompt('Work {pass}', 'C:\\p')).toBe('Work "C:\\p"')
    expect(PassLauncher.prompt('Work {pass}', 'C:\\p', '')).toBe('Work "C:\\p"')
    expect(PassLauncher.prompt('Work {pass}', 'C:\\p', 'Czech')).toBe(`Work "C:\\p" ${sentence}`)
    expect(PassLauncher.prompt(`Work {pass} ${sentence}`, 'C:\\p', 'Czech')).toBe(`Work "C:\\p" ${sentence}`)
  })

  it.each([undefined, 'Stage {pass}'])('delivers the language sentence once for %s launches when set and stays win32 cmd-safe', async (promptTemplate) => {
    const sentence = AgentSettings.languageSentenceOf('Czech')!
    rig.agentLanguage = 'Czech'
    await rig.item('one', 'wt')
    vi.mocked(rig.definitions[0]!.launchSpec).mockImplementationOnce(async (_ctx, _values, item, id) => ({
      directory: { mode: 'adHoc', path: item.projectDirectory }, title: item.title, number: 'p1',
      worktreeSlug: id.slice(0, 8), promptTemplate, work: { kind: 'opaque-task' },
    }))
    await rig.list(); await rig.press('solveSelected', ['one'])
    const attempt = rig.store().current.attempts[0]!
    const prompt = vi.mocked(rig.sessions.createSession).mock.calls[0]![0].agent?.initialPrompt
    expect(prompt).toBe(`${promptTemplate === undefined ? 'Work' : 'Stage'} "${rig.pass(attempt)}" ${sentence}`)
    expect(prompt!.split(sentence)).toHaveLength(2)
    expect(LaunchPlanner.argumentProblem('claude', prompt!, { platform: 'win32', spanningLaunch: () => null })).toBeNull()
  })
})
