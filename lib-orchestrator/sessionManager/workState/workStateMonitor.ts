import type {
  RuntimeInspectResult,
  RuntimeListResult,
  RuntimeRef,
  RuntimeSessionInfo,
  TerminalProjectionView,
} from '../../../app-host/app/wire/hostWire.js'
import type { HostCallResult } from '../../hostClient/hostClient.types'
import type { SessionRecordAgent } from '../records/sessionRecord.types'
import type { SessionActivity, SessionActivityDetail } from '../sessionManagerApi.types'
import type { AgentWorkFrame, AgentWorkHint, AgentWorkInspection } from './agentWorkInspector.types'
import { AgentWorkInspectorAntigravity } from './agentWorkInspectorAntigravity'
import { AgentWorkInspectorClaude } from './agentWorkInspectorClaude'
import { AgentWorkInspectorCodex } from './agentWorkInspectorCodex'
import { ScreenTail } from './screenTail'

/**
 * All the monitor needs of the Host client: it reads through the one connection the client already
 * holds and never opens another. `runtime.list` is not on it - the listing is handed in.
 */
export interface HostRuntimeReader {
  runtimeInspect(
    target: RuntimeRef,
    view?: TerminalProjectionView,
  ): Promise<HostCallResult<RuntimeInspectResult>>
}

/**
 * What runs inside one session now, as its task listing counted it: running sub-agents, background
 * shells that start a coding agent, those that start a dev instance, and every other running shell,
 * split into those started after the person's latest prompt (`awaitedCommands`) and older ones.
 */
export interface WorkStateChildren {
  agents: number
  agentShells: number
  servers: number
  awaitedCommands: number
  commands: number
}

export interface WorkStateMonitorDeps {
  client: HostRuntimeReader
  /** Null for a shell and for a runtime with no record: nothing classifies a plain terminal. */
  agentOf: (runtimeSessionId: string) => SessionRecordAgent['agentId'] | null
  /** Optional live hint from an agent's own status channel (e.g. Antigravity statusLine). */
  statusHintOf?: (
    runtimeSessionId: string,
    lastOutputAt: number | null,
    now: number,
  ) => Promise<AgentWorkInspection | null>
  /**
   * What runs inside the session, from its transcript; null when the listing cannot say. Absent: a
   * background footer is work, as before this port existed.
   */
  childrenOf?: (runtimeSessionId: string) => Promise<WorkStateChildren | null>
  onChanged: () => void
}

interface SessionWorkState {
  polledAt: number
  activity: SessionActivity
  activityDetail: SessionActivityDetail | null
  outputSeq: number
  /** When the output that last looked like work arrived. Its age is the whole settle rule. */
  workingEvidenceAt: number | null
  /**
   * What the last inspection actually saw. The activity is the answer; this is the reason for it,
   * and it is kept because a classifier that throws its evidence away can be wrong in silence - the
   * missed plan prompt of 2026-08-19 needed a scratchpad probe to see at all.
   */
  inspection: AgentWorkInspection
  /** The last children reading, kept beside the screen it was read for; null when none was needed or known. */
  children: WorkStateChildren | null
  childrenAt: number | null
}

/**
 * What each agent session is doing, read from the listings the session manager already fetches.
 *
 * **It holds no timer and asks for no listing of its own.** There is one poll of one Host in this
 * client, on the manager's cadence - 2 s while somebody is looking, 15 s while nobody is - and this
 * is handed each answer as it arrives. That is also why nothing happens while the Host is
 * unreachable: a listing that never came is not classified, and the last known activities stand.
 *
 * Two economies decide the rest. **The listing already carries `outputSeq`**, so noticing that a
 * session has produced nothing since the last look costs nothing at all; only a session whose output
 * moved is worth the `runtime.inspect` that renders its screen.
 *
 * The settle rule is the second. V1 ran a ladder of timers per session - fast idle, silence, tool
 * expiry, done - to decide when evidence had gone stale. Here the Host timestamps the output itself,
 * so the whole ladder is one sentence: **work is what the last 15 seconds of output looked like.** A
 * screen still showing a spinner over output that stopped a minute ago is a finished turn, and it
 * says so on the first look rather than after a timer of ours happens to fire. Waiting is not on
 * that clock at all - a permission prompt or a question menu is evidence in itself and holds until
 * the screen changes.
 *
 * **Background work has a companion sentence** *(2026-08-20)*: work is what the last 15 seconds of
 * output looked like, and background is what the current screen says right now. A Claude shell or
 * sub-agent, or a Codex background terminal, can print nothing for minutes after the foreground
 * turn ends. Ageing that by output would drop the row to idle with the work plainly listed on
 * screen. The sighting arms the clock instead, and the settle-due re-inspection re-sights it: one
 * `runtime.inspect` per 15 s per silent background session, and the row holds green until the status
 * goes.
 */
