import { EventEmitter } from 'node:events'
import { expect, onTestFinished, test, vi, type TestContext } from 'vitest'
import { ProcessCalls } from '../../lib-orchestrator/shared/processCalls'
import type { WindowMessage } from '../../lib-orchestrator/shared/windowWire.types'
import type { RemoteOutboundPort } from '../../lib-orchestrator/remoteControl/remoteOutbound.types'
import type { TerminalAttachOwner, TerminalPort } from '../../lib-orchestrator/sessionManager/terminalPort'
import type { TerminalAttachResult, TerminalAttachSpec, TerminalFrame } from '../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { GatewayWindow } from './gatewayWindow'
import { ViewerBuffer } from './terminals/viewerBuffer'

const turn = async (): Promise<void> => { for (let n = 0; n < 12; n++) await Promise.resolve() }
class Port extends EventEmitter {
  messages: WindowMessage[] = []
  consume: (message: WindowMessage) => void = () => {}
  closed = false
  postMessage(message: WindowMessage): void { this.messages.push(structuredClone(message)); this.consume(message) }
  start(): void {}
  close(): void { if (!this.closed) { this.closed = true; this.emit('close') } }
}

function fixture(_t: TestContext, snapshotStreaming = false) {
  const records: { method: string; args: unknown[] }[] = [], reports: string[] = []
  const owners = new Map<string, TerminalAttachOwner>(), specs = new Map<string, TerminalAttachSpec>()
  const state = { answer: { ok: true } as TerminalAttachResult, wait: null as Promise<void> | null,
    attachError: null as Error | null, detachError: null as Error | null, inputWait: null as Promise<void> | null,
    remoteAttachError: null as Error | null, remoteUnavailable: false, remoteRefusal: false }
  const remoteOwners = new Map<string, (frame: TerminalFrame) => void>()
  const remote = {
    attachTerminal: async (endpoint: string, id: string, spec: TerminalAttachSpec, onFrame: (frame: TerminalFrame) => void) => {
      records.push({ method: 'remote-attach', args: [endpoint, id, spec] }); remoteOwners.set(id, onFrame)
      if (state.remoteAttachError) throw state.remoteAttachError
      if (state.remoteRefusal) return { ok: false, error: { code: 'not-found', detail: 'The remote session disappeared' } }
      return state.remoteUnavailable ? { ok: false, error: { code: 'unavailable', detail: 'offline' } } : { ok: true, value: { attachId: id, sessionId: spec.sessionId } }
    },
    detachTerminal: async (endpoint: string, id: string) => { records.push({ method: 'remote-detach', args: [endpoint, id] }); return { ok: true, value: { attachId: id } } },
    terminalInput: async (endpoint: string, id: string, data: string) => { records.push({ method: 'remote-input', args: [endpoint, id, data] }); return { ok: true, value: {} } },
    terminalActive: async () => ({ ok: true, value: {} }),
  } as unknown as RemoteOutboundPort
  const terminals: Pick<TerminalPort, 'capabilities' | 'attach' | 'input' | 'resize' | 'setGeometryActive' | 'detach' | 'authorize'> = {
    capabilities: { snapshotStreaming },
    attach: async (id, spec, owner) => {
      records.push({ method: 'attach', args: [id, spec, owner] }); owners.set(id, owner); specs.set(id, spec)
      await state.wait
      if (state.attachError) throw state.attachError
      return state.answer
    },
    input: async (id, data) => { records.push({ method: 'input', args: [id, data] }); await state.inputWait; return { kind: 'sent' } },
    resize: async (id, cols, rows) => { records.push({ method: 'resize', args: [id, cols, rows] }); return { kind: 'applied' } },
    setGeometryActive: async (id, active) => { records.push({ method: 'active', args: [id, active] }); return { kind: 'applied' } },
    detach: id => { records.push({ method: 'detach', args: [id] }); specs.delete(id); if (state.detachError) throw state.detachError },
    authorize: async (windowId, id) => {
      const spec = specs.get(id)
      return spec && owners.get(id)?.windowId === windowId ? { sessionId: spec.sessionId } : { refused: true }
    },
  }
  const windows: { server: GatewayWindow; calls: ProcessCalls }[] = []
  onTestFinished(() => { state.detachError = null; for (const window of windows) { window.server.close(); window.calls.close() } })
  const window = (windowId: string) => {
    const port = new Port(), frames: Extract<WindowMessage, { type: 'terminal-frame' }>[] = []
    const remoteFrames: Extract<WindowMessage, { type: 'remote-terminal-frame' }>[] = []
    const nativeCalls: string[] = []
    let acknowledge = true, holdReply = false
    const calls = new ProcessCalls({ send: message => port.emit('message', { data: structuredClone(message) }),
      invoke: async () => { throw new Error('not supported') }, event: () => {}, report: value => reports.push(value) })
    port.consume = message => {
      if (message.type === 'terminal-frame') {
        frames.push(message)
        if (acknowledge) port.emit('message', { data: { type: 'frame-received', generation: message.generation, sequence: message.sequence } })
      } else if (message.type === 'remote-terminal-frame') {
        remoteFrames.push(message)
        if (acknowledge) port.emit('message', { data: { type: 'frame-received', generation: message.generation, sequence: message.sequence } })
      } else if (message.type === 'stream-truncated') return
      else if (message.type === 'power') calls.power(message)
      else if (message.type === 'alive') calls.alive()
      else if (message.type === 'reply' && holdReply) return
      else if (message.type === 'call' || message.type === 'pending' || message.type === 'reply' || message.type === 'cancel'
        || message.type === 'received' || message.type === 'event') calls.receive(message)
      else throw new Error(`Unexpected fixture message: ${message.type}`)
    }
    const server = new GatewayWindow(windowId, true, port, terminals, { outbound: () => remote, snapshot: () => ({ revision: 0, outbound: [], inbound: [] }), clipboard: async () => { nativeCalls.push('clipboard'); return { ok: true, value: { kind: 'empty' } } }, releaseMedia: () => { nativeCalls.push('release-media') } }, { span: (_name, run) => run(), operation: (_name, run) => run() }, value => reports.push(value))
    port.on('close', () => calls.close())
    windows.push({ server, calls })
    return { server, port, calls, frames, remoteFrames, nativeCalls,
      remoteAttach: (id = 'r1') => calls.call('remote', 'remote:terminal-attach', ['endpoint', id, { sessionId: 'remote-session', size: null }]),
      invoke: (method: string, ...args: unknown[]) => calls.call('terminal', method, args),
      attach: (id = 'a1', sessionId = 'session-1') => calls.call('terminal', 'terminal:attach', [id, { sessionId, size: null }]),
      acknowledge: (value: boolean) => { acknowledge = value }, holdReply: (value: boolean) => { holdReply = value },
      frame: (id: string, frame: TerminalFrame) => owners.get(id)!.onFrame(frame),
      received: (generation: number, frameSequence: number) => port.emit('message', { data: { type: 'frame-received', generation, sequence: frameSequence } }),
      reset: (generation: number) => port.emit('message', { data: { type: 'stream-reset', generation } }),
    }
  }
  return { window, state, records, owners, reports, remoteOwners,
    remoteId: () => String(records.filter(record => record.method === 'remote-attach').at(-1)!.args[1]),
    id: () => String(records.filter(record => record.method === 'attach').at(-1)!.args[0]) }
}

