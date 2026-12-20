import type { AgentTaskSpec } from '../../agentTasks/agentTasksApi.types'
import type { CommitAction } from '../../versioning/commitActions'
import type { SessionAgentId, SessionColorName, SessionCreateSpec } from '../../sessionManager/sessionManagerApi.types'
import type { AttemptPhase, DoneOutcome, PassMode, SnapinAction, SnapinField, SnapinForm, SnapinItemView, SnapinKindValues, SnapinPressValue,
  SnapinProjectsPort, SnapinSection, SnapinSessionsPort, SnapinSvnPort, WaitingReason } from '../snapinsApi.types'

import type { AttemptItems } from '../snapinsApi.types'
export type { AttemptItems }
export interface AttemptRecord {
  attemptId: string
  itemKey: string
  title: string
  mode: PassMode
  projectDirectory: string
  agentId: SessionAgentId
  phase: AttemptPhase
  createdAt: number
  sessionId?: string
  createUndecided?: true
  startedAt?: number
  trail?: string
  readyObservedAt?: number
  goneObservedAt?: number
  outcome?: { kind: DoneOutcome; waiting?: WaitingReason; detail: string; note?: string; report?: string; at: number }
  appliedThrough: number
  attention?: 'start' | 'setup' | 'not-published' | 'worktree-kind'
  endedReason?: string
  endedAt?: number
  completedAt?: number
  completion?: { detail: string }
  resultsSettled?: boolean
  resultsCheckedAt?: number
  group: string
  leaseHeld: boolean
  leaseFrom?: string
  presentedPhase?: AttemptPhase
  presentationRetryAt?: number
  evidenceCheckedAt?: number
  items?: AttemptItems
}
export interface QueueEntry {
  itemKey: string
  addedAt: number
  startAnyway?: true
  priorAttemptId?: string
  inheritsLeaseFrom?: string
  setupAgreement?: { hash: string; commands: string[] }
  acknowledgeSetup?: string
}
export interface SnapinStateDocument {
  schemaVersion: 1
  kind: string
  paused: boolean
  queue: QueueEntry[]
  attempts: AttemptRecord[]
}
export interface PassBrief {
  schema: 1
  attemptId: string
  kind: string
  mode: PassMode
  projectDirectory: string
  priorAttemptId: string | null
  work: { kind: string } & Record<string, unknown>
}
export interface SnapinDefinition {
  kind: string
  title: string
  colour: SessionColorName
  menuOrder: number
  /** False: the source has no Tools menu entry and no tab; its sessions show in the sessions tree only. */
  inMenu?: false
  settings: {
    fields(values: SnapinKindValues, ctx: SnapinContext): Promise<SnapinField[]>
    validate(values: SnapinKindValues): string | null
  }
  list(ctx: SnapinContext, values: SnapinKindValues): Promise<{ ok: true; items: SnapinItem[] } | { ok: false; detail: string }>
  /** `{ hold }` refuses the item: it leaves the queue and stays held until the next listing. */
  launchSpec(ctx: SnapinContext, values: SnapinKindValues, item: SnapinItem, attemptId: string): Promise<LaunchSpec | { hold: string }>
  evidence(ctx: SnapinContext, attempt: AttemptRecord): Promise<{ published: true; detail: string } | { published: false } | { discarded: true } | { ended: string }>
  solveAllOrder(items: SnapinItem[]): SnapinItem[]
  /** Request time, outside the tick; changes only source-owned state. */
  press(ctx: SnapinContext, values: SnapinKindValues, request: SnapinPressRequest): Promise<SnapinPressAnswer>
  /** The source's own sections of one scope; the manager adds its notices and, unscoped, the log. */
  sections?(ctx: SnapinContext, values: SnapinKindValues, view: { scope: string | null; items: SnapinItemView[]; limit: number }): Promise<SnapinSection[]>
  shown?(ctx: SnapinContext, values: SnapinKindValues, scope: string | null): void
  stop?(): Promise<void>
}
export interface SnapinPressRequest {
  actionId: string
  scope: string | null
  itemKeys: string[]
  value?: SnapinPressValue
}
/** `enqueue` and `release` name listed item keys the manager queues for Solve or Release after a relist. */
export type SnapinPressAnswer =
  | { kind: 'done'; enqueue?: string[]; release?: string[] }
  | { kind: 'refused'; code: 'unknown-action' | 'invalid-items' | 'invalid-value' | 'refused'; detail: string }
  | { kind: 'input'; form: SnapinForm }
export interface SnapinItem {
  key: string
  title: string
  group: string
  mode: PassMode
  /** Empty only while held and nonselectable, before a project has been configured. */
  projectDirectory: string
  hold?: string
  selectable: boolean
  actions: SnapinAction[]
  payload: Record<string, string | number>
  /** The source scope whose view shows this item. */
  scope?: string
  /** Item keys that must have a completed attempt before admission grants this item. */
  after?: string[]
  /** The one session the WC busy check and admission skip for this item: the caller that asked for this WC start. */
  excludeSession?: string
}
export interface LaunchSpec {
  directory: SessionCreateSpec['directory']
  title: string
  number: string
  worktreeSlug?: string
  promptTemplate?: string
  work: PassBrief['work']
  /**
   * What the source asks of its worker beyond a terminal session (D19). A worker is a PTY session
   * built from an `AgentTaskSpec`, so the launch refuses each field a terminal cannot honor. `agent`
   * replaces the agent the admission chose, on that agent's default account.
   */
  task?: Partial<Pick<AgentTaskSpec, 'result' | 'tools' | 'questions' | 'policy' | 'input'>> & {
    agent?: Omit<AgentTaskSpec['agent'], 'accountId'>
  }
  /** The file the attempt works and its item ids, stored on the attempt; its session reports which it delivered. */
  items?: { path: string; set: string[] }
  /** Session record facts the source gives its worker at create. */
  session?: Pick<SessionCreateSpec, 'ticket' | 'source' | 'parent'>
  /**
   * Commit actions the worker's Finish review starts with, each checked: seeded once the session
   * exists. A proposal of the worker that names the same kind replaces the seeded one.
   */
  finishActions?: CommitAction[]
}
export interface SnapinContext {
  sessions: SnapinSessionsPort
  svn: SnapinSvnPort
  projects: SnapinProjectsPort
  log(text: string): void
  now(): number
  /** Recompose and push the view, also outside a tick. */
  changed(): void
  /** List again on the next tick, before its commands and outside the listing throttle. */
  invalidate(): void
  /** The kind's item views as the manager composes them now: phase, attempt and hold included. */
  items(): readonly SnapinItemView[]
  /**
   * Starts a listed item at once, outside admission: the attempt counts toward the limit but never
   * waits for it, and the source's own launch spec names its prompt and agent. Lists the kind first.
   */
  startNow(itemKey: string): Promise<StartNowAnswer>
  /** The attempt of any kind that holds one of `ids` of the file, or null (`AttemptItemsRules.holderOf`). */
  itemHolder?(path: string, ids: readonly string[]): { title: string; sessionId: string | null; ids: string[] } | null
  /** An unsettled attempt of the file carrying `number`, or null (`PlansSnapin.open` duplicate guard). */
  numberHolder?(path: string, number: string): { title: string; sessionId: string | null } | null
}
export type StartNowAnswer = { ok: true; attemptId: string; sessionId: string | null } | { ok: false; detail: string }
