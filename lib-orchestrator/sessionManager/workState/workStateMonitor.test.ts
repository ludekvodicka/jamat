import { WorkerIdle } from '../../worktrees/worktreeFinish'
import { SessionNotifier } from '../notifies/sessionNotifier'
import { AgentComposerReader } from './agentComposerReader'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  RuntimeInspectResult,
  RuntimeListResult,
  RuntimeRef,
  RuntimeSessionInfo,
  TerminalProjectionSnapshot,
  TerminalProjectionView,
} from '../../../app-host/app/wire/hostWire.js'
import type { HostCallResult } from '../../hostClient/hostClient.types'
import type { SessionRecordAgent } from '../records/sessionRecord.types'
import type { AgentWorkFrame } from './agentWorkInspector.types'
import { WorkFixtures } from './fixtures/workFixtures'
import { ScreenTail } from './screenTail'
import type { HostRuntimeReader, WorkStateChildren } from './workStateMonitor'
import { WorkStateMonitor } from './workStateMonitor'

describe('lib-orchestrator/sessionManager/workState/workStateMonitor', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function frameOf(file: string): AgentWorkFrame {
    const fixture = WorkFixtures.all().find((candidate) => candidate.file === file)
    if (fixture === undefined) throw new Error(`missing work fixture ${file}`)
    return fixture.frame
  }

  const claudeWorkingScreenConst = frameOf('claude-working-spinner.json').screenTail
  const claudeIdleScreenConst = frameOf('claude-idle-prompt.json').screenTail
  const claudeBlockedRawConst = frameOf('claude-blocked-prompt.json').rawTail
  const planApprovalScreenConst = frameOf('claude-live-plan-approval.json').screenTail
  const planApprovalRawConst = frameOf('claude-live-plan-approval.json').rawTail
  const backgroundScreenConst = frameOf('claude-live-background-agent.json').screenTail
  const backgroundRawConst = frameOf('claude-live-background-agent.json').rawTail
  const shellsScreenConst = frameOf('claude-live-background-tasks.json').screenTail
  const shellsRawConst = frameOf('claude-live-background-tasks.json').rawTail
  const workingShellsScreenConst = frameOf('claude-live-working-background-shell.json').screenTail
  const codexWorkingScreenConst = frameOf('codex-working-seconds.json').screenTail
  const codexLiveWideWorkingScreenConst = frameOf('codex-live-working-wide-screen.json').wideScreenTail
  const codexQuietScreenConst = frameOf('codex-unknown-prompt.json').screenTail
  const codexIdleScreenConst = frameOf('codex-live-idle.json').screenTail

  interface FakeRuntime {
    runtimeSessionId: string
    agent: SessionRecordAgent['agentId'] | null
    alive: boolean
    outputSeq: number
    lastOutputAt: number | null
    raw: string
    screen: string
  }

  interface Harness {
    monitor: WorkStateMonitor
    calls: { inspect: string[]; views: (TerminalProjectionView | undefined)[] }
    changes: () => number
    add: (runtime: Partial<FakeRuntime> & Pick<FakeRuntime, 'runtimeSessionId' | 'agent'>) => void
    /** New output arrived: the sequence moves and the Host stamps the moment. */
    emit: (runtimeSessionId: string, screen?: string, raw?: string) => void
    remove: (runtimeSessionId: string) => void
    /** The Host still LISTS it, and reports it dead: what an exit looks like before the sweep. */
    kill: (runtimeSessionId: string) => void
    /** What the session manager's own poll would hand over. */
    listing: () => RuntimeListResult
    observe: () => Promise<void>
    answerInspect: (ok: boolean) => void
    /** Holds every inspect open until it is called, so a second listing meets a pass in flight. */
    blockInspect: () => () => void
    /** What the children port answers for a session; only a harness made with `children` has the port. */
    setChildren: (runtimeSessionId: string, children: WorkStateChildren | null) => void
    childrenCalls: string[]
  }

  function harness(options: { children?: boolean } = {}): Harness {
    const runtimes: FakeRuntime[] = []
    const children = new Map<string, WorkStateChildren | null>()
    const childrenCalls: string[] = []
    const calls = { inspect: [] as string[], views: [] as (TerminalProjectionView | undefined)[] }
    let inspectOk = true
    let held: Promise<void> | null = null
    let changes = 0
    const find = (runtimeSessionId: string): FakeRuntime | undefined =>
      runtimes.find((runtime) => runtime.runtimeSessionId === runtimeSessionId)
    const info = (runtime: FakeRuntime): RuntimeSessionInfo => ({
      runtimeSessionId: runtime.runtimeSessionId,
      generation: 1,
      alive: runtime.alive,
      cols: 120,
      rows: 30,
      outputSeq: runtime.outputSeq,
      outputEpoch: 1,
      lastOutputAt: runtime.lastOutputAt,
      startedAt: 0,
    })
    /*
     * A fixture's `screenTail` is already a WINDOW, so its lines are the physical rows of the
     * terminal it was recorded on - several of them wider than the 120 columns this fake reports
     * for its listing. Handing that back as a screen at 120 columns would let `frameOf` wrap each
     * one into two or three rows and push the status line out of the window it is here to be read
     * in. So the fake terminal is as wide as the widest row it is asked to show: what this suite
     * measures is the monitor's clock, not the windowing that `screenTail.test.ts` owns.
     */
    const projection = (runtime: FakeRuntime): TerminalProjectionSnapshot => ({
      ...info(runtime),
      outputEpoch: 1,
      raw: runtime.raw,
      screen: runtime.screen,
      cols: Math.max(120, ...runtime.screen.split(/\r?\n/).map((row) => row.length)),
    })
    const client: HostRuntimeReader = {
      runtimeInspect: async (
        target: RuntimeRef,
        view?: TerminalProjectionView,
      ): Promise<HostCallResult<RuntimeInspectResult>> => {
        calls.inspect.push(target.runtimeSessionId)
        calls.views.push(view)
        if (held !== null) await held
        if (!inspectOk)
          return { ok: false, code: 'op-rejected', status: 409, detail: 'the fake Host refused' }
        const runtime = find(target.runtimeSessionId)
        if (runtime === undefined)
          return { ok: false, code: 'op-rejected', status: 404, detail: 'no such runtime' }
        return { ok: true, value: { session: info(runtime), projection: projection(runtime) } }
      },
    }
    const monitor = new WorkStateMonitor({
      client,
      agentOf: (runtimeSessionId) => find(runtimeSessionId)?.agent ?? null,
      ...(options.children === true
        ? { childrenOf: async (runtimeSessionId: string) => { childrenCalls.push(runtimeSessionId); return children.get(runtimeSessionId) ?? null } }
        : {}),
      onChanged: () => { changes += 1 },
    })
    const listing = (): RuntimeListResult => ({
      sessions: runtimes.map(info),
      throughRevision: 1,
      hostInstanceId: 'host-1',
    })
    return {
      monitor,
      calls,
      setChildren: (runtimeSessionId, value) => { children.set(runtimeSessionId, value) },
      childrenCalls,
      changes: () => changes,
      listing,
      observe: () => monitor.observe(listing()),
      add: (runtime) => {
        runtimes.push({
          alive: true,
          outputSeq: 1,
          lastOutputAt: Date.now(),
          raw: '',
          screen: '',
          ...runtime,
        })
      },
      kill: (runtimeSessionId) => {
        const runtime = find(runtimeSessionId)
        if (!runtime) throw new Error(`no fake runtime ${runtimeSessionId}`)
        runtime.alive = false
      },
      emit: (runtimeSessionId, screen, raw) => {
        const runtime = find(runtimeSessionId)
        if (runtime === undefined) throw new Error(`no fake runtime ${runtimeSessionId}`)
        runtime.outputSeq += 10
        runtime.lastOutputAt = Date.now()
        if (screen !== undefined) runtime.screen = screen
        if (raw !== undefined) runtime.raw = raw
      },
      remove: (runtimeSessionId) => {
        runtimes.splice(runtimes.findIndex((runtime) => runtime.runtimeSessionId === runtimeSessionId), 1)
      },
      answerInspect: (ok) => { inspectOk = ok },
      blockInspect: () => {
        let release = (): void => undefined
        held = new Promise<void>((resolve) => { release = resolve })
        return () => {
          held = null
          release()
        }
      },
    }
  }

  // There is one poll of one Host in this client and it belongs to the session manager. Nothing here
  // is on a clock: a monitor nobody hands a listing to asks the Host nothing, for ever.
  it('classifies nothing until it is handed a listing', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(context.calls.inspect).toHaveLength(0)
    expect(context.monitor.activity('a')).toBeNull()

    context.emit('a')
    await context.observe()
    expect(context.calls.inspect).toEqual(['a'])
    expect(context.monitor.activity('a')).toBe('working')
  })

  /**
   * The render behind `runtime.inspect` used to answer with half a megabyte of ring and a thousand
   * rows of scrollback for three windows that are two thousand characters and sixteen rows. Every
   * byte of the difference was serialized on the Host's loop and parsed on the loop that relays
   * every keystroke, once per working session per poll.
   */
  it('asks the Host for the three windows it reads and not for the whole projection', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()

    expect(context.calls.views).toEqual([ScreenTail.viewConst])
  })

  // The listing already carries outputSeq, so noticing that a screen cannot have changed is free. The
  // render behind runtime.inspect is what must be earned.
  it('inspects a session only when its output moved', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.calls.inspect).toEqual(['a'])
    expect(context.monitor.activity('a')).toBe('working')

    await vi.advanceTimersByTimeAsync(2_000)
    await context.observe()
    expect(context.calls.inspect).toEqual(['a'])

    context.emit('a')
    await context.observe()
    expect(context.calls.inspect).toEqual(['a', 'a'])
  })

  // The screen still shows the spinner throughout: the verdict comes from the age of the output, not
  // from what the settling look happens to find, and it costs exactly one look.
  it('settles a working session to idle after fifteen seconds of silence', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')

    await vi.advanceTimersByTimeAsync(12_000)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    expect(context.calls.inspect).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(4_000)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('idle')
    expect(context.calls.inspect).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(30_000)
    await context.observe()
    expect(context.calls.inspect).toHaveLength(2)
  })

  it('keeps a cursor-restored Codex working status active through output silence', async () => {
    const context = harness()
    context.add({
      runtimeSessionId: 'c',
      agent: 'codex',
      screen: codexLiveWideWorkingScreenConst,
      lastOutputAt: Date.now() - 60_000,
    })
    await context.observe()
    expect(context.monitor.inspection('c')?.hint).toBe('working')
    expect(context.monitor.inspection('c')?.evidence.map((item) => item.source)).toEqual(['screen'])
    expect(context.monitor.activity('c')).toBe('working')

    const settles = 3
    for (let window = 0; window < settles; window += 1) {
      await vi.advanceTimersByTimeAsync(15_000)
      await context.observe()
    }
    expect(context.monitor.activity('c')).toBe('working')
    expect(context.calls.inspect.length).toBe(1 + settles)
    expect(context.changes()).toBe(1)

    context.emit('c', codexIdleScreenConst, codexIdleScreenConst)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('working')

    await vi.advanceTimersByTimeAsync(15_000)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('idle')
    expect(context.changes()).toBe(2)
  })

  // A raw tail keeps a busy marker long after the screen moved on. V1 answered that with a mode that
  // dropped the raw window; here the output timestamp answers it, on the very first look.
  it('refuses to call a session working on evidence older than the silence window', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')

    context.emit('a')
    vi.setSystemTime(Date.now() + 20_000)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('idle')
  })

  it('takes an idle screen for a pause while the output is still fresh', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    context.emit('a', claudeIdleScreenConst)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
  })

  // A permission prompt is evidence in itself: it produces no further output, so nothing would ever
  // refresh it, and a session cannot be allowed to settle out of it.
  // On screen, which is what the name always said and what the classifier now requires: a prompt
  // that survives only in the ring is one the screen has moved past.
  it('holds a waiting session for as long as the prompt is on screen', async () => {
    const context = harness()
    context.add({
      runtimeSessionId: 'a',
      agent: 'claude',
      screen: claudeBlockedRawConst,
      raw: claudeBlockedRawConst,
    })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('waiting')

    await vi.advanceTimersByTimeAsync(60_000)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('waiting')
    expect(context.calls.inspect).toHaveLength(1)
  })

  it('holds queued Codex questions through output and silence, then resumes the current activity', async () => {
    const context = harness()
    const question = frameOf('codex-queued-question-compacting.json')
    const compacting = frameOf('codex-compacting-context.json')
    context.add({ runtimeSessionId: 'a', agent: 'codex', screen: compacting.screenTail })
    await context.observe()
    expect(context.monitor.compacting('a')).toBe(true)

    context.emit('a', question.screenTail)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('waiting')
    expect(context.monitor.compacting('a')).toBe(false)
    expect(context.monitor.activityDetail('a')).toBeNull()

    context.emit('a', question.screenTail.replace('Compacting context', 'Working'))
    await context.observe()
    expect(context.monitor.activity('a')).toBe('waiting')

    await vi.advanceTimersByTimeAsync(60_000)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('waiting')

    context.emit('a', compacting.screenTail, question.screenTail)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    expect(context.monitor.compacting('a')).toBe(true)

    context.emit('a', codexWorkingScreenConst)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    expect(context.monitor.compacting('a')).toBe(false)
  })

  // The bug this subsystem was reworked for, pinned from the monitor's side. A misread prompt used
  // to reach here as a fresh `idle`, and `settle` turns that into `working` for fifteen seconds
  // before dropping it to idle - so the row read working, then idle, and never waiting. Now the
  // classifier answers `blocked` off the screen, and the point of this test is that settle passes a
  // waiting verdict through untouched, however fresh the output behind it is.
  it('lands waiting on the first look at a plan-approval screen, fresh output and all', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude' })
    context.emit('a', planApprovalScreenConst, planApprovalRawConst)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('waiting')
  })

  // A prompt is evidence in itself, so it is not on the silence clock at all: nothing about the
  // screen changed, and nothing about the answer may either.
  it('holds the plan prompt through silence past the settle window', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude' })
    context.emit('a', planApprovalScreenConst, planApprovalRawConst)
    await context.observe()

    await vi.advanceTimersByTimeAsync(60_000)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('waiting')
    expect(context.calls.inspect).toHaveLength(1)
  })

  // The evidence is kept, not just the answer: it is what the Debug tab draws, and what makes a
  // wrong verdict visible without a probe. It lives exactly as long as the activity does.
  it('keeps the reason for its answer, and drops it with the runtime', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude' })
    context.emit('a', planApprovalScreenConst, planApprovalRawConst)
    await context.observe()
    const inspection = context.monitor.inspection('a')
    expect(inspection?.hint).toBe('blocked')
    expect(inspection?.evidence.map((item) => item.signal)).toContain('planApproval')

    context.remove('a')
    await context.observe()
    expect(context.monitor.inspection('a')).toBeNull()
    expect(context.monitor.inspection('never-seen')).toBeNull()
  })

  // The user's case, from the monitor's side: a turn is over, two tasks are still running, and the
  // row must read working rather than finished. The footer is aged by the SIGHTING, so a background
  // build that prints nothing for a minute keeps the row green - the settle-due re-inspection
  // re-reads the same screen and re-arms the clock.
  it('holds a background session green through silence, on one inspect per settle', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude' })
    context.emit('a', backgroundScreenConst, backgroundRawConst)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    expect(context.monitor.activityDetail('a')).toBe('background')
    expect(WorkerIdle.of(context.monitor.activity('a'), context.monitor.polledAt('a'), 0)).toBe(false)

    // One observation per settle window rather than one jump over four of them: the claim is about
    // CADENCE, and a single `observe` after 60 s can only ever prove that one re-inspection
    // happened. The old `toBeGreaterThan(1)` passed on exactly that, which is 2.
    const settles = 4
    for (let window = 0; window < settles; window += 1) {
      await vi.advanceTimersByTimeAsync(15_000)
      await context.observe()
    }

    expect(context.monitor.activity('a')).toBe('working')
    expect(context.monitor.activityDetail('a')).toBe('background')
    expect(WorkerIdle.of(context.monitor.activity('a'), context.monitor.polledAt('a'), 0)).toBe(false)
    // The first look plus one per due settle, and nothing in between: the screen is re-read on the
    // window, not on every pass.
    expect(context.calls.inspect.length).toBe(1 + settles)
    // And the row never left `working`, so nothing raised a mark on the way.
    expect(context.changes()).toBe(1)
  })

  // And the other half: when the tasks end, the footer goes with them, and the row drops once. That
  // single transition is the one attention mark, at the true end of all the work.
  it('drops to idle once when the footer clears, not on every quiet stretch', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude' })
    context.emit('a', backgroundScreenConst, backgroundRawConst)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    expect(context.monitor.activityDetail('a')).toBe('background')
    expect(WorkerIdle.of(context.monitor.activity('a'), context.monitor.polledAt('a'), 0)).toBe(false)

    // Quiet stretches first, with nothing printed: they must not drop the row on their own.
    for (let window = 0; window < 3; window += 1) {
      await vi.advanceTimersByTimeAsync(15_000)
      await context.observe()
    }
    expect(context.monitor.activity('a')).toBe('working')

    // Erasing the footer is itself output, so the next listing carries it.
    context.emit('a', claudeIdleScreenConst, claudeIdleScreenConst)
    await context.observe()
    await vi.advanceTimersByTimeAsync(60_000)
    await context.observe()

    expect(context.monitor.activity('a')).toBe('idle')
    expect(context.monitor.activityDetail('a')).toBeNull()
    // "once" is the whole claim of the name, so it is counted: working, then idle, and nothing
    // flapping between them across the quiet stretches above.
    expect(context.changes()).toBe(2)
  })

  // The same clock through the other inspector: Codex has finished its foreground turn, but the
  // yielded terminal named on its current screen is still work. The shared background hint holds it
  // green until that status disappears, without a Codex-specific monitor branch.
  it.each([
    'codex-live-background-terminal.json',
    'codex-background-terminal-tip.json',
  ])('holds a Codex background-terminal wait green, then drops once it clears: %s', async (file) => {
    const background = frameOf(file)
    const context = harness()
    context.add({ runtimeSessionId: 'c', agent: 'codex' })
    context.emit(
      'c',
      background.wideScreenTail,
      background.rawTail,
    )
    await context.observe()
    expect(context.monitor.activity('c')).toBe('working')
    expect(context.monitor.activityDetail('c')).toBe('background')
    expect(context.monitor.inspection('c')?.hint).toBe('background')

    const settles = 3
    for (let window = 0; window < settles; window += 1) {
      await vi.advanceTimersByTimeAsync(15_000)
      await context.observe()
    }
    expect(context.monitor.activity('c')).toBe('working')
    expect(context.monitor.activityDetail('c')).toBe('background')
    expect(context.calls.inspect.length).toBe(1 + settles)
    expect(context.changes()).toBe(1)

    context.emit('c', codexIdleScreenConst, codexIdleScreenConst)
    await context.observe()
    await vi.advanceTimersByTimeAsync(15_000)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('idle')
    expect(context.monitor.activityDetail('c')).toBeNull()
    expect(context.changes()).toBe(2)
  })

  // Codex 0.166 hides its Working row while a turn streams a message: Mirabia 137 read IDLE five
  // times inside one turn. The spinner title is the evidence, aged by output because it is read from
  // the ring; a person typing, Jamat's paste or a redraw sets no spinner title and moves nothing.
  it('keeps a Codex turn working by its spinner title while it streams a message, and settles once output stops (I57)', async () => {
    const streaming = frameOf('codex-live-streaming-message.json')
    const context = harness()
    context.add({ runtimeSessionId: 'c', agent: 'codex', screen: codexWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('c')).toBe('working')

    for (let second = 0; second < 40; second += 2) {
      await vi.advanceTimersByTimeAsync(2_000)
      context.emit('c', streaming.wideScreenTail, streaming.rawTail)
      await context.observe()
      expect(context.monitor.activity('c'), `${second + 2} s into the stream`).toBe('working')
    }
    expect(context.monitor.inspection('c')?.evidence.map((item) => item.signal)).toEqual(['titleSpinner'])
    await vi.advanceTimersByTimeAsync(15_000)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('idle')
  })

  it.each([
    ['a person typing into the box', '\x1b]0;Run tests | PROJECT\x07h', 'he'],
    ["Jamat's own paste of a delivery", '\x1b]0;Run tests | PROJECT\x07\x1b[200~wake\x1b[201~', '\x1b[200~wake up\x1b[201~'],
    ['a resize redraw', '\x1b]0;Run tests | PROJECT\x07\x1b[?2026h\x1b[2J\x1b[42;3H', '\x1b[?2026h\x1b[2J\x1b[41;3H'],
  ])('leaves an idle Codex idle through %s after a turn with no closing line on screen (I57 review)', async (_case, first, more) => {
    const box = frameOf('codex-live-composer-empty.json').wideScreenTail
    const context = harness()
    context.add({ runtimeSessionId: 'c', agent: 'codex', screen: codexWorkingScreenConst })
    await context.observe()
    let raw = first
    for (let second = 0; second < 60; second += 2) {
      await vi.advanceTimersByTimeAsync(2_000)
      context.emit('c', box, raw)
      raw += more
      await context.observe()
      if (second >= 16) expect(context.monitor.activity('c'), `${second + 2} s after the turn`).toBe('idle')
    }
    expect(context.changes()).toBe(2)
  })

  // `terminalComposer` hands this hint to a delivery: an idle agent read as busy there gets Tab instead
  // of Enter (Codex) and its line is waited on. Evidence that ages in `apply` ages here the same way.
  it('ages the composer hint as apply ages it: a stale spinner title or dead Claude row reads idle, a sighted row does not (I57 review)', () => {
    const now = 1_000_000
    const streaming = frameOf('codex-live-streaming-message.json')
    const codexRow = frameOf('codex-working-seconds.json')
    const claudeRow = frameOf('claude-working-spinner.json')
    const background = frameOf('codex-live-background-terminal.json')
    expect(WorkStateMonitor.agedHint('codex', streaming, now - 1_000, now)).toBe('working')
    expect(WorkStateMonitor.agedHint('codex', streaming, now - 15_000, now)).toBe('idle')
    expect(WorkStateMonitor.agedHint('codex', codexRow, now - 60_000, now)).toBe('working')
    expect(WorkStateMonitor.agedHint('claude', claudeRow, now - 1_000, now)).toBe('working')
    expect(WorkStateMonitor.agedHint('claude', claudeRow, now - 15_000, now)).toBe('idle')
    expect(WorkStateMonitor.agedHint('codex', background, now - 60_000, now)).toBe('background')
    expect(WorkStateMonitor.agedHint('codex', streaming, null, now)).toBe('working')
  })

  // F14: the person, and a coordinator watching the session, must see the async question.
  it('reads a Codex turn with an open async question as waiting, then working once the block is gone (F14)', async () => {
    const question = frameOf('codex-live-async-question.json')
    const context = harness()
    context.add({ runtimeSessionId: 'c', agent: 'codex', screen: question.wideScreenTail, raw: question.rawTail })
    await context.observe()
    expect(context.monitor.activity('c')).toBe('waiting')
    await vi.advanceTimersByTimeAsync(30_000)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('waiting')
    context.emit('c', codexWorkingScreenConst)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('working')
  })

  it('keeps Codex working with deferred messages through silence until the status clears', async () => {
    const context = harness()
    const queued = frameOf('codex-working-deferred-messages.json')
    context.add({ runtimeSessionId: 'c', agent: 'codex', screen: queued.wideScreenTail })
    await context.observe()
    expect(context.monitor.activity('c')).toBe('working')
    expect(context.monitor.activityDetail('c')).toBeNull()
    expect(context.monitor.inspection('c')?.evidence).toEqual([
      expect.objectContaining({ source: 'wide-screen', signal: 'workingRow' }),
    ])

    for (let window = 0; window < 4; window += 1) {
      await vi.advanceTimersByTimeAsync(15_000)
      await context.observe()
      expect(context.monitor.activity('c')).toBe('working')
    }
    expect(context.changes()).toBe(1)
    expect(context.calls.inspect).toHaveLength(5)

    context.emit('c', codexIdleScreenConst, queued.wideScreenTail)
    await context.observe()
    await vi.advanceTimersByTimeAsync(15_000)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('idle')
    expect(context.changes()).toBe(2)
  })

  it('publishes a foreground-to-background detail change without pretending the turn settled', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    expect(context.monitor.activityDetail('a')).toBeNull()

    context.emit('a', backgroundScreenConst, backgroundRawConst)
    await context.observe()

    expect(context.monitor.activity('a')).toBe('working')
    expect(context.monitor.activityDetail('a')).toBe('background')
    expect(WorkerIdle.of(context.monitor.activity('a'), context.monitor.polledAt('a'), 0)).toBe(false)
    expect(context.changes()).toBe(2)
  })

  // Native background shells of a Claude session count as background work until the footer clears.
  it('holds a Claude session with native background shells as background work, then drops to idle', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')

    context.emit('a', shellsScreenConst, shellsRawConst)
    await context.observe()
    await vi.advanceTimersByTimeAsync(15_000)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    expect(context.monitor.activityDetail('a')).toBe('background')
    expect(context.changes()).toBe(2)

    context.emit('a', claudeIdleScreenConst, claudeIdleScreenConst)
    await context.observe()
    await vi.advanceTimersByTimeAsync(15_000)
    await context.observe()
    expect(context.monitor.activity('a')).toBe('idle')
    expect(context.monitor.activityDetail('a')).toBeNull()
    expect(context.changes()).toBe(3)
  })

  describe('children decide what a background footer means', () => {
    const none = { agents: 0, agentShells: 0, servers: 0, awaitedCommands: 0, commands: 0 }

    it('reads a footer of a left dev instance as idle, on the first look and without the background clock', async () => {
      const context = harness({ children: true })
      context.setChildren('a', { ...none, servers: 1 })
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: shellsScreenConst, raw: shellsRawConst, lastOutputAt: Date.now() - 60_000 })
      await context.observe()

      expect(context.monitor.activity('a')).toBe('idle')
      expect(context.monitor.activityDetail('a')).toBeNull()
      expect(context.monitor.inspection('a')?.hint).toBe('background')
      expect(context.monitor.children('a')).toEqual({ ...none, servers: 1 })
      expect(context.monitor.debugOf('a')).toBe('screen background [backgroundTasks] · children agents=0 agentShells=0 servers=1 awaitedCommands=0 commands=0 · idle')

      // Idle is not re-inspected on silence: nothing reads the screen or the children again.
      await vi.advanceTimersByTimeAsync(15_000)
      await context.observe()
      expect(context.calls.inspect).toEqual(['a'])
      expect(context.childrenCalls).toEqual(['a'])
    })

    it('drops a background session to idle at once when its sub-agent ends and only shells stay', async () => {
      const context = harness({ children: true })
      context.setChildren('a', { ...none, agents: 1, commands: 1 })
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: shellsScreenConst, raw: shellsRawConst })
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.activityDetail('a')).toBe('background')

      context.setChildren('a', { ...none, commands: 1 })
      context.emit('a')
      await context.observe()
      expect(context.monitor.activity('a')).toBe('idle')
      expect(context.monitor.activityDetail('a')).toBeNull()
    })

    it('marks a working screen background while an agent shell runs, and plain working without one', async () => {
      const context = harness({ children: true })
      context.setChildren('a', { ...none, agentShells: 1 })
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.activityDetail('a')).toBe('background')

      context.setChildren('a', none)
      await vi.advanceTimersByTimeAsync(3_000)
      context.emit('a')
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.activityDetail('a')).toBeNull()
    })

    // Agy 059 deployed in the background and ended its turn; it read idle for 7 minutes (2026-12-09).
    it('keeps a footer as background work while a command started since the latest prompt runs', async () => {
      const context = harness({ children: true })
      context.setChildren('a', { ...none, awaitedCommands: 1, commands: 1 })
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: shellsScreenConst, raw: shellsRawConst, lastOutputAt: Date.now() - 60_000 })
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.activityDetail('a')).toBe('background')
      expect(context.monitor.debugOf('a')).toContain('awaitedCommands=1 commands=1')

      context.setChildren('a', { ...none, commands: 1 })
      context.emit('a')
      await context.observe()
      expect(context.monitor.activity('a')).toBe('idle')
      expect(context.monitor.activityDetail('a')).toBeNull()
    })

    it('marks a working screen background while an awaited command runs', async () => {
      const context = harness({ children: true })
      context.setChildren('a', { ...none, awaitedCommands: 1 })
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: workingShellsScreenConst })
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.activityDetail('a')).toBe('background')
    })

    it('reuses a working screen\'s children reading for three seconds', async () => {
      const context = harness({ children: true })
      context.setChildren('a', none)
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
      await context.observe()
      context.emit('a')
      await context.observe()
      expect(context.childrenCalls).toEqual(['a'])
      await vi.advanceTimersByTimeAsync(3_000)
      context.emit('a')
      await context.observe()
      expect(context.childrenCalls).toEqual(['a', 'a'])
    })

    it('reads a turn in progress beside a left shell as working, not idle', async () => {
      const context = harness({ children: true })
      context.setChildren('a', { ...none, commands: 1 })
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: workingShellsScreenConst })
      await context.observe()
      expect(context.monitor.inspection('a')?.hint).toBe('working')
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.activityDetail('a')).toBeNull()
    })

    it('keeps a working screen green through silence while its sub-agent runs', async () => {
      const context = harness({ children: true })
      context.setChildren('a', { ...none, agents: 1, commands: 1 })
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: workingShellsScreenConst, lastOutputAt: Date.now() - 60_000 })
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.activityDetail('a')).toBe('background')
    })

    it('keeps a footer as background work when the listing cannot say', async () => {
      const context = harness({ children: true })
      context.setChildren('a', null)
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: shellsScreenConst, raw: shellsRawConst })
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.activityDetail('a')).toBe('background')
      expect(context.monitor.debugOf('a')).toContain('children ?')
    })

    it('asks for no children on an idle screen', async () => {
      const context = harness({ children: true })
      context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeIdleScreenConst, lastOutputAt: Date.now() - 60_000 })
      await context.observe()
      expect(context.monitor.activity('a')).toBe('idle')
      expect(context.childrenCalls).toEqual([])
    })
  })

  it('never classifies a shell', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'shell-1', agent: null, screen: claudeWorkingScreenConst })
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.calls.inspect).toEqual(['a'])
    expect(context.monitor.activity('shell-1')).toBeNull()
    expect(context.monitor.activityDetail('shell-1')).toBeNull()
  })

  it.each([
    ['claude', 'claude-compacting-conversation.json'],
    ['codex', 'codex-compacting-context-background.json'],
    ['codex', 'codex-compacting-context-tip.json'],
    ['codex', 'codex-compacting-deferred-messages.json'],
  ] as const)(
    'keeps %s compaction from %s working through silence and publishes both boundaries',
    async (agent, fixture) => {
      const context = harness()
      const compacting = frameOf(fixture)
      const working = agent === 'claude' ? claudeWorkingScreenConst : codexWorkingScreenConst
      const idle = agent === 'claude' ? claudeIdleScreenConst : codexIdleScreenConst
      context.add({ runtimeSessionId: 'a', agent, screen: working })
      await context.observe()
      expect(context.monitor.compacting('a')).toBe(false)

      context.emit('a', compacting.wideScreenTail, compacting.rawTail)
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.compacting('a')).toBe(true)
      expect(context.monitor.activityDetail('a')).toBeNull()
      expect(context.changes()).toBe(2)

      for (let window = 0; window < 4; window += 1) {
        await vi.advanceTimersByTimeAsync(15_000)
        await context.observe()
        expect(context.monitor.activity('a')).toBe('working')
        expect(context.monitor.compacting('a')).toBe(true)
      }
      expect(context.changes()).toBe(2)
      expect(context.calls.inspect).toHaveLength(6)

      context.emit('a', working)
      await context.observe()
      expect(context.monitor.activity('a')).toBe('working')
      expect(context.monitor.compacting('a')).toBe(false)
      expect(context.changes()).toBe(3)

      context.emit('a', compacting.wideScreenTail)
      await context.observe()
      context.emit('a', idle, compacting.rawTail)
      await context.observe()
      expect(context.monitor.compacting('a')).toBe(false)
      await vi.advanceTimersByTimeAsync(15_000)
      await context.observe()
      expect(context.monitor.activity('a')).toBe('idle')
    },
  )

  // An unrecognized Codex screen is still unknown until it has been seen working at least once.
  // After that, silence is what makes it idle.
  it('keeps Codex unknown until it has worked, then settles it', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'c', agent: 'codex', screen: codexQuietScreenConst })
    await context.observe()
    expect(context.monitor.activity('c')).toBe('unknown')
    expect(context.changes()).toBe(0)

    context.emit('c', codexWorkingScreenConst)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('working')
    expect(context.changes()).toBe(1)

    context.emit('c', codexQuietScreenConst)
    await vi.advanceTimersByTimeAsync(20_000)
    await context.observe()
    expect(context.monitor.activity('c')).toBe('idle')
  })

  it('reports a change once per change, not once per listing', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.changes()).toBe(1)
    context.emit('a')
    await context.observe()
    expect(context.changes()).toBe(1)
  })

  it('forgets a runtime that is gone', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    context.remove('a')
    await context.observe()
    expect(context.monitor.activity('a')).toBeNull()
    expect(context.changes()).toBe(2)
  })

  /**
   * The other half of `gone or dead`, which the test above promised in its name and never had: a
   * runtime the Host still LISTS, with `alive: false`. `classifyListing` skips it beside the shells,
   * so it is forgotten the same way and is never inspected - a dead screen has nothing to say about
   * what a session is doing, and asking would spend a call on it every pass.
   */
  it('forgets a runtime the Host still lists but reports dead, without inspecting it', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')

    context.kill('a')
    const before = context.calls.inspect.length
    await context.observe()

    expect(context.monitor.activity('a')).toBeNull()
    expect(context.calls.inspect.length).toBe(before)
  })

  // An absence of evidence is not evidence of a change: the classifier answers `unknown`, and the
  // settle rule - which runs on the age of the output, not on this call - keeps the last verdict.
  it('holds what it knows when the Host refuses to render the screen', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')

    context.answerInspect(false)
    context.emit('a')
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    expect(context.calls.inspect).toHaveLength(2)
  })

  // The manager polls on its own clock and does not wait for this: a listing that lands mid-pass is
  // dropped rather than queued, because the next one is two seconds away and carries fresher output.
  it('drops a listing that arrives while it is still rendering screens', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    const release = context.blockInspect()
    const inFlight = context.observe()
    await Promise.resolve()
    expect(context.calls.inspect).toHaveLength(1)

    await context.observe()
    expect(context.calls.inspect).toHaveLength(1)
    release()
    await inFlight
    expect(context.monitor.activity('a')).toBe('working')
  })

  // I38: a Finish press that needs a fresh reading waits for the pass in flight instead of the next poll.
  it('settles passed() with the pass in flight, and at once when none runs', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.monitor.passed()
    const release = context.blockInspect()
    const inFlight = context.observe()
    await Promise.resolve()
    let settled = false
    const waiting = context.monitor.passed().then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    release()
    await inFlight
    await waiting
    expect(context.monitor.activity('a')).toBe('working')
  })

  // I38 review: a pass a poll started between the caller's look and its listing must not swallow the
  // caller's own pass; observeOwn waits it out and then classifies its own listing.
  it('runs its own pass for observeOwn after the pass in flight, never dropping the listing', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    const release = context.blockInspect()
    const inFlight = context.observe()
    await Promise.resolve()
    expect(context.calls.inspect).toHaveLength(1)
    context.emit('a')
    const own = context.monitor.observeOwn(context.listing())
    await Promise.resolve()
    expect(context.calls.inspect).toHaveLength(1)
    release()
    await inFlight
    await own
    expect(context.calls.inspect).toHaveLength(2)
  })

  it('drops what it learned when it is stopped', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    await context.observe()
    expect(context.monitor.activity('a')).toBe('working')
    context.monitor.stop()
    expect(context.monitor.activity('a')).toBeNull()
  })

  /*
   * A pass is a chain of awaited inspects, so `stop` lands in the middle of one: the client is
   * closing under it and the manager has already let go. What it learns after that must not refill
   * the map that was just cleared, and must not report a change to anybody.
   */
  it('learns nothing more once it has been stopped mid-pass', async () => {
    const context = harness()
    context.add({ runtimeSessionId: 'a', agent: 'claude', screen: claudeWorkingScreenConst })
    const release = context.blockInspect()
    const inFlight = context.observe()
    await Promise.resolve()
    expect(context.calls.inspect).toHaveLength(1)

    context.monitor.stop()
    release()
    await inFlight
    expect(context.monitor.activity('a')).toBeNull()
    expect(context.changes()).toBe(0)

    // And it stays stopped: a listing handed to it afterwards asks the Host nothing.
    await context.observe()
    expect(context.calls.inspect).toHaveLength(1)
  })

  it('holds an Antigravity permission prompt as waiting through silence and stale working statusLine ticks', async () => {
    const permission = frameOf('antigravity-live-permission-prompt.json')
    const working = frameOf('antigravity-live-working.json')
    const idle = frameOf('antigravity-live-idle.json')
    let statusHint: { hint: 'working' | 'idle' | 'blocked'; evidence: { source: 'screen'; signal: string; match: string }[] } | null = {
      hint: 'working',
      evidence: [{ source: 'screen', signal: 'statusLineWorking', match: 'working' }],
    }
    const runtime = {
      runtimeSessionId: 'agy-1',
      generation: 1,
      alive: true,
      cols: 120,
      rows: 30,
      outputSeq: 1,
      outputEpoch: 1,
      lastOutputAt: Date.now(),
      startedAt: 0,
    }
    let screen = permission.wideScreenTail
    let raw = permission.rawTail
    let changes = 0
    const monitor = new WorkStateMonitor({
      client: {
        runtimeInspect: async () => ({
          ok: true,
          value: {
            session: { ...runtime },
            projection: {
              ...runtime,
              raw,
              screen,
              cols: Math.max(120, ...screen.split(/\r?\n/).map((row) => row.length)),
            },
          },
        }),
      },
      agentOf: () => 'antigravity',
      statusHintOf: async () => statusHint,
      onChanged: () => { changes += 1 },
    })
    const observe = () => monitor.observe({
      sessions: [{ ...runtime }],
      throughRevision: 1,
      hostInstanceId: 'host-1',
    })

    // First look: screen shows permission prompt while statusLine still says working.
    await observe()
    expect(monitor.activity('agy-1')).toBe('waiting')
    expect(monitor.inspection('agy-1')?.hint).toBe('blocked')

    // Silent polls with statusLine still saying working or going stale (null) must NOT overwrite waiting.
    await vi.advanceTimersByTimeAsync(2_000)
    await observe()
    expect(monitor.activity('agy-1')).toBe('waiting')

    statusHint = null
    await vi.advanceTimersByTimeAsync(60_000)
    await observe()
    expect(monitor.activity('agy-1')).toBe('waiting')

    // Focus/resize redraw while prompt is still open must stay waiting even without statusLine.
    runtime.outputSeq += 1
    runtime.lastOutputAt = Date.now()
    await observe()
    expect(monitor.activity('agy-1')).toBe('waiting')

    // Once approved and working resumes, transitions to working, then idle when done.
    runtime.outputSeq += 1
    runtime.lastOutputAt = Date.now()
    screen = working.wideScreenTail
    raw = working.rawTail
    await observe()
    expect(monitor.activity('agy-1')).toBe('working')

    runtime.outputSeq += 1
    runtime.lastOutputAt = Date.now()
    screen = idle.wideScreenTail
    raw = idle.rawTail
    await vi.advanceTimersByTimeAsync(15_000)
    await observe()
    expect(monitor.activity('agy-1')).toBe('idle')
    expect(changes).toBe(3)
  })

  it('holds an Antigravity background task session green through silence even while statusLine reports idle', async () => {
    const background = frameOf('antigravity-live-background-tasks.json')
    const idle = frameOf('antigravity-live-idle.json')
    const statusIdle = {
      hint: 'idle' as const,
      evidence: [{ source: 'screen' as const, signal: 'statusLineIdle', match: 'idle' }],
    }
    const runtime = {
      runtimeSessionId: 'agy-bg',
      generation: 1,
      alive: true,
      cols: 120,
      rows: 30,
      outputSeq: 1,
      outputEpoch: 1,
      lastOutputAt: Date.now(),
      startedAt: 0,
    }
    let screen = background.wideScreenTail
    let raw = background.rawTail
    let inspectCalls = 0
    let changes = 0
    const monitor = new WorkStateMonitor({
      client: {
        runtimeInspect: async () => {
          inspectCalls += 1
          return {
            ok: true,
            value: {
              session: { ...runtime },
              projection: {
                ...runtime,
                raw,
                screen,
                cols: Math.max(120, ...screen.split(/\r?\n/).map((row) => row.length)),
              },
            },
          }
        },
      },
      agentOf: () => 'antigravity',
      statusHintOf: async () => statusIdle,
      onChanged: () => { changes += 1 },
    })
    const observe = () => monitor.observe({
      sessions: [{ ...runtime }],
      throughRevision: 1,
      hostInstanceId: 'host-1',
    })

    await observe()
    expect(monitor.activity('agy-bg')).toBe('working')
    expect(monitor.activityDetail('agy-bg')).toBe('background')
    expect(monitor.inspection('agy-bg')?.hint).toBe('background')
    expect(WorkStateMonitor.agedHint('antigravity', background, Date.now() - 60_000, Date.now())).toBe('background')

    // Silent polls between and across settle windows keep the row in background work.
    for (let window = 0; window < 3; window += 1) {
      await vi.advanceTimersByTimeAsync(2_000)
      await observe()
      expect(monitor.activity('agy-bg')).toBe('working')
      expect(monitor.activityDetail('agy-bg')).toBe('background')
      await vi.advanceTimersByTimeAsync(13_000)
      await observe()
      expect(monitor.activity('agy-bg')).toBe('working')
      expect(monitor.activityDetail('agy-bg')).toBe('background')
    }
    expect(inspectCalls).toBe(4)
    expect(changes).toBe(1)

    // Once the background task finishes and the drawer/footer clears, the session settles to idle once.
    runtime.outputSeq += 1
    runtime.lastOutputAt = Date.now()
    screen = idle.wideScreenTail
    raw = idle.rawTail
    await observe()
    await vi.advanceTimersByTimeAsync(15_000)
    await observe()
    expect(monitor.activity('agy-bg')).toBe('idle')
    expect(monitor.activityDetail('agy-bg')).toBeNull()
    expect(changes).toBe(2)
  })

  it('holds an Antigravity subagent session green when statusLine goes stale during ticking timer output', async () => {
    const subagents = frameOf('antigravity-live-background-subagents.json')
    const idle = frameOf('antigravity-live-idle.json')
    let statusHint: { hint: 'background' | 'idle'; evidence: { source: 'screen'; signal: string; match: string }[] } | null = {
      hint: 'background',
      evidence: [{ source: 'screen', signal: 'statusLineBackgroundTasks', match: '1 task(s)' }],
    }
    const runtime = {
      runtimeSessionId: 'agy-sub',
      generation: 1,
      alive: true,
      cols: 120,
      rows: 30,
      outputSeq: 1,
      outputEpoch: 1,
      lastOutputAt: Date.now(),
      startedAt: 0,
    }
    let screen = subagents.wideScreenTail
    let raw = subagents.rawTail
    let changes = 0
    const monitor = new WorkStateMonitor({
      client: {
        runtimeInspect: async () => ({
          ok: true,
          value: {
            session: { ...runtime },
            projection: {
              ...runtime,
              raw,
              screen,
              cols: Math.max(120, ...screen.split(/\r?\n/).map((row) => row.length)),
            },
          },
        }),
      },
      agentOf: () => 'antigravity',
      statusHintOf: async () => statusHint,
      onChanged: () => { changes += 1 },
    })
    const observe = () => monitor.observe({
      sessions: [{ ...runtime }],
      throughRevision: 1,
      hostInstanceId: 'host-1',
    })

    await observe()
    expect(monitor.activity('agy-sub')).toBe('working')
    expect(monitor.activityDetail('agy-sub')).toBe('background')
    expect(WorkStateMonitor.agedHint('antigravity', subagents, Date.now() - 60_000, Date.now())).toBe('background')

    // statusLine stops ticking (>30 s stale -> null) while the drawer timer keeps redrawing every second.
    statusHint = null
    for (let tick = 0; tick < 3; tick += 1) {
      await vi.advanceTimersByTimeAsync(10_000)
      runtime.outputSeq += 1
      runtime.lastOutputAt = Date.now()
      await observe()
      expect(monitor.activity('agy-sub')).toBe('working')
      expect(monitor.activityDetail('agy-sub')).toBe('background')
    }

    // Even if statusLine reports idle while the subagent drawer is still on screen, screen wins.
    statusHint = {
      hint: 'idle',
      evidence: [{ source: 'screen', signal: 'statusLineIdle', match: 'idle' }],
    }
    await vi.advanceTimersByTimeAsync(15_000)
    await observe()
    expect(monitor.activity('agy-sub')).toBe('working')
    expect(monitor.activityDetail('agy-sub')).toBe('background')
    expect(changes).toBe(1)

    // Once the subagent finishes and disappears from the screen, the session settles to idle.
    runtime.outputSeq += 1
    runtime.lastOutputAt = Date.now()
    screen = idle.wideScreenTail
    raw = idle.rawTail
    await observe()
    await vi.advanceTimersByTimeAsync(15_000)
    await observe()
    expect(monitor.activity('agy-sub')).toBe('idle')
    expect(monitor.activityDetail('agy-sub')).toBeNull()
    expect(changes).toBe(2)
  })

  it('holds an Antigravity ask_question dialog as waiting when screenLines carry empty rows below a parked cursor', async () => {
    const working = frameOf('antigravity-live-working.json')
    const question = frameOf('antigravity-live-question.json')
    const idle = frameOf('antigravity-live-idle.json')
    let statusHint: { hint: 'working' | 'idle'; evidence: { source: 'screen'; signal: string; match: string }[] } | null = {
      hint: 'working',
      evidence: [{ source: 'screen', signal: 'statusLineWorking', match: 'tool_use' }],
    }
    const runtime = {
      runtimeSessionId: 'agy-q',
      generation: 1,
      alive: true,
      cols: 126,
      rows: 72,
      outputSeq: 1,
      outputEpoch: 1,
      lastOutputAt: Date.now(),
      startedAt: 0,
    }
    let screenLines = working.wideScreenTail.split('\n')
    let raw = working.rawTail
    const monitor = new WorkStateMonitor({
      client: {
        runtimeInspect: async () => ({
          ok: true,
          value: {
            session: { ...runtime },
            projection: {
              ...runtime,
              raw,
              screen: '',
              screenLines,
              screenLinesStyled: true,
            },
          },
        }),
      },
      agentOf: () => 'antigravity',
      statusHintOf: async () => statusHint,
      onChanged: () => undefined,
    })
    const observe = () => monitor.observe({
      sessions: [{ ...runtime }],
      throughRevision: 1,
      hostInstanceId: 'host-1',
    })

    await observe()
    expect(monitor.activity('agy-q')).toBe('working')

    // Dialog replaces composer above 19 empty viewport rows while statusLine goes stale (null).
    runtime.outputSeq += 1
    runtime.lastOutputAt = Date.now()
    screenLines = [...question.wideScreenTail.split('\n'), ...Array<string>(19).fill('')]
    raw = question.rawTail
    statusHint = null
    await observe()
    expect(monitor.activity('agy-q')).toBe('waiting')
    expect(monitor.inspection('agy-q')?.hint).toBe('waiting')

    // Must remain waiting well past the 15 s silence window.
    await vi.advanceTimersByTimeAsync(60_000)
    await observe()
    expect(monitor.activity('agy-q')).toBe('waiting')

    // Once answered and the idle composer returns, the session settles to idle.
    runtime.outputSeq += 1
    runtime.lastOutputAt = Date.now()
    screenLines = idle.wideScreenTail.split('\n')
    raw = idle.rawTail
    await observe()
    await vi.advanceTimersByTimeAsync(15_000)
    await observe()
    expect(monitor.activity('agy-q')).toBe('idle')
  })

  it('gates idle on Codex background terminals, waits on async questions, and holds Claude handoff delivery over a draft until the turn starts (WS-AGT-16)', async () => {
    const context = harness()
    const codexBgWorking = frameOf('codex-live-working-background-terminal.json')
    const codexBgRunning = frameOf('codex-live-background-terminal.json')
    const codexAsyncQuestion = frameOf('codex-live-async-question.json')
    const claudeDraft = frameOf('claude-live-composer-text.json')
    const claudeEmpty = frameOf('claude-live-idle.json')

    // 1. Codex turn with background terminal stays busy through prolonged silence until the turn ends.
    context.add({ runtimeSessionId: 'codex-bg', agent: 'codex', screen: codexBgWorking.wideScreenTail, raw: codexBgWorking.rawTail })
    await context.observe()
    expect(context.monitor.activity('codex-bg')).toBe('working')
    expect(WorkerIdle.of(context.monitor.activity('codex-bg'), Date.now(), 0, Date.now())).toBe(false)

    await vi.advanceTimersByTimeAsync(60_000)
    context.emit('codex-bg', codexBgRunning.wideScreenTail, codexBgRunning.rawTail)
    await context.observe()
    await vi.advanceTimersByTimeAsync(60_000)
    await context.observe()
    expect(context.monitor.activity('codex-bg')).toBe('working')
    expect(context.monitor.activityDetail('codex-bg')).toBe('background')
    expect(WorkerIdle.of(context.monitor.activity('codex-bg'), Date.now(), 0, Date.now())).toBe(false)

    context.emit('codex-bg', codexIdleScreenConst, '')
    await context.observe()
    await vi.advanceTimersByTimeAsync(15_000)
    await context.observe()
    expect(context.monitor.activity('codex-bg')).toBe('idle')
    expect(WorkerIdle.of(context.monitor.activity('codex-bg'), Date.now(), 0, Date.now())).toBe(true)

    // 2. Codex async question reads as waiting (never idle or working) across silence.
    context.add({ runtimeSessionId: 'codex-q', agent: 'codex', screen: codexAsyncQuestion.wideScreenTail, raw: codexAsyncQuestion.rawTail })
    await context.observe()
    expect(context.monitor.activity('codex-q')).toBe('waiting')
    await vi.advanceTimersByTimeAsync(60_000)
    await context.observe()
    expect(context.monitor.activity('codex-q')).toBe('waiting')

    // 3. Claude draft blocks handoff delivery; once empty, typing holds the idle gate until the turn starts.
    expect(AgentComposerReader.read('claude', claudeDraft).composer.state).toBe('text')
    expect(AgentComposerReader.read('claude', claudeEmpty).composer.state).toBe('empty')
    let activeFrame = claudeDraft
    let turnStarted = false
    let pendingDeliveries = 0
    let pending: Array<{ id: string; sessionId: string; text: string; at: number; attempts: number }> = [
      { id: 'h1', sessionId: 'claude-w', text: 'Resolve conflicts', at: Date.now(), attempts: 0 },
    ]
    const typed: string[] = []
    const notifier = new SessionNotifier({
      sources: [{
        pending: () => pending,
        note: async (ids, state) => {
          if (state === 'attempted')
            pending = pending.map((item) => ids.includes(item.id) ? { ...item, attempts: item.attempts + 1 } : item)
          else if (state === 'delivered' || state === 'expired')
            pending = pending.filter((item) => !ids.includes(item.id))
          else throw new Error(`Unexpected notify state: ${JSON.stringify(state satisfies never)}`)
        },
      }],
      watch: { watched: () => [], observe: async () => undefined },
      sessions: () => [],
      groups: () => new Map(),
      port: {
        deliver: async (_sessionId, text) => {
          if (AgentComposerReader.read('claude', activeFrame).composer.state !== 'empty')
            return { kind: 'deferred' as const, reason: 'transient' as const }
          typed.push(text)
          return 'typed'
        },
        taken: async () => turnStarted,
        holding: (_sessionId, held) => { pendingDeliveries = held ? 1 : 0 },
        composerState: async () => AgentComposerReader.read('claude', activeFrame).composer.state === 'empty' ? 'empty' : 'text',
        readDraft: async () => ({ ok: true as const, draft: null }),
        clearDraft: async () => ({ ok: true as const }),
      },
      now: () => Date.now(),
      report: () => undefined,
    })

    // While the Claude composer holds a draft, nothing is typed and the handoff stays pending.
    await notifier.tick()
    expect(typed).toEqual([])
    expect(pending).toHaveLength(1)
    expect(pending[0].attempts).toBe(1)

    // Once the draft clears and retry backoff passes, typing holds the idle gate until the turn starts.
    activeFrame = claudeEmpty
    await vi.advanceTimersByTimeAsync(60_000)
    await notifier.tick()
    expect(typed).toEqual(['Resolve conflicts'])
    expect(pendingDeliveries).toBe(1)
    expect(WorkerIdle.of('idle', Date.now(), pendingDeliveries, Date.now())).toBe(false)

    // Before the turn starts, the idle gate stays held.
    await vi.advanceTimersByTimeAsync(10_000)
    await notifier.tick()
    expect(pendingDeliveries).toBe(1)
    expect(WorkerIdle.of('idle', Date.now(), pendingDeliveries, Date.now())).toBe(false)

    // Once the turn starts, the hold releases and idle reads true again.
    turnStarted = true
    await vi.advanceTimersByTimeAsync(10_000)
    await notifier.tick()
    expect(pendingDeliveries).toBe(0)
    expect(WorkerIdle.of('idle', Date.now(), pendingDeliveries, Date.now())).toBe(true)
  })
})