test('keeps window claims through a long renderer silence and tells the window it is alive every second', async t => {
  vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  let at = 0
  const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => at)
  onTestFinished(() => nowSpy.mockRestore())
  const h = fixture(t), window = h.window('window')
  await window.attach(); const id = h.id()
  const before = window.port.messages.filter(message => message.type === 'alive').length
  for (let second = 0; second < 90; second++) { at += 1_000; vi.advanceTimersByTime(1_000); await turn() }
  expect(window.port.closed).toBe(false)
  expect(window.port.messages.filter(message => message.type === 'alive').length - before).toBe(90)
  await window.invoke('terminal:input', 'a1', 'after-silence')
  expect(h.records.some(record => record.method === 'input' && record.args[0] === id)).toBeTruthy()
  expect(h.records.some(record => record.method === 'detach')).toBe(false)
})

test('rejects alive sent by a window', async t => {
  const h = fixture(t), window = h.window('window')
  window.port.emit('message', { data: { type: 'alive' } })
  expect(window.port.closed).toBe(true)
  expect(h.reports.some(report => report.includes('Unexpected window message: alive'))).toBeTruthy()
})

test('routes authorized remote input through its window port to the peer without native callbacks', async t => {
  const h = fixture(t), owner = h.window('owner'), other = h.window('other')
  await owner.remoteAttach('external')
  const privateId = h.remoteId(), data = 'echo Příliš 🧪\r'
  expect(privateId).not.toBe('external')
  expect(await owner.calls.call('remote', 'remote:terminal-input', ['endpoint', 'external', data])).toStrictEqual({ ok: true, value: {} })
  await expect(other.calls.call('remote', 'remote:terminal-input', ['endpoint', 'external', 'foreign'])).rejects.toThrow(/not owned by this renderer/)
  expect(h.records.filter(record => record.method === 'remote-input')).toStrictEqual([{ method: 'remote-input', args: ['endpoint', privateId, data] }])
  expect(h.records.filter(record => record.method === 'input')).toStrictEqual([])
  expect(owner.nativeCalls).toStrictEqual([])
  expect(other.nativeCalls).toStrictEqual([])
  expect(owner.port.messages.some(message => message.type === 'call')).toBe(false)
  expect(other.port.messages.some(message => message.type === 'call')).toBe(false)
  expect(h.reports).toStrictEqual([])
})