export class WorkStateMonitor {
  private static readonly silenceMillisecondsConst = 15_000
  /** A working screen reads its children at most this often; a background screen reads them every inspection. */
  private static readonly childrenMillisecondsConst = 3_000
  private static readonly noEvidenceConst: AgentWorkInspection = {
    hint: 'unknown',
    evidence: [],
  }

  private readonly states = new Map<string, SessionWorkState>()
  private pass: Promise<void> | null = null
  private stopped = false

  constructor(private readonly deps: WorkStateMonitorDeps) {}

  /**
   * One listing, classified. A listing that arrives while the previous pass is still rendering
   * screens is dropped rather than queued: the next poll is two seconds away and carries fresher
   * output sequences than anything queued behind an inspect would.
   */
  async observe(listing: RuntimeListResult): Promise<void> {
    if (this.stopped || this.pass !== null) return
    this.pass = this.classifyListing(listing).finally(() => { this.pass = null })
    return this.pass
  }

  /** Settles with the pass in flight, at once when none runs; its failure is its caller's. */
  async passed(): Promise<void> {
    await this.pass?.catch(() => undefined)
  }

  /**
   * One listing, classified by a pass of its own: it waits out every pass in flight instead of being
   * dropped, so a caller that needs a fresh reading gets one even when a poll started a pass between
   * its look and its listing (I38).
   */
  async observeOwn(listing: RuntimeListResult): Promise<void> {
    while (this.pass !== null) await this.passed()
    return this.observe(listing)
  }

  /**
   * Detach: what was learned is dropped and nothing is learned again. No runtime is touched.
   *
   * The flag is the whole of it. A pass is a chain of awaited `runtime.inspect` calls, so one is
   * usually still in flight when this is called: without the flag it would go on inspecting through
   * a client that is closing, refill the map that was just cleared, and report a change to a manager
   * that has already let go of this monitor.
   */
  stop(): void {
    this.stopped = true
    this.states.clear()
  }

  /** Null for a session this has never classified; the caller decides what that means. */
  polledAt(runtimeSessionId: string): number | null { return this.states.get(runtimeSessionId)?.polledAt ?? null }

  activity(runtimeSessionId: string): SessionActivity | null {
    return this.states.get(runtimeSessionId)?.activity ?? null
  }

  /** The optional surface distinction inside `working`; null remains compatible with older peers. */
  activityDetail(runtimeSessionId: string): SessionActivityDetail | null {
    return this.states.get(runtimeSessionId)?.activityDetail ?? null
  }

  compacting(runtimeSessionId: string): boolean {
    const state = this.states.get(runtimeSessionId)
    return state?.activity === 'working' && state.inspection.hint === 'compacting'
  }

  /**
   * Why that activity: the hint and the evidence of the last screen actually rendered. Null for a
   * session never classified. Read by the Debug tab through the session manager, and by nothing
   * that decides anything - a surface draws this, it does not reason from it.
   */
  inspection(runtimeSessionId: string): AgentWorkInspection | null {
    return this.states.get(runtimeSessionId)?.inspection ?? null
  }

  /** The children read for the last screen that needed them; null when none was needed or the listing could not say. */
  children(runtimeSessionId: string): WorkStateChildren | null {
    return this.states.get(runtimeSessionId)?.children ?? null
  }

  /**
   * One line for the status bar: the screen hint and its signals, the children reading and the
   * activity they gave. Draws, decides nothing.
   */
  debugOf(runtimeSessionId: string): string | null {
    const state = this.states.get(runtimeSessionId)
    if (state === undefined) return null
    const signals = [...new Set(state.inspection.evidence.map((item) => item.signal))].join(',')
    const children = state.children === null
      ? 'children ?'
      : `children agents=${state.children.agents} agentShells=${state.children.agentShells} servers=${state.children.servers} awaitedCommands=${state.children.awaitedCommands} commands=${state.children.commands}`
    const activity = state.activityDetail === null ? state.activity : `${state.activity}/${state.activityDetail}`
    return `screen ${state.inspection.hint}${signals === '' ? '' : ` [${signals}]`} · ${children} · ${activity}`
  }

