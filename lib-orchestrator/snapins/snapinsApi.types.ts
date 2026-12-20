import type { VersioningMode } from '../git/git.types'
import type { AutomationState, SessionAgentId, SessionCreateOrigin, SessionCreateSpec, SessionCreated, SessionsOpResult,
  SessionsSnapshot, WorktreeResultDto, WorktreeResultsFilter } from '../sessionManager/sessionManagerApi.types'
import type { SvnResult } from '../svn/svn.types'
import type { CommitAction, CommitActionRunState } from '../versioning/commitActions'

export type AttemptPhase = 'pending' | 'working' | 'waiting' | 'blocked' | 'review' | 'completed' | 'ended'
export type DoneOutcome = 'closed' | 'published' | 'analysis' | 'blocked' | 'ready'
export type WaitingReason = 'user' | 'blocked' | 'deploy' | 'foreign-deploy'
export type PassMode = 'wc' | 'wt'
export type SnapinKindState = 'reconciling' | 'unavailable' | 'unconfigured' | 'paused' | 'running' | 'idle'
export type SnapinRefusalCode = 'unknown-kind' | 'unknown-action' | 'invalid-items' | 'kind-latched'
  | 'invalid-settings' | 'config-latched' | 'session-live' | 'no-session' | 'tab-unavailable' | 'stopping'
  | 'unknown-scope' | 'invalid-value' | 'refused' | 'no-attempt' | 'overlap' | 'not-a-file'
/** The ids of the file a snap-in attempt works and what became of them (`AttemptItemsRules` owns the rules). */
export interface AttemptItems {
  path: string
  set: string[]
  delivered: string[]
  applied: string[]
}
export type PlanAttemptPhase = 'starting' | 'working' | 'review' | 'kept' | 'finish-failed' | 'settled'
export type PlanAttemptResult = 'published' | 'partial' | 'not-committed' | 'discarded' | 'nothing' | 'never-started'
export type PlanAttemptAfterCommit = 'none' | 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export type PlanAttemptTicketClose = 'none' | 'pending' | 'done' | 'skipped' | 'failed'
export interface PlanAttemptDto {
  attemptId: string
  source: string
  sessionId: string | null
  title: string
  number: string | null
  label: string | null
  mode: PassMode
  phase: PlanAttemptPhase
  result: PlanAttemptResult | null
  blocked: string | null
  revisions: string[]
  mainUpdating: boolean
  items: { set: string[]; delivered: string[]; applied: string[] }
  afterCommit: PlanAttemptAfterCommit
  afterCommitDetail: string | null
  tickets: { ref: string; items: string[]; close: PlanAttemptTicketClose }[]
  trail: string | null
  detail: string | null
  createdAt: number
  settledAt: number | null
}
export type PlanWatchPhase = Extract<AttemptPhase, 'review' | 'waiting' | 'blocked'>
export interface PlanWatchDto {
  sessionId: string
  title: string | null
  text: string
  onPhases: PlanWatchPhase[]
  since: number
  pending: number
  expired: number
}
export interface PlanAttemptsAnswer {
  path: string
  watch: PlanWatchDto | null
  attempts: PlanAttemptDto[]
}
export interface PlanWatchRequest {
  path: string
  sessionId?: string
  text?: string
  onPhases?: PlanWatchPhase[]
  clear?: true
}
export interface PlanWatchAnswer {
  path: string
  watch: PlanWatchDto | null
  replaced: { sessionId: string; title: string | null } | null
}
export interface TicketAttemptActionDto {
  id: string
  kind: string
  title: string
  state: CommitActionRunState
  detail?: string
}
export interface TicketAttemptDto {
  attemptId: string
  sessionId: string | null
  title: string
  number: string | null
  mode: PassMode
  phase: PlanAttemptPhase
  attemptPhase: AttemptPhase
  result: PlanAttemptResult | null
  waiting: string | null
  blocked: string | null
  revisions: string[]
  mainUpdating: boolean
  actions: TicketAttemptActionDto[]
  trail: string | null
  detail: string | null
  createdAt: number
  settledAt: number | null
}
export interface TicketAttemptsAnswer {
  url: string
  ticket: string | null
  watch: PlanWatchDto | null
  attempts: TicketAttemptDto[]
}
export type SnapinResult<T> = { ok: true; value: T } | { ok: false; code: SnapinRefusalCode; detail: string }
/** A press is accepted, or the source asks the person for values first. */
export type SnapinPressed = { accepted: true } | { input: SnapinForm }