test('uses one aggregate native output budget for local and remote attachments in each window', async t => {
  const h = fixture(t), slow = h.window('slow'), fast = h.window('fast')
  await slow.attach(); const local = h.id()
  await slow.remoteAttach(); const remote = h.remoteId()
  slow.acknowledge(false)
  const frame: TerminalFrame = { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1, outputSeq: 1, lastOutputAt: 1, delta: 'x'.repeat(1_100_000) }
  slow.frame(local, frame); h.remoteOwners.get(remote)!(frame)
  expect(slow.frames.length).toBe(1)
  expect(slow.remoteFrames.length).toBe(0)
  const truncated = slow.port.messages.find(message => message.type === 'stream-truncated')
  expect(truncated && truncated.type === 'stream-truncated').toBeTruthy()
  if (!truncated || truncated.type !== 'stream-truncated') throw new Error('Expected stream-truncated')
  expect(h.records.some(record => record.method === 'detach' && record.args[0] === local)).toBeTruthy()
  expect(h.records.some(record => record.method === 'remote-detach' && record.args[1] === remote)).toBeTruthy()
  await fast.remoteAttach(); h.remoteOwners.get(h.remoteId())!(frame)
  expect(fast.remoteFrames.length).toBe(1)
  slow.received(slow.frames[0]!.generation, slow.frames[0]!.sequence)
  slow.reset(truncated.generation); await turn()
  expect(slow.port.closed).toBe(false)
  expect(h.records.filter(record => record.method === 'attach').length).toBe(2)
  expect(h.records.filter(record => record.method === 'remote-attach').length).toBe(3)
  expect(h.reports).toStrictEqual([])
})

for (const family of ['local', 'remote'] as const) {
  for (const localCode of family === 'local' ? ['not-live', 'unknown-session', 'host-unreachable'] as const : ['unknown-session'] as const)
    test(`reports a fulfilled ${family} ${family === 'local' ? localCode : 'not-found'} recovery refusal to the owning renderer`, async t => {
      const h = fixture(t), window = h.window('window')
      await window.attach(); const local = h.id()
      await window.remoteAttach()
      window.acknowledge(false)
      const frame: TerminalFrame = { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1, outputSeq: 1, lastOutputAt: 1, delta: 'x'.repeat(1_100_000) }
      window.frame(local, frame); window.frame(local, frame)
      const truncated = window.port.messages.find(message => message.type === 'stream-truncated')
      expect(truncated && truncated.type === 'stream-truncated').toBeTruthy()
      if (!truncated || truncated.type !== 'stream-truncated') throw new Error('Expected stream-truncated')
      if (family === 'local') h.state.answer = { ok: false, code: localCode, detail: 'The local session disappeared' }
      else if (family === 'remote') h.state.remoteRefusal = true
      else throw new Error('Unknown family')
      window.received(window.frames[0]!.generation, window.frames[0]!.sequence)
      window.acknowledge(true)
      window.reset(truncated.generation); await turn()
      const frames = family === 'local' ? window.frames : window.remoteFrames
      expect(frames.at(-1)?.frame).toStrictEqual({ type: 'terminal.status', status: 'lost', detail: `The ${family} session disappeared`,
        ...(family === 'local' && localCode !== 'host-unreachable' ? { code: localCode } : {}) })
      expect(window.port.closed).toBe(false)
      const input = family === 'local' ? window.invoke('terminal:input', 'a1', 'old')
        : window.calls.call('remote', 'remote:terminal-input', ['endpoint', 'r1', 'old'])
      await expect(input).rejects.toThrow(/not owned/)
    })

  test(`closes the whole window on asynchronous ${family} native frame failure`, async t => {
    const h = fixture(t), window = h.window('window')
    await window.attach(); const local = h.id()
    await window.remoteAttach(); const remote = h.remoteId()
    window.port.consume = message => { if (message.type === 'terminal-frame' || message.type === 'remote-terminal-frame') throw new Error('native send failed') }
    const frame: TerminalFrame = { type: 'terminal.status', status: 'connecting', detail: null }
    if (family === 'local') window.frame(local, frame)
    else if (family === 'remote') h.remoteOwners.get(remote)!(frame)
    else throw new Error('Unknown family')
    await turn()
    expect(window.port.closed).toBe(true)
    await expect(window.server.authorize('a1')).rejects.toThrow(/not owned/)
    expect(h.records.some(record => record.method === 'detach' && record.args[0] === local)).toBeTruthy()
    expect(h.records.some(record => record.method === 'remote-detach' && record.args[1] === remote)).toBeTruthy()
    expect(h.reports.some(value => value.includes('native send failed'))).toBeTruthy()
  })

  test(`closes the whole window on asynchronous ${family} recovery failure`, async t => {
    const h = fixture(t), window = h.window('window')
    await window.attach(); const local = h.id()
    await window.remoteAttach()
    window.acknowledge(false)
    const frame: TerminalFrame = { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1, outputSeq: 1, lastOutputAt: 1, delta: 'x'.repeat(1_100_000) }
    window.frame(local, frame); window.frame(local, frame)
    const truncated = window.port.messages.find(message => message.type === 'stream-truncated')
    expect(truncated && truncated.type === 'stream-truncated').toBeTruthy()
    if (!truncated || truncated.type !== 'stream-truncated') throw new Error('Expected stream-truncated')
    if (family === 'local') h.state.attachError = new Error('recovery failed')
    else if (family === 'remote') h.state.remoteAttachError = new Error('recovery failed')
    else throw new Error('Unknown family')
    window.received(window.frames[0]!.generation, window.frames[0]!.sequence)
    window.reset(truncated.generation); await turn()
    expect(window.port.closed).toBe(true)
    await expect(window.server.authorize('a1')).rejects.toThrow(/not owned/)
    expect(h.reports.some(value => value.includes('recovery failed'))).toBeTruthy()
  })
}