  private async classifyListing(listing: RuntimeListResult): Promise<void> {
    const now = Date.now()
    const seen = new Set<string>()
    let changed = false
    for (const session of listing.sessions) {
      const agentId = this.deps.agentOf(session.runtimeSessionId)
      if (agentId === null || !session.alive) continue
      seen.add(session.runtimeSessionId)
      if (!this.needsInspection(session, now)) {
        const previous = this.states.get(session.runtimeSessionId)
        if (agentId === 'antigravity' && this.deps.statusHintOf !== undefined && previous !== undefined) {
          const status = await this.deps.statusHintOf(session.runtimeSessionId, session.lastOutputAt, now)
          if (this.stopped) return
          if (status !== null) {
            const next = AgentWorkInspectorAntigravity.isStatusLineInspection(previous.inspection)
              ? status
              : AgentWorkInspectorAntigravity.mergeStatusLine(previous.inspection, status)
            if (next.hint !== previous.inspection.hint) {
              const children = await this.childrenFor(session.runtimeSessionId, next.hint, now)
              if (this.stopped) return
              changed = this.apply(session, next, agentId, now, children) || changed
              continue
            }
          }
        }
        if (previous !== undefined) previous.polledAt = now
        continue
      }
      const inspection = await this.classify(listing.hostInstanceId, session, agentId, now)
      // Checked after every await: `stop` can land in any of these gaps, and what it means is that
      // nothing more is written and nobody is told.
      if (this.stopped) return
      const children = await this.childrenFor(session.runtimeSessionId, inspection.hint, now)
      if (this.stopped) return
      changed = this.apply(session, inspection, agentId, now, children) || changed
    }
    changed = this.forget(seen) || changed
    if (changed) this.deps.onChanged()
  }

  /**
   * The whole poll discipline. A session that has produced nothing since the last look shows the
   * same screen, so rendering it again would answer a question already answered - unless its work
   * has just gone quiet for long enough to settle, which is the one verdict that changes without any
   * new output.
   */
  private needsInspection(session: RuntimeSessionInfo, now: number): boolean {
    const state = this.states.get(session.runtimeSessionId)
    if (state === undefined) return true
    if (state.outputSeq !== session.outputSeq) return true
    return WorkStateMonitor.settleDue(state, now)
  }

  private static settleDue(state: SessionWorkState, now: number): boolean {
    return state.activity === 'working'
      && state.workingEvidenceAt !== null
      && now - state.workingEvidenceAt >= WorkStateMonitor.silenceMillisecondsConst
  }

  /**
   * Children matter only while the screen shows work: they decide whether a background footer is a
   * sub-agent the agent waits on or only shells it left running. A working screen reuses a reading
   * younger than three seconds; a background screen is inspected at most every 15 seconds anyway.
   */
  private async childrenFor(
    runtimeSessionId: string,
    hint: AgentWorkHint,
    now: number,
  ): Promise<{ value: WorkStateChildren | null; at: number | null }> {
    if (this.deps.childrenOf === undefined || (hint !== 'background' && hint !== 'working' && hint !== 'tool-use'))
      return { value: null, at: null }
    const previous = this.states.get(runtimeSessionId)
    if (hint !== 'background' && previous?.childrenAt != null
      && now - previous.childrenAt < WorkStateMonitor.childrenMillisecondsConst)
      return { value: previous.children, at: previous.childrenAt }
    return { value: await this.deps.childrenOf(runtimeSessionId), at: now }
  }