export interface SnapinView {
  kind: string
  scope?: string
  title: string
  state: SnapinKindState
  revision: number
  counts: Partial<Record<AttemptPhase | 'queued' | 'held', number>>
  sections: SnapinSection[]
}

export type SnapinTone = 'neutral' | 'active' | 'attention' | 'done' | 'error'
export interface SnapinText { text: string; tone?: SnapinTone }
export interface SnapinOption { value: string; label: string }
/** `bar` is 0..1; `press` makes the cell a button that presses its action with its item keys. */
export type SnapinCell = SnapinText & { bar?: number; chip?: true; tag?: true; press?: { actionId: string; itemKeys: string[] } }
export interface SnapinTableRow {
  key: string
  cells: Record<string, SnapinCell>
  selectable: boolean
  open?: SnapinAction
  actions: SnapinAction[]
}

export interface SnapinCardPicker { id: string; value: string; options: SnapinOption[]; actionId: string }
export interface SnapinCard {
  key: string
  index?: number
  title: string
  tone: SnapinTone
  badges: SnapinText[]
  members: SnapinText[]
  pickers: SnapinCardPicker[]
  lines: SnapinText[]
  actions: SnapinAction[]
}

export type SnapinSection =
  | { kind: 'notice'; tone: 'info' | 'warning' | 'error'; text: string; actions?: SnapinAction[] }
  | { kind: 'items'; groups: { title: string; mode?: PassMode; items: SnapinItemView[] }[]; actions: SnapinAction[] }
  | { kind: 'progress'; rows: { label: string; value: string }[]; title?: string; startedAt?: number; deadlineAt?: number; actions?: SnapinAction[] }
  | { kind: 'log'; lines: { at: number; level: 'info' | 'warn' | 'error'; text: string }[] }
  | { kind: 'header'; title: string; detail?: string; back?: SnapinAction; actions: SnapinAction[] }
  | { kind: 'choices'; id: string; label?: string; display: 'chips' | 'menu' | 'check'; actionId: string
      options: (SnapinOption & { count?: number; tone?: SnapinTone; selected: boolean })[] }
  | { kind: 'search'; actionId: string; value: string; placeholder: string }
  | { kind: 'stats'; cards: { label: string; value: string; tone?: SnapinTone }[] }
  | { kind: 'table'; title?: string; detail?: string; columns: { id: string; label: string; align: 'start' | 'end' }[]
      rows: SnapinTableRow[]; actions: SnapinAction[]; selectionLabel?: string; empty?: string; footnote?: string }
  /** Each action presses with the form's current values. */
  | { kind: 'form'; title: string; fields: SnapinFormField[]; actions: SnapinAction[] }
  | { kind: 'cards'; title?: string; cards: SnapinCard[]; footer?: { text: string; actions: SnapinAction[] } }

export interface SnapinItemView {
  key: string
  title: string
  state: string
  mode?: PassMode
  tone: 'neutral' | 'active' | 'attention' | 'done'
  hold?: string
  sessionId?: string
  selectable: boolean
  actions: SnapinAction[]
  /** The source scope the item belongs to; an unscoped view passes every item to the source. */
  scope?: string
  /** The newest attempt's phase, or the item's queue state; a source reads this, never `state`. */
  phase?: AttemptPhase | 'queued' | 'held' | 'ready'
  /** The first line of the newest attempt's outcome. */
  detail?: string
  attemptId?: string
  endedReason?: string
}