for (const family of ['local', 'remote'] as const) {
  test(`holds a ${family} attach made during a truncation until the window resumes`, async t => {
    const h = fixture(t), window = h.window('window')
    await window.attach(); const local = h.id()
    window.acknowledge(false)
    window.frame(local, { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1, outputSeq: 1, lastOutputAt: 1, delta: 'x'.repeat(1_100_000) })
    window.frame(local, { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1, outputSeq: 2, lastOutputAt: 1, delta: 'x'.repeat(1_100_000) })
    const truncated = window.port.messages.find(message => message.type === 'stream-truncated')
    expect(truncated && truncated.type === 'stream-truncated').toBeTruthy()
    if (!truncated || truncated.type !== 'stream-truncated') throw new Error('Expected stream-truncated')
    const method = family === 'local' ? 'attach' : 'remote-attach'
    const before = h.records.filter(record => record.method === method).length
    let settled = false
    const late = (family === 'local' ? window.attach('late', 'session-2') : window.remoteAttach('late')).finally(() => { settled = true })
    await turn()
    expect(settled).toBe(false)
    expect(h.records.filter(record => record.method === method).length).toBe(before)
    window.received(window.frames[0]!.generation, window.frames[0]!.sequence)
    window.acknowledge(true)
    window.reset(truncated.generation)
    expect(await late).toMatchObject({ ok: true })
    expect(h.records.filter(record => record.method === method).length).toBe(before + 1 + (family === 'local' ? 1 : 0))
    expect(h.reports).toStrictEqual([])
  })

  test(`refuses a ${family} attach waiting for a resume when its window closes`, async t => {
    const h = fixture(t), window = h.window('window')
    await window.attach(); const local = h.id()
    window.acknowledge(false)
    window.frame(local, { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1, outputSeq: 1, lastOutputAt: 1, delta: 'x'.repeat(1_100_000) })
    window.frame(local, { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1, outputSeq: 2, lastOutputAt: 1, delta: 'x'.repeat(1_100_000) })
    const late = family === 'local' ? window.attach('late', 'session-2') : window.remoteAttach('late')
    await turn()
    window.server.close()
    await expect(late).rejects.toThrow()
    expect(h.records.filter(record => record.method === (family === 'local' ? 'attach' : 'remote-attach')).length).toBe(family === 'local' ? 1 : 0)
  })
}

test('retains a normal offline remote attachment without failing the window', async t => {
  const h = fixture(t), window = h.window('window')
  h.state.remoteUnavailable = true
  expect(await window.remoteAttach()).toMatchObject({ ok: false, error: { code: 'unavailable' } })
  h.remoteOwners.get(h.remoteId())!({ type: 'terminal.status', status: 'connecting', detail: 'offline' })
  expect(window.remoteFrames.length).toBe(1)
  expect(window.port.closed).toBe(false)
  expect(h.reports).toStrictEqual([])
})