  private async classify(
    hostInstanceId: string,
    session: RuntimeSessionInfo,
    agentId: SessionRecordAgent['agentId'],
    now: number,
  ): Promise<AgentWorkInspection> {
    const inspected = await this.deps.client.runtimeInspect(
      {
        hostInstanceId,
        runtimeSessionId: session.runtimeSessionId,
        generation: session.generation,
      },
      // The three windows below, and not the half megabyte of ring and thousand rows of scrollback
      // they used to be found in. A Host too old to know the field answers with all of it, and this
      // reads the same three windows out of that.
      ScreenTail.viewConst,
    )
    // A refused call or a runtime with no projection yet is an absence of evidence, and that is
    // exactly what `unknown` says. The settle rule below still decides on the age of the output.
    const screen = !inspected.ok || inspected.value.projection === null
      ? WorkStateMonitor.noEvidenceConst
      : WorkStateMonitor.inspect(agentId, ScreenTail.frameOf(inspected.value.projection))
    if (agentId === 'antigravity' && this.deps.statusHintOf !== undefined) {
      const status = await this.deps.statusHintOf(session.runtimeSessionId, session.lastOutputAt, now)
      return AgentWorkInspectorAntigravity.mergeStatusLine(screen, status)
    }
    return screen
  }

  /**
   * `children` decide what a background footer means (2026-12-09): with no sub-agent, no agent shell
   * and no command started since the person's latest prompt running, the footer lists only shells
   * the agent left behind - a dev instance, an older helper - and the agent itself is idle. Any of
   * the three makes a working screen `background` too, because the agent waits on it: its CLI wakes
   * the agent when it ends. An unknown reading keeps the footer as work.
   */
  private apply(
    session: RuntimeSessionInfo,
    inspection: AgentWorkInspection,
    agentId: SessionRecordAgent['agentId'],
    now: number,
    children: { value: WorkStateChildren | null; at: number | null } = { value: null, at: null },
  ): boolean {
    const state: SessionWorkState = this.states.get(session.runtimeSessionId)
      ?? {
        polledAt: now,
        activity: 'unknown',
        activityDetail: null,
        outputSeq: session.outputSeq,
        workingEvidenceAt: null,
        inspection: WorkStateMonitor.noEvidenceConst,
        children: null,
        childrenAt: null,
      }
    const previousActivity = state.activity
    const previousDetail = state.activityDetail
    const previousCompacting = this.compacting(session.runtimeSessionId)
    const previousChildren = state.children
    state.polledAt = now
    state.inspection = inspection
    state.children = children.value
    state.childrenAt = children.at
    const waitsOnChild = children.value !== null
      && children.value.agents + children.value.agentShells + children.value.awaitedCommands > 0
    const leftShells = inspection.hint === 'background' && children.value !== null && !waitsOnChild
    const mapped = leftShells ? 'idle' : WorkStateMonitor.activityOf(inspection.hint)
    // A footer of left shells is no evidence of work; the clock a background sighting armed is dropped.
    if (leftShells) { if (state.activityDetail === 'background') state.workingEvidenceAt = null }
    // Claude can leave a dead busy row on screen, so its foreground evidence ages by output. Codex
    // replaces `Working` with its finished layout, so a currently sighted row is authoritative.
    // A running sub-agent, agent shell or awaited command is current work by itself, as a footer is.
    else if (inspection.hint === 'background' || inspection.hint === 'compacting' || (mapped === 'working' && waitsOnChild))
      state.workingEvidenceAt = now
    else if (mapped === 'working') {
      if (agentId === 'claude' || agentId === 'antigravity') state.workingEvidenceAt = session.lastOutputAt ?? now
      // Codex's spinner title is read from the ring, which can outlive the turn: it ages by output.
      else if (agentId === 'codex')
        state.workingEvidenceAt = inspection.evidence.every((item) => item.source === 'raw') ? session.lastOutputAt ?? now : now
      else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
    }
    else if (mapped === 'waiting') state.workingEvidenceAt = null
    state.activity = WorkStateMonitor.settle(
      mapped,
      state.workingEvidenceAt !== null
        && now - state.workingEvidenceAt < WorkStateMonitor.silenceMillisecondsConst,
      state.workingEvidenceAt !== null,
    )
    if (leftShells) state.activityDetail = null
    else if (inspection.hint === 'background') state.activityDetail = 'background'
    else if (mapped === 'working' && waitsOnChild && state.activity === 'working' && inspection.hint !== 'compacting')
      state.activityDetail = 'background'
    else if (mapped === 'working' || state.activity !== 'working') state.activityDetail = null
    state.outputSeq = session.outputSeq
    this.states.set(session.runtimeSessionId, state)
    return state.activity !== previousActivity || state.activityDetail !== previousDetail
      || this.compacting(session.runtimeSessionId) !== previousCompacting
      // Children feed `shellsRunning` and the debug line; a moved reading must reach the snapshot.
      || !WorkStateMonitor.sameChildren(state.children, previousChildren)
  }