export interface SnapinAction {
  id: string
  label: string
  scope: 'kind' | 'item' | 'selection'
  tone: 'primary' | 'secondary' | 'danger'
  /** Opens another scope's tab or a Settings screen instead of pressing the action. */
  opens?: { scope: string | null; title: string } | { settings: string }
}

export type SnapinField =
  | { kind: 'number'; id: string; label: string; value: number; min: number; max: number }
  | { kind: 'text'; id: string; label: string; value: string }
  /** A row with its own `options` offers those instead of the field's. */
  | { kind: 'choicePerRow'; id: string; label: string; rows: { key: string; label: string; value: string; options?: SnapinOption[] }[];
      options: SnapinOption[] }
/** A field of a form section or a dialog; `note` is read-only text and sends no value. */
export type SnapinFormField = SnapinField
  | { kind: 'select'; id: string; label: string; value: string; options: SnapinOption[]; required?: true }
  /** `disabledUnless` names a toggle of the same form that must be on. */
  | { kind: 'toggle'; id: string; label: string; value: boolean; disabledUnless?: string }
  | { kind: 'checks'; id: string; label: string; options: SnapinOption[]; values: string[] }
  | { kind: 'tags'; id: string; label: string; values: string[] }
  | { kind: 'secret'; id: string; label: string; value: string }
  | { kind: 'note'; id: string; label: string; text: string; tone?: SnapinTone }
export type SnapinFormValue = string | number | boolean | string[] | Record<string, string>
/** A press answer that asks the person: Submit presses the same action again with the field values. */
export interface SnapinForm { title: string; fields: SnapinFormField[]; submit: string | null }

export type SnapinPressValue = string | Record<string, string | number | boolean | string[] | Record<string, string>>

export type SnapinKindValues = Record<string, number | string | Record<string, string>>
export interface SnapinsSettings {
  limit: number
  agents: SessionAgentId[]
  workerPrompts: Partial<Record<SessionAgentId, string>>
  kinds: Record<string, SnapinKindValues>
}
export interface SnapinsSettingsView {
  settings: SnapinsSettings
  kinds: { kind: string; title: string; fields: SnapinField[] }[]
}
export type SnapinsSettingsScope = { type: 'general' } | { type: 'kind'; kind: string }

export interface SnapinSessionsPort {
  snapshot(): SessionsSnapshot
  versioningMode(): VersioningMode
  openTerminal(sessionId: string): Promise<'ok' | 'missing-session' | { error: string }>
  createSession(spec: SessionCreateSpec, origin: SessionCreateOrigin): Promise<SessionsOpResult<SessionCreated>>
  worktreeResults(filter: WorktreeResultsFilter): Promise<SessionsOpResult<{ results: WorktreeResultDto[] }>>
  acknowledgeWorktreeResult(actionId: string): Promise<SessionsOpResult<{ actionId: string }>>
  /** Seeds the session's Finish review with commit actions, each checked (`LaunchSpec.finishActions`). */
  seedCommitActions(sessionId: string, actions: readonly CommitAction[]): Promise<SessionsOpResult<{ seeded: number }>>
}
export interface SnapinSvnPort {
  urlOf(dir: string): Promise<SvnResult<string>>
  listAtHead(url: string): Promise<SvnResult<string[]>>
  changedNames(dir: string): Promise<SvnResult<string[]>>
  /** The URLs mounted below `dir` through `svn:externals`. */
  externals(dir: string): Promise<SvnResult<string[]>>
}
export interface SnapinProjectsPort {
  projects(): Promise<{ categoryId: string; categoryPath: string; projectPath: string }[]>
}
export interface SnapinPresentationPort {
  setState(sessionId: string, state: AutomationState): Promise<'ok' | 'missing-session' | 'failed'>
  setNote(sessionId: string, note: string): Promise<'ok' | 'missing-session' | 'failed'>
}