test('shares encoded native snapshot credit across many attaches while another window keeps consuming', async t => {
  const h = fixture(t, true), slow = h.window('slow'), fast = h.window('fast')
  slow.acknowledge(false)
  const tasks: Promise<void>[] = []
  for (let index = 0; index < 64; index++) {
    await slow.attach(`slow-${index}`)
    const owner = h.owners.get(h.id())!
    tasks.push(owner.snapshotFlow!.reserve(65_536, new AbortController().signal).then(slot => slot.send({
      type: 'terminal.snapshot-chunk', streamId: `stream-${index}`, index: 1, data: '\u001b'.repeat(8_192),
    })))
  }
  await turn()
  expect(slow.frames.length < 64).toBeTruthy()
  await fast.attach('fast')
  const fastSlot = await h.owners.get(h.id())!.snapshotFlow!.reserve(65_536, new AbortController().signal)
  await fastSlot.send({ type: 'terminal.snapshot-chunk', streamId: 'independent', index: 1, data: 'fast output' })
  expect(fast.frames.length).toBe(1)
  let maximum = 0
  for (let index = 0; index < 64; index++) {
    const nativeBytes = slow.frames.slice(index).reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)), 0)
    maximum = Math.max(maximum, nativeBytes)
    expect(nativeBytes <= ViewerBuffer.reservedBytesMaxConst).toBeTruthy()
    const frame = slow.frames[index]!
    expect(frame).toBeTruthy()
    slow.received(frame.generation, frame.sequence)
    await turn()
  }
  await Promise.all(tasks)
  expect(maximum > ViewerBuffer.reservedBytesMaxConst / 2).toBeTruthy()
  expect(slow.port.messages.some(message => message.type === 'stream-truncated')).toBe(false)
  expect(h.reports).toStrictEqual([])
})

test('treats bounded legacy snapshot congestion as normal truncation, not an unsupported Host', async t => {
  const h = fixture(t), window = h.window('legacy')
  await window.attach('legacy')
  const id = h.id()
  window.acknowledge(false)
  window.frame(id, { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1,
    outputSeq: 1, lastOutputAt: 1, delta: 'x'.repeat(1_500_000) })
  window.frame(id, { type: 'terminal.snapshot', projection: { runtimeSessionId: 'r', generation: 1,
    outputEpoch: 1, outputSeq: 1, cols: 80, rows: 24, alive: true, lastOutputAt: 1, screen: 'y'.repeat(1_000_000) } })
  expect(window.port.messages.filter(message => message.type === 'stream-truncated').length).toBe(1)
  expect(window.frames.some(message => message.frame.type === 'terminal.status' && message.frame.status === 'lost')).toBe(false)
})

test('cancels an oversized legacy status waiting for credit when its external attach id is reused', async t => {
  const h = fixture(t), window = h.window('legacy')
  await window.attach('fill')
  const fill = h.id()
  await window.attach('reused')
  const old = h.id()
  window.acknowledge(false)
  window.frame(fill, { type: 'terminal.data', runtimeSessionId: 'r', generation: 1, outputEpoch: 1,
    outputSeq: 1, lastOutputAt: 1, delta: 'x'.repeat(2 * 1024 * 1024 - 450) })
  window.frame(old, { type: 'terminal.snapshot', projection: { runtimeSessionId: 'r', generation: 1,
    outputEpoch: 1, outputSeq: 1, cols: 80, rows: 24, alive: true, lastOutputAt: 1, screen: 'y'.repeat(3 * 1024 * 1024) } })
  await window.invoke('terminal:detach', 'reused')
  await window.attach('reused', 'replacement')
  const first = window.frames[0]!
  window.received(first.generation, first.sequence)
  await turn()
  expect(window.frames.some(message => message.attachId === 'reused' && message.frame.type === 'terminal.status')).toBe(false)
  expect(window.port.messages.some(message => message.type === 'stream-truncated')).toBe(false)
  expect(h.reports).toStrictEqual([])
})

for (const outcome of ['success', 'refusal', 'error'] as const)
  test(`isolates a late ${outcome} acknowledgement and old frames after reload and attach id reuse`, async t => {
    const h = fixture(t), first = h.window('window')
    let acknowledge!: () => void
    h.state.wait = new Promise(resolve => { acknowledge = resolve })
    const pending = first.attach('reused', 'old-session'), oldId = h.id()
    const cancelled = expect(pending).rejects.toThrow(/closed/)
    first.port.close()
    await cancelled
    h.state.wait = null
    const second = h.window('window')
    await second.attach('reused', 'new-session')
    const replacement = h.id()
    if (outcome === 'success') h.state.answer = { ok: true }
    else if (outcome === 'refusal') h.state.answer = { ok: false, code: 'not-live', detail: 'old runtime gone' }
    else if (outcome === 'error') h.state.attachError = new Error('old attach failed')
    else throw new Error(`Unknown outcome: ${outcome}`)
    acknowledge(); await turn()
    first.frame(oldId, { type: 'terminal.status', status: 'lost', detail: 'old frame' })
    expect(second.frames).toStrictEqual([])
    expect(await second.server.authorize('reused')).toBe('new-session')
    expect(h.records.some(record => record.method === 'detach' && record.args[0] === replacement)).toBe(false)
  })