  private static sameChildren(left: WorkStateChildren | null, right: WorkStateChildren | null): boolean {
    if (left === null || right === null) return left === right
    return left.agents === right.agents && left.agentShells === right.agentShells
      && left.servers === right.servers && left.awaitedCommands === right.awaitedCommands
      && left.commands === right.commands
  }

  /**
   * `fresh` is the age of the output the evidence was read from, not of the reading: a busy screen
   * over silent output has already finished. `seenWorking` is what separates a Codex session that
   * has worked and gone quiet - idle - from one nothing has ever recognised, which stays unknown
   * because Codex publishes no layout that means finished.
   */
  private static settle(mapped: SessionActivity, fresh: boolean, seenWorking: boolean): SessionActivity {
    if (mapped === 'working') return fresh ? 'working' : 'idle'
    else if (mapped === 'waiting') return 'waiting'
    else if (mapped === 'idle') return fresh ? 'working' : 'idle'
    else if (mapped === 'unknown') {
      if (fresh) return 'working'
      return seenWorking ? 'idle' : 'unknown'
    }
    else
      throw new Error(`Unknown session activity: ${JSON.stringify(mapped)}`)
  }

  /**
   * A tool line and a spinner are both work; a permission prompt and a menu are both a person. So
   * is a background status: the turn may be over, but work it started is not, and the person asked
   * for that to read as work rather than as finished.
   */
  private static activityOf(hint: AgentWorkHint): SessionActivity {
    if (hint === 'working') return 'working'
    else if (hint === 'compacting') return 'working'
    else if (hint === 'tool-use') return 'working'
    else if (hint === 'background') return 'working'
    else if (hint === 'blocked') return 'waiting'
    else if (hint === 'waiting') return 'waiting'
    else if (hint === 'idle') return 'idle'
    else if (hint === 'unknown') return 'unknown'
    else
      throw new Error(`Unknown work hint: ${JSON.stringify(hint)}`)
  }

  /**
   * The hint of one frame aged as `apply` ages it, for `SessionManager.terminalComposer`: a delivery
   * that decides on it must not take an idle agent for busy because its tail still holds Codex's
   * spinner title or its screen a dead Claude busy row. Such evidence reads `idle` once its output is
   * older than the silence window.
   */
  static agedHint(agentId: SessionRecordAgent['agentId'], frame: AgentWorkFrame, lastOutputAt: number | null, now: number): AgentWorkHint {
    const inspection = WorkStateMonitor.inspect(agentId, frame)
    if (inspection.hint === 'background' || inspection.hint === 'compacting' || WorkStateMonitor.activityOf(inspection.hint) !== 'working')
      return inspection.hint
    let ages: boolean
    if (agentId === 'claude' || agentId === 'antigravity') ages = true
    else if (agentId === 'codex') ages = inspection.evidence.every((item) => item.source === 'raw')
    else throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
    return ages && now - (lastOutputAt ?? now) >= WorkStateMonitor.silenceMillisecondsConst ? 'idle' : inspection.hint
  }

  /** Public for `SessionManager.terminalComposer`, which reads the hint off its own projection. */
  static inspect(agentId: SessionRecordAgent['agentId'], frame: AgentWorkFrame): AgentWorkInspection {
    if (agentId === 'claude') return AgentWorkInspectorClaude.inspect(frame)
    else if (agentId === 'codex') return AgentWorkInspectorCodex.inspect(frame)
    else if (agentId === 'antigravity') return AgentWorkInspectorAntigravity.inspect(frame)
    else
      throw new Error(`Unknown agent: ${JSON.stringify(agentId satisfies never)}`)
  }

  /** A runtime that died or was removed leaves nothing behind: its activity is not news any more. */
  private forget(seen: ReadonlySet<string>): boolean {
    let changed = false
    for (const runtimeSessionId of [...this.states.keys()]) {
      if (seen.has(runtimeSessionId)) continue
      this.states.delete(runtimeSessionId)
      changed = true
    }
    return changed
  }
}