test('detaches an accepted attach whose acknowledgement rejects before releasing its claim', async t => {
  const h = fixture(t), window = h.window('window')
  let reject!: (error: Error) => void
  h.state.wait = new Promise((_resolve, fail) => { reject = fail })
  const pending = window.attach('accepted'), id = h.id()
  reject(new Error('acknowledgement lost'))
  await expect(pending).rejects.toThrow(/acknowledgement lost/)
  expect(h.records.some(record => record.method === 'detach' && record.args[0] === id)).toBeTruthy()
  await expect(window.server.authorize('accepted')).rejects.toThrow(/not owned/)
  h.records.length = 0; window.port.close(); expect(h.records).toStrictEqual([])
})

test('detaches a destroyed sender before the pending attach acknowledgement returns', async t => {
  const h = fixture(t), window = h.window('window')
  let acknowledge!: () => void
  h.state.wait = new Promise(resolve => { acknowledge = resolve })
  const pending = window.attach('pending'), id = h.id(), rejected = expect(pending).rejects.toThrow(/closed/)
  window.port.close(); await rejected
  expect(h.records.some(record => record.method === 'detach' && record.args[0] === id)).toBeTruthy()
  acknowledge(); await turn()
  await expect(window.server.authorize('pending')).rejects.toThrow(/not owned/)
})

test('forwards each channel to the manager with the arguments it was given', async t => {
  const h = fixture(t), window = h.window('window'), spec = { sessionId: 'session-1', size: { cols: 100, rows: 30 } }
  await window.invoke('terminal:attach', 'a1', spec)
  const id = h.id()
  await window.invoke('terminal:input', 'a1', 'ls\r')
  await window.invoke('terminal:resize', 'a1', 120, 40)
  await window.invoke('terminal:detach', 'a1')
  expect(h.records[0]!.method).toBe('attach')
  expect(h.records[0]!.args.slice(0, 2)).toStrictEqual([id, spec])
  expect((h.records[0]!.args[2] as TerminalAttachOwner).source).toBe('local')
  expect((h.records[0]!.args[2] as TerminalAttachOwner).windowId).toBe('window')
  expect(h.records.slice(1)).toStrictEqual([{ method: 'input', args: [id, 'ls\r'] },
    { method: 'resize', args: [id, 120, 40] }, { method: 'detach', args: [id] }])
})

test('carries a refusal through as data rather than as a failed channel', async t => {
  const h = fixture(t), window = h.window('window')
  h.state.answer = { ok: false, code: 'not-live', detail: 'session session-1 has no live runtime' }
  expect(await window.attach()).toStrictEqual(h.state.answer)
})

test('routes a frame only to the renderer that owns the attach', async t => {
  const h = fixture(t), owner = h.window('owner'), other = h.window('other')
  await owner.attach(); const id = h.id(); await other.attach('b1', 'session-2')
  const frame = { type: 'terminal.status', status: 'connecting', detail: null } as const
  owner.frame(id, frame)
  expect(owner.frames.map(value => [value.attachId, value.frame])).toStrictEqual([['a1', frame]])
  expect(other.frames).toStrictEqual([])
  await owner.invoke('terminal:detach', 'a1'); owner.frame(id, frame)
  expect(owner.frames.length).toBe(1)
})

test('rejects input, resize and detach from a renderer that does not own the attach', async t => {
  const h = fixture(t), owner = h.window('owner'), other = h.window('other')
  await owner.attach(); h.records.length = 0
  await expect(other.invoke('terminal:input', 'a1', 'whoami\r')).rejects.toThrow(/not owned/)
  await expect(other.invoke('terminal:resize', 'a1', 120, 40)).rejects.toThrow(/not owned/)
  await expect(other.invoke('terminal:detach', 'a1')).rejects.toThrow(/not owned/)
  await expect(other.server.authorize('a1')).rejects.toThrow(/not owned/)
  expect(h.records).toStrictEqual([])
})

test('refuses the geometry hand-over to a renderer that does not own the attach', async t => {
  const h = fixture(t), owner = h.window('owner'), other = h.window('other')
  await owner.attach(); const id = h.id()
  await expect(other.invoke('terminal:active', 'a1', false)).rejects.toThrow(/not owned/)
  expect(h.records.filter(record => record.method === 'active')).toStrictEqual([])
  expect(await owner.invoke('terminal:active', 'a1', false)).toBe(undefined)
  expect(h.records.filter(record => record.method === 'active')).toStrictEqual([{ method: 'active', args: [id, false] }])
})

test('refuses a second owner for the same attach id in one window and scopes other windows independently', async t => {
  const h = fixture(t), owner = h.window('owner'), other = h.window('other')
  await owner.attach(); const first = h.id()
  await expect(owner.attach('a1', 'session-2')).rejects.toThrow(/already claimed/)
  expect(h.records.filter(record => record.method === 'attach').length).toBe(1)
  await other.attach('a1', 'session-2')
  expect(h.id()).not.toBe(first)
  expect(await owner.server.authorize('a1')).toBe('session-1')
  expect(await other.server.authorize('a1')).toBe('session-2')
})

test('refuses a new attach from a closing renderer', async t => {
  const h = fixture(t), window = h.window('window')
  window.port.close()
  await expect(window.attach()).rejects.toThrow(/closed/)
  expect(h.records).toStrictEqual([])
})

test('a reversible close rejects new attaches, preserves existing traffic and accepts attaches after cancellation', async t => {
  const h = fixture(t), window = h.window('window')
  await window.attach(); const id = h.id()
  window.server.setAccepting(false)
  await expect(window.attach('a2')).rejects.toThrow(/workspace window is closing/)
  await window.invoke('terminal:input', 'a1', 'still live')
  window.frame(id, { type: 'terminal.status', status: 'connecting', detail: null })
  expect(window.frames.length).toBe(1)
  expect(h.records.some(record => record.method === 'input' && record.args[1] === 'still live')).toBeTruthy()
  window.server.setAccepting(true)
  expect(await window.attach('a2')).toStrictEqual({ ok: true })
})

test('releases a reservation after the manager refuses an attach', async t => {
  const h = fixture(t), window = h.window('window')
  h.state.answer = { ok: false, code: 'host-unreachable', detail: 'no Host descriptor is published' }
  await window.attach()
  h.state.answer = { ok: true }
  expect(await window.attach('a1', 'session-2')).toStrictEqual({ ok: true })
})

test('releases a reservation after the manager throws during attach', async t => {
  const h = fixture(t), window = h.window('window')
  h.state.attachError = new Error('attach failed')
  await expect(window.attach()).rejects.toThrow(/attach failed/)
  h.state.attachError = null
  expect(await window.attach('a1', 'session-2')).toStrictEqual({ ok: true })
})

test('releases ownership even when the manager throws during detach', async t => {
  const h = fixture(t), window = h.window('window')
  await window.attach(); h.state.detachError = new Error('detach failed')
  await expect(window.invoke('terminal:detach', 'a1')).rejects.toThrow(/detach failed/)
  h.state.detachError = null
  expect(await window.attach('a1', 'session-2')).toStrictEqual({ ok: true })
})

test('detaches everything a window held when its renderer goes, and nobody else\'s', async t => {
  const h = fixture(t), window = h.window('window'), other = h.window('other')
  await window.attach(); const a1 = h.id(); await window.attach('a2', 'session-2'); const a2 = h.id()
  await other.attach('b1', 'session-3'); const b1 = h.id(); h.records.length = 0
  window.port.close()
  expect(h.records).toStrictEqual([{ method: 'detach', args: [a1] }, { method: 'detach', args: [a2] }])
  other.port.close(); expect(h.records.at(-1)).toStrictEqual({ method: 'detach', args: [b1] })
})

test('drops frames after navigation and lets a later renderer reuse every released id', async t => {
  const h = fixture(t), first = h.window('window')
  await first.attach(); const id = h.id(); first.port.close()
  first.frame(id, { type: 'terminal.status', status: 'lost', detail: 'gone' })
  expect(first.frames).toStrictEqual([])
  expect(await h.window('window').attach('a1', 'session-2')).toStrictEqual({ ok: true })
})

test('answers who owns an attach and which session it is showing', async t => {
  const h = fixture(t), owner = h.window('owner'), other = h.window('other')
  await owner.attach()
  expect(await owner.server.authorize('a1')).toBe('session-1')
  await expect(other.server.authorize('a1')).rejects.toThrow(/not owned/)
  await expect(owner.server.authorize('unknown')).rejects.toThrow(/not owned/)
})

test('forgets which session an attach was showing once it is released', async t => {
  const h = fixture(t), window = h.window('window')
  await window.attach(); await window.attach('a2', 'session-2')
  await window.invoke('terminal:detach', 'a1')
  await expect(window.server.authorize('a1')).rejects.toThrow(/not owned/)
  expect(await window.server.authorize('a2')).toBe('session-2')
  window.port.close(); await expect(window.server.authorize('a2')).rejects.toThrow(/not owned/)
})

test('forgets an attach that was detached, so a later teardown asks for nothing', async t => {
  const h = fixture(t), window = h.window('window')
  await window.attach(); await window.invoke('terminal:detach', 'a1'); h.records.length = 0
  window.port.close(); expect(h.records).toStrictEqual([])
})

test('remembers only an attach that was accepted', async t => {
  const h = fixture(t), window = h.window('window')
  h.state.answer = { ok: false, code: 'host-unreachable', detail: 'no Host descriptor is published' }
  await window.attach(); h.records.length = 0
  window.port.close(); expect(h.records).toStrictEqual([])
})

test('refuses private operations and targets on the renderer endpoint', async t => {
  const h = fixture(t), window = h.window('window')
  for (const method of ['inhibit', 'transaction', 'write', 'publishRefs', 'close', 'authorize', 'pendingInput'])
    await expect(window.invoke(method, 'a1')).rejects.toThrow(/Unknown window terminal method/)
  await expect(window.calls.call('diagnostics', 'host-error', ['secret'])).rejects.toThrow(/Unknown window call target/)
  expect(h.records).toStrictEqual([])
})

test('a stopped reader truncates once, reattaches after consumption, and an old cancel cannot detach the replacement', async t => {
  const h = fixture(t), slow = h.window('slow'), fast = h.window('fast')
  slow.holdReply(true)
  const pending = slow.attach(), old = h.id()
  void pending.catch(() => {})
  await turn()
  const reply = slow.port.messages.find(message => message.type === 'reply')!
  expect(reply.type).toBe('reply')
  slow.holdReply(false)
  await fast.attach(); const flowing = h.id()
  slow.acknowledge(false)
  const frame = { type: 'terminal.data', delta: 'x'.repeat(512 * 1024) } as TerminalFrame
  for (let n = 0; n < 40; n++) { slow.frame(old, frame); fast.frame(flowing, frame) }
  expect(slow.frames.length).toBe(3)
  expect(fast.frames.length).toBe(40)
  expect(slow.port.messages.filter(message => message.type === 'stream-truncated').length).toBe(1)
  expect(slow.frames.reduce((bytes, message) => bytes + Buffer.byteLength(JSON.stringify(message)), 0) <= 2 * 1024 * 1024).toBeTruthy()
  await slow.invoke('terminal:active', 'a1', false)
  await slow.invoke('terminal:resize', 'a1', 99, 33)
  slow.reset(2); expect(h.records.filter(record => record.method === 'attach').length).toBe(2)
  for (const message of slow.frames) slow.received(message.generation, message.sequence)
  slow.reset(2); await turn(); const replacement = h.id()
  expect(old).not.toBe(replacement)
  expect(h.records.filter(record => record.method === 'attach').at(-1)!.args[1]).toStrictEqual({ sessionId: 'session-1', size: { cols: 99, rows: 33 } })
  expect(h.records.some(record => record.method === 'active' && record.args[0] === replacement && record.args[1] === false)).toBeTruthy()
  slow.port.emit('message', { data: { type: 'cancel', id: reply.id } })
  expect(await slow.server.authorize('a1')).toBe('session-1')
  expect(h.records.some(record => record.method === 'detach' && record.args[0] === replacement)).toBe(false)
  slow.frame(replacement, { type: 'terminal.status', status: 'connecting', detail: null })
  expect(slow.frames.at(-1)!.generation).toBe(2)
})

test('healthy pending input survives 90 seconds while detach and ordinary deadlines remain independent', async t => {
  vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  let now = 0
  const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now)
  onTestFinished(() => nowSpy.mockRestore())
  const h = fixture(t), window = h.window('window')
  await window.attach()
  let release!: () => void
  h.state.inputWait = new Promise(resolve => { release = resolve })
  let settled = false
  const input = window.invoke('terminal:input', 'a1', 'retained').then(() => { settled = true })
  for (let seconds = 0; seconds < 90; seconds++) { now += 1_000; vi.advanceTimersByTime(1_000); await turn() }
  expect(settled).toBe(false)
  release(); await input; expect(settled).toBe(true)
  window.holdReply(true)
  const ordinary = expect(window.invoke('terminal:resize', 'a1', 120, 40)).rejects.toThrow(/30 seconds/)
  for (let seconds = 0; seconds < 30; seconds++) { now += 1_000; vi.advanceTimersByTime(1_000); await turn() }
  await ordinary
  window.holdReply(false)
  await window.invoke('terminal:detach', 'a1')
  await expect(window.server.authorize('a1')).rejects.toThrow(/not owned/)
})
