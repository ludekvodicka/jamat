import type { SvnFinishPhase, SvnFinishWorktreeResult, SvnLabelledRevision, SvnActionStage, SvnActionKind, SvnActionNeed, SvnConflictState, SvnConflictWireActor } from '../worktrees/worktreeContracts'
export type { SvnFinishPhase, SvnFinishWorktreeResult, SvnRevisionLabel, SvnLabelledRevision, SvnActionStage, SvnActionKind, SvnActionNeed, SvnConflictState, SvnConflictActor, SvnConflictWireActor } from '../worktrees/worktreeContracts'
import type { FinishStep, WorktreePhase, WorktreeLifecycle } from '../worktrees/worktreeState'
import type { CommitMessageSource, CommitMessageFinding, CommitMessageFindingInfo } from '../svn/svnCommitMessageCheck'
/**
 * The wire surface of the sessions subsystem, mirroring `projectManagerApi.types.ts`: it imports
 * nothing but its sibling wire-type file and the Host's own wire types, and never runtime code,
 * because the renderer's TypeScript program compiles it. A `node:` import or a sibling module here
 * stops the web build. The Host's types are safe to name for the same reason: `import type` is
 * erased, and `hostWire.ts` has no imports of its own to drag in behind it. The same argument admits
 * `agentWorkInspector.types.ts`, the data-only vocabulary of the work-state classifier, and
 * `svn/svn.types.ts`, whose conflict kinds, options and losses the conflict list names: no runtime
 * code, no imports of their own.
 */
import type { SvnConflictKind, SvnConflictLoss, SvnConflictOption, SvnLandingLeftover, SvnLandingPin, SvnLocalItem } from '../svn/svn.types'
import type { AgentWorkHint } from './workState/agentWorkInspector.types'
import type { SessionLimitRecoveryInfo } from '../limitRecovery/limitRecoveryApi.types'
import type {
  HostWsServerMsg,
  RuntimeChannel,
  RuntimeRef,
  RuntimeSessionInfo,
  WireVersion,
} from '../../app-host/app/wire/hostWire.js'
import type { ProjectBinding } from '../projectManager/projectManagerApi.types'

/**
 * Which agent a session runs. Named here rather than written out at each of its fifteen uses, the
 * way `RateAgentId`, `SessionModelAgentId`, `TerminalDetectorAgentId` and their siblings are named
 * in their own subsystems: a wire type of one subsystem never imports another's.
 */
export type SessionAgentId = 'claude' | 'codex' | 'antigravity'

/** The processor priority of agent sessions and script runs, and of everything they start. */
export type SessionProcessPriorityLevel = 'below-normal' | 'normal'

/** Why a session is linked under another session. Display only: nothing waits, wakes or stops by it. */
export type SessionParentKind = 'worktree' | 'ticket' | 'worker' | 'subsession'

export type SessionTicketStage = 'plan' | 'plan-coop' | 'implement'
/**
 * The tickets a ticket session works on, as the Tickets snap-in opened it: the tracker refs, the work
 * stage, the snap-in's group key and the plan the ticket's work spec names. `SessionTicketFacets` guards it.
 */
export interface SessionTicketFacet {
  tickets: { tracker: string; project: string; ticket: string }[]
  stage: SessionTicketStage
  group: string
  plan: { path: string; ticket: string } | null
}

export type SessionSourceKind = 'plan' | 'task'
/**
 * The plan or task file a source session works, as the plans source opened it: the absolute file path, the
 * part of a split plan it works (`T2`) or null, and the session that asked for a WC start while it works
 * in the same main copy, or null. `SessionSourceFacets` guards it.
 */
export interface SessionSourceFacet {
  kind: SessionSourceKind
  path: string
  label: string | null
  caller: string | null
}

/**
 * The timed schedule that launched this session: schedule id, run id and schedule display name.
 * `SessionTimedFacets` guards it.
 */
export interface SessionTimedFacet {
  scheduleId: string
  runId: string
  scheduleName: string
}

export interface SessionCreateSpec {
  account?: { agentId: SessionAgentId; accountId: string }
  /** Create a waiting worktree session whose commands are approved in Session actions. */
  deferSetupAgreement?: true
  kind: 'shell' | 'agent'
  directory:
    | { mode: 'project'; categoryId: string; projectPath: string; cwd?: string }
    | { mode: 'adHoc'; path: string }
    | { mode: 'default' }
  agent?: {
    agentId: SessionAgentId
    /** Sent to peers only with agents.accounts; absent uses the target's default account. */
    accountId?: string
    /** V1's cc / ccc / resume / resume-fork, named for what they do. */
    mode: 'new' | 'continue' | 'resume' | 'fork'
    /**
     * The conversation this launch is to run under. `resume` needs it, for either agent. Claude also
     * takes it on `new` and `fork`, both of which start a conversation that does not exist yet and
     * can be told its id in advance.
     *
     * **A Codex `new` or `fork` carrying it is refused as `invalid-spec`**: Codex names its own
     * conversations and reports the name afterwards, so an id supplied here would be stored unproven
     * and then trusted by every reopen and every transcript reader.
     */
    nativeSessionId?: string
    forkParentId?: string
    /**
     * What the agent is asked first, handed to it as a positional argument. It travels in the record
     * because a replayed create has to repeat the same command line, and the first PTY write cannot:
     * it would need an attach that does not exist, timed against a boot nobody is watching.
     */
    initialPrompt?: string
    /**
     * The model this session is to be FOUNDED on, overriding whatever the machine that runs it has
     * configured. Sent by the remote create screen and by `jamat-cli sessions create --model`; a
     * person creating on their own computer in the UI changes the setting instead.
     *
     * It travels only to a target that offered `agents.describe`. An older one validates this body
     * with exact keys and refuses the whole request over a key it does not know, so the capability
     * is the version marker of the feature rather than a hint. Absent means the target composes the
     * model from its own settings, exactly as it did before this field existed.
     */
    model?: string
    /**
     * The reasoning level this session is FOUNDED on, overriding the target's setting under the rule
     * `model` follows: the create launch only, never a reopen. Sent by `sessions create --effort`,
     * which checks it against the target's `agents.describe` first. A build older than this field
     * refuses the key (exact keys), so the refusal names it. Absent means the target's own setting.
     */
    effort?: string
  }
  /**
   * The worktree of the session's directory: in `checkpoints` mode inside an SVN working copy any
   * directory, which checks out its product group, else its catalog project, else itself, and the
   * session starts at its place below (`WorktreeOwner`); otherwise a catalog project only.
   *
   * `owner` (dormant, pp 7.3 only) names the directory an SVN worktree checks out instead: the
   * project or a directory below it, where the session starts. `removeWhenEnded` (dormant, pp 7.3
   * only) has an SVN worktree removed once the session's process ended and nothing is left in it; a
   * Git worktree ignores it and keeps its Finish. Register: `lib-orchestrator.md`, dormant code.
   *
   * `tag` is the caller's opaque word (`SessionLimits.worktreeTagShape`), echoed on every result of
   * the worktree. `notify` names a local session that gets `text` typed once into its empty composer
   * when a result is written. A build before 3.11 refuses both by name (exact keys).
   */
  worktree?: {
    slug: string
    baseRef?: string
    owner?: string
    removeWhenEnded?: true
    tag?: string
    notify?: { sessionId: string; text: string }
  }
  /**
   * Local only; wakes the target on end, a move into a named group, or entry into a bot state.
   * Version marker: sessions.notifies; `onStates` needs sessions.automation (a 3.23 build refuses it).
   */
  notify?: { sessionId: string; text: string; onGroups: string[]; onStates?: AutomationState[] }
  /**
   * The session that owns or started this one; may also be set, changed or cleared later through
   * `sessions.parent`. Local only; version marker `sessions.children` (`subsession` needs
   * `sessions.parent`). A build before 3.13 refuses the key (exact keys).
   */
  parent?: { sessionId: string; kind: SessionParentKind }
  title?: string
  /**
   * A reference id this session carries beside the project's allocated session number: `i34` for
   * issue 34, `U9` for a plan unit, `pr1200` for a pull request, or a compound wave/sub-unit id
   * such as `F1-9` or `F2-0B`. `SessionTitle.customNumberConst` is the shape: 1-3 letters + 1-6
   * digits, with an optional `-<1-2 digits>[0-2 letters]` sub-unit.
   *
   * Inside a counted catalog project (or its worktree), Jamat still allocates the next project
   * session number and places the reference id in the fork slot after it (`218-i34 - title`,
   * `148-F1-9 - title`, worktree `148-f1-9-slug`). Outside a catalog project (no counter), the
   * reference id stands alone (`i34 - title`, `F1-9 - title`).
   *
   * **Digits alone are refused here.** An allocated number is the answering computer's to hand out,
   * and a title claiming one is still judged against what that project has already issued; this
   * field is for the external reference token the counter will never produce.
   */
  number?: string
  /**
   * The colour this session is BORN with, as a name from the closed set `SessionColors` keeps.
   *
   * Here rather than through a second call, because the caller that wants one is a scheduler: it
   * creates a wave of sessions beside the person's own, and a colour set afterwards means every
   * worker appears uncoloured first and costs a second round trip to repaint. What the colour is
   * FOR is exactly that - telling automatic work from a person's at a glance in the tree - so a
   * session that flashes uncoloured has already failed at it once.
   *
   * The create body is validated with exact keys, so a target that predates this field refuses the
   * whole request as `invalid-request` rather than ignoring the colour. A caller that may be talking
   * to an older computer therefore omits it, exactly as it does for `agent.model`.
   */
  color?: SessionColorName
  /**
   * The bot state this session is born with, so a scheduler's worker never shows without its chip.
   * An older target refuses the whole create (exact keys); the CLI checks the capability first.
   */
  automationState?: AutomationState
  /**
   * The ticket facet this session is born with. An older target refuses the whole create (exact keys),
   * so a caller that may talk to one checks the capability first.
   */
  ticket?: SessionTicketFacet
  /** The plan or task source this session is born with; refused by an older target like the ticket facet. */
  source?: SessionSourceFacet
  /** The timed schedule that launched this session; used for overlap checks and opening the schedule in UI. */
  timedSession?: SessionTimedFacet
  /**
   * Which flow composed this session, if one did. Opaque here on purpose: the library stores it and
   * never branches on it, so a new flow is a change to the renderer's catalog and to nothing else.
   */
  flowId?: string
  /**
   * The hash of the commands the person was shown and agreed to run. It covers every command the
   * project's `.worktree.json` authors - `setup` and both `scripts` phases - not only the setup the
   * name says. Present only on the second attempt, after a create came back `setup-not-acknowledged`
   * carrying that hash: the first attempt is what asks the question, this is the answer travelling
   * back with it.
   */
  acknowledgeSetup?: string
}

/** Facts of the control request that created a session, never of its spec, so a caller cannot write them. */
export interface SessionCreateOrigin {
  callerOperationId: string
}

export interface SessionHistoryOpenSpec {
  directory: Extract<SessionCreateSpec['directory'], { mode: 'project' }>
  agentId: SessionAgentId
  nativeSessionId: string
  /** The provider's own display name, used only when no V3 record exists yet. */
  providerName: string
  /** Claude's provider can prove a live process; Codex activity is recovered from V3 records. */
  providerActive: boolean
  /** Absent keeps the launcher's automatic resume/fork choice. */
  action?: 'rerun' | 'fork'
}

/** The local half of one provider-history row, joined by agent and native conversation id. */
export interface SessionHistoryReference {
  sessionId: string
  agentId: SessionAgentId
  nativeSessionId: string
  title: string
  titleParts: SessionTitleParts
  life: SessionInfo['life']
  /** When this record's runtime ended, null while it runs or where no ending was ever recorded. */
  endedAt: number | null
}

/** `starting` is hostControl's overlay while a launch is in flight, not a transport fact. */
export type HostPresence = 'running' | 'starting' | 'unreachable'

export interface HostStatusInfo {
  presence: HostPresence
  hostVersion: string | null
  hostInstanceId: string | null
  liveCount: number
  workingAgents?: string[]
  lastStartError: string | null
  /**
   * The Host's memory as the Host item's tooltip says it. Absent from an older peer, null before the
   * first reading of the current Host. It moves only when a new reading arrives, never per poll.
   */
  memory?: HostMemoryReading | null
}

/** Every word is composed by `HostMemoryReadings`; a surface draws the lines and marks the warning. */
export interface HostMemoryReading {
  lines: string[]
  /** Null, or the short reason the growth looks like a leak. */
  warning: string | null
  /** What the item's own text gains while `warning` is set, so the warning is visible without hovering. */
  suffix: string | null
}

export type SessionActivity = 'working' | 'waiting' | 'idle' | 'unknown'

/**
 * A more precise shape of an activity without widening the mandatory activity wire. An older peer
 * ignores this optional field and still reads background work as `working`; a current surface can
 * distinguish it without making yesterday's strict activity validator reject the whole snapshot.
 */
export type SessionActivityDetail = 'background'

/**
 * What colour a session was given, as a NAME. The values behind these names are the renderer's and
 * live in its tokens file alone, which is what lets a surface theme them and what keeps this library
 * out of the business of knowing what `red` looks like. The twelve are the names the window palette
 * already uses, so this tree has one colour vocabulary rather than two.
 *
 * Absent means None. There is no `'none'` member on purpose: a session without a colour has no
 * colour, and a name for that would be a second way to say the same thing.
 */
/**
 * A bot's own state of its session, drawn as a chip in the row (`auto`, `wait`, `block`, `done`).
 * Written by automation through `sessions.automation`; it never moves the session or its colour.
 */
export type AutomationState = 'working' | 'waiting' | 'blocked' | 'completed'

export type SessionColorName =
  | 'red' | 'orange' | 'amber' | 'green' | 'teal' | 'cyan'
  | 'sky' | 'blue' | 'indigo' | 'violet' | 'magenta' | 'rose'

/**
 * Which section of the sessions tree a session was put in BY HAND, as the id of one of the groups
 * that computer has.
 *
 * It was a union of six names until 2026-09-22, when the sections became something a person adds to,
 * renames and reorders in the settings window. A union cannot survive that: the list is now a value
 * in the client's config, and a type that only the six seeded names satisfied would refuse the
 * section the tree beside it is drawing. So what travels is an id, and what an id may LOOK like is
 * `SessionGroups`, which every package can answer alike; whether one EXISTS is a question only the
 * client holding the list can answer, and it answers it by refusing the write.
 *
 * Two ids are structural and always present. `'none'` is the absence of a group, which is itself a
 * choice - a session put back into Sessions on purpose outranks what its project says - and
 * `'pinned'` is what the older pin-only surfaces write. Both can be MOVED, which is how a person
 * decides where the other sections sit around Sessions; neither can be removed or renamed.
 *
 * The ORDER is not here either. That is what a person sees and now edits, and it belongs with the
 * list itself, in the config section the client owns.
 */
export type SessionGroup = string

/**
 * What may sensibly be done to a session right now, decided here rather than by whoever draws the
 * button. The rules are all in the record - whether the conversation has an id, what the life is,
 * what other flow is holding it - and a surface that re-derived them would be a second copy of this
 * library's refusals, drifting from the first the day one of them changes.
 *
 * `compact` is in the list although this library does not perform it: typing a slash command into a
 * terminal is keystrokes, and the client owns those. What is asked here is only whether the session
 * is one where compacting means anything, which is a question about the record.
 *
 * The last four are the sessions tree's own row actions, and they are HERE since 2026-08-24. The
 * row decided them itself until then, from four fields of `SessionInfo`, and had already drifted
 * twice: it drew Rerun for sessions that answered `cannot be reopened`, and it drew Discard
 * worktree while a resolver was still standing in that directory - a second session whose life the
 * primary record says nothing about. A button whose only answer is a refusal is worse than no
 * button, which is the rule the row's own comment states and could not keep.
 */
/**
 * What a rename left for the caller to do, answered by the library rather than re-derived by
 * whoever drew the field.
 *
 * One behaviour - the agent behind a session should learn its new name - was split down the
 * middle by agent: Claude's half wrote the transcript here, and Codex's half was a condition and
 * a command string in the details overlay. A third agent, or a change to when Codex will take
 * the command, had to be made in both, and nothing joined them - the two files are never
 * compiled as one statement.
 *
 * `notifyAgent` is the same shape as `compact` in `SessionOperation`: typing into a terminal is
 * keystrokes and the client owns those, but WHETHER there is anything to type, and what, is a
 * question about the record.
 */
export interface SessionDetailsSaved {
  /** True only where the update carried a name and that name moved the title. */
  titleChanged: boolean
  /** Text to type into this session's terminal, or null where there is nothing to tell. */
  notifyAgent: { text: string } | null
}

export type SessionOperation =
  | 'fork'
  | 'newBeside'
  | 'restart'
  | 'compact'
  | 'finalize'
  | 'remove'
  /** Remove, and erase what this machine keeps of the agent's conversation; local only. */
  | 'erase'
  | 'discardWorktree'
  | 'retrySetup'
  /** A landed row: update the main copy that lacks the revisions its worktree committed. */
  | 'updateMain'

export interface SessionMergeInfo {
  phase: 'base-merging' | 'resolving' | 'main-merging' | 'tearing-down'
  /** The session resolving the conflicts, which the tree nests under the one being merged. */
  resolveSessionId?: string
  /** The last failure, if there was one. The phase stays: Merge again continues from the disk. */
  failure?: string
  startedAt: number
}

export type SessionWorktreeKind = 'svn' | 'git'

/** A directory a worktree can be cut from: a catalog project, or a folder somebody picked. */
export type SessionWorktreeDirectory = Extract<SessionCreateSpec['directory'], { mode: 'project' | 'adHoc' }>

/** SVN owner start facts shown in the create preview before any checkout starts (WS-CRT-16, WS-CRT-17). */
export interface SessionWorktreePreviewStart {
  revision: number
  uncommitted: string[]
  uncommittedMore: number
  checkoutBytes: number | null
}

/**
 * Where a worktree of a directory would stand, answered before any create by the rules the create
 * applies (`sessions.worktreePreview`). Nothing is reserved and no number is taken.
 */
export interface SessionWorktreePreview {
  kind: SessionWorktreeKind
  /** The directory whose `.worktrees` holds the folder. */
  ownerDir: string
  /** What owns it: a product group, a catalog project, or the directory itself. */
  owner: 'product' | 'project' | 'directory'
  /** The number the session would take; null where nothing counts it or the counter cannot answer. */
  token: string | null
  /** SVN only: where the checkout starts, which uncommitted files stay in the main copy, and size. */
  start?: SessionWorktreePreviewStart
}

/** What Finish offers for a worktree, composed by the library; a surface never derives it from the kind. */
export type SessionFinishChoice = 'commit' | 'merge' | 'keep' | 'discard' | 'remove'
export type { FinishEnding } from '../worktrees/worktreeExecution'

/** Why Jamat listed a process as holding a worktree during a blocked removal. */
export type WorktreeHolderReason = 'executable' | 'command-line' | 'restart-manager'

/** One process to stop on the person's click, bound to its birth time so a reused PID is skipped. */
export interface WorktreeHolderTarget {
  pid: number
  startedAt: number
}

/** One process matched as holding a worktree during a blocked removal. */
export interface WorktreeHolderInfo {
  pid: number
  name: string
  startedAt: number | null
  reasons: readonly WorktreeHolderReason[]
}

/** One press of Finish on a worktree: the choice, what the person agreed to, and where it came from. */
export interface SessionFinishPress {
  refreshPreparation?: true
  confirmEnvironment?: true
  repositories?: import('../worktrees/worktreeState').WorktreeRepositoryReview[]
  reviewCorrection?: true
  overrideChecks?: true
  reviewVersion?: number
  identity?: import('../versioning/versioningDraftIdentity').VersioningDraftIdentity
  messageSource?: CommitMessageSource
  acknowledgedFindings?: CommitMessageFinding[]
  choice: SessionFinishChoice
  selection?: string[]
  message?: string
  /** Source-owned fingerprints from the human review, never accepted by the generic control wire. */
  reviewed?: Readonly<Record<string, string>>
  /** The hash of the command agreement the press answers. */
  acknowledgeSetup?: string
  /** The person finishes a session that is still working. */
  confirmWorking?: true
  /** Blocked removal only (local window click): stop exactly these PIDs with a birth check before retrying. */
  stopHolders?: readonly WorktreeHolderTarget[]
  /** An approved non-empty selection only: how Finish ends after publication (`remove` | `keep` | `continue`). */
  ending?: import('../worktrees/worktreeExecution').FinishEnding
  /** Older peers only: maps to `ending: 'keep'`. */
  keepWorktree?: true
  /** Commit on a conflict wait only: start the merger for what is left (Resolve with agent). */
  agent?: true
  /** Discard by an agent only: why it asks the person to discard a worktree with changes. */
  reason?: string
  /** `remove` only: the exact unpublished path list the confirm showed; another list refuses (D18). */
  confirmUnpublished?: readonly string[]
  /** `commit` only: runs journaled `svn cleanup` on the worktree root (never a main copy) before retrying (D33). */
  repairLock?: true
  /** `commit` only: extends the active step/agent time limit by one period (`Keep waiting`, D20). */
  keepWaiting?: true
  /** `commit` only: stops the step/agent at its limit (`Stop <step>`, D20). */
  stopStep?: import('../worktrees/worktreeFinish').WorktreeLimitedRole
  /** `commit` only: saves and reverts edits in the named pinned external mount without moving its pin (D29). */
  dropExternalEdits?: string
  requestedBy: 'window' | 'cli' | 'peer'
}

export type SvnFinishResult = 'committed' | 'partial' | 'not-committed' | 'out-of-date'
  | 'updated' | 'conflict' | 'nothing' | 'failed' | 'interrupted'

export type SvnFinishMainResult = 'none' | 'updated' | `merged:${number}` | `conflict:${number}` | 'failed'

/** A count of one step's work; `total` is null while it is not known yet (a count still running). */
export interface SessionStepProgress {
  done: number
  total: number | null
}

/**
 * What this client does for a session now, in the library's words: a client step of an SVN action,
 * the removal after the session's end, or the last output line of a running scripted run. Present
 * only while that work runs, so an idle snapshot never moves for it.
 */
export interface SessionStepInfo {
  /** "Reading what the update brought in", "Removing the worktree", or a run's last output line. */
  text: string
  /** The exact work: "svn log -v --xml -r4513:HEAD", "12,000 of 48,000 files"; null when `text` says it all. */
  detail: string | null
  progress: SessionStepProgress | null
  /** When this text began, for the seconds the row counts; null where elapsed time means nothing. */
  startedAt: number | null
}

/** The full stage of an SVN action; `SessionWorktreeInfo.finish.phase` keeps the four legacy words for older peers. */
export interface SessionSvnActionInfo {
  title?: string
  kind: SvnActionKind
  stage: SvnActionStage
  /** The reason a person must act, or null while it runs. */
  needs: string | null
  needsKind: SvnActionNeed | null
  /** The review open now: its place among the roots to review, from 1. */
  review: { index: number; count: number; scopeRoot: string } | null
  /** "3 conflicts need you"; moves only when the set is read again or an entry settles. Absent from older peers. */
  summary?: string | null
  /** Every open entry of the conflict set first, then settled ones up to 50 entries; `sessions conflicts` answers them all. */
  conflicts?: { entries: SessionSvnConflictInfo[]; more: number } | null
  /** The merger's brief of the set, an absolute path, while the set is open and a brief was written. */
  mergeBrief?: string | null
  /** The merger run while the action is `merging`; its tab is where the person talks to it. */
  mergerRunId?: string | null
}

/** The full conflict list of an SVN action, as `sessions.conflicts` answers it. */
export interface SessionConflictList {
  /** The session whose action it is: a run's parent when a run asked. */
  sessionId: string
  actionId: string
  stage: SvnActionStage
  summary: string
  /** Every entry the record keeps, at most 200; `more` counts what the next read takes from svn. */
  entries: SessionSvnConflictInfo[]
  more: number
}

/**
 * One option on one conflicted path of a waiting Finish. `confirm` is the person's confirmation of a
 * loss of incoming work, which only a window press carries.
 */
export interface SvnConflictResolveRequest {
  path: string
  /** Which conflict of the path: needed only where it holds a text and a property conflict that are both open. */
  kind?: SvnConflictKind
  /** Conflict occurrence UUID (WS-CNF-08, #67): refuses stale confirmations when a later occurrence replaced the path. */
  occurrenceId?: string
  option: SvnConflictOption
  confirm: boolean
  requestedBy: 'window' | 'cli' | 'peer'
}

/** How a path ended up after `sessions.resolveConflict`, and how many paths are still open. */
export interface SessionConflictResolved {
  /** The session whose action it is: a run's parent when a run asked. */
  sessionId: string
  path: string
  /** Which conflict kind of the path was settled (WS-CNF-03, T-85). */
  kind?: SvnConflictKind
  state: SvnConflictState
  left: number
}

/**
 * Person's delegation of one conflicted path to the session's agent (Let agent decide). Only a local
 * window press may grant it; once granted, the worker or merger may settle the path with any admitted option.
 */
export interface SvnConflictDelegateRequest {
  path: string
  kind?: SvnConflictKind
  requestedBy: 'window' | 'cli' | 'peer'
}

/** Which agent received a delegated conflict after `sessions.delegateConflict`. */
export interface SessionConflictDelegated {
  sessionId: string
  path: string
  delegatedTo: 'worker' | 'merger'
}

export interface SvnWaitHelperReportRequest {
  helperSessionId: string
  actionId: string
  waitAt: number
  cause: string
  changed: string
  nextPress: string
  avoidance: string
}

export interface SvnWaitHelperReportResult {
  sessionId: string
  repeated: boolean
  phase: 'active' | 'finishing' | 'waiting' | 'landed' | 'kept' | 'removed'
  step?: string
  wait?: { kind: string; reason: string; at: number }
}

/**
 * One option for several conflicted paths in one call (`sessions.resolveConflicts`): the listed
 * paths, or `all` open paths no Jamat rule covers. Every path is checked before the first is settled.
 */
export interface SvnConflictsResolveRequest {
  paths: readonly string[] | 'all'
  /** Applies to every listed path; `all` takes each entry's own kind. */
  kind?: SvnConflictKind
  option: SvnConflictOption
  /** The person's confirmation of losing incoming work, for every listed path; only a window press carries it (D15). */
  confirm?: boolean
  requestedBy: 'window' | 'cli' | 'peer'
}

/** The paths one `sessions.resolveConflicts` call settled, in order, and how many are still open. */
export interface SessionConflictsResolved {
  sessionId: string
  settled: { path: string; kind: SvnConflictKind; state: SvnConflictState }[]
  left: number
}

export interface SessionSvnConflictOptionInfo {
  id: SvnConflictOption
  /** "Keep both", composed by the library. */
  label: string
  /** "restores the files r421 added and keeps the session's files beside them" */
  note: string
  loses: SvnConflictLoss
}

export interface SessionSvnConflictInfo {
  /** Conflict occurrence UUID when recorded on the entry (WS-CNF-08, #67). */
  occurrenceId?: string
  /** Worktree-relative with '/'. */
  path: string
  kind: SvnConflictKind
  state: SvnConflictState
  /** "Your session added this folder with 2 files; r421 added it with 3 files." */
  description: string
  by: SvnConflictWireActor | null
  /** "fixed by the worker: Keep mine", "Jamat's rule applies Keep both"; absent from an older peer and while nobody chose. */
  settled?: string
  saved: string | null
  options: SessionSvnConflictOptionInfo[]
}

/**
 * A press of a main-copy Finish: commit through the session's agent and close or go on, close without
 * a commit, leave it, or, while the commit runs, `check` the changes again now.
 */
export type SessionMainFinishChoice = 'commit-close' | 'commit-continue' | 'commit-explicit' | 'close' | 'cancel' | 'check'

/**
 * What a main-copy Finish did: `stopped` the session, `choose` waits in Session actions, `sent` the
 * command and the session works on, `committing` waits for the commit turn, `cancelled` left it.
 */
export type SessionMainFinishOutcome = 'stopped' | 'choose' | 'sent' | 'committing' | 'cancelled'

/** Which chain of a session a workflow shows. */
export type SessionWorkflowKind = 'before' | 'finish' | 'discard' | 'update-main' | 'git-finish' | 'script' | 'main-finish'

export type SessionWorkflowStepState = 'pending' | 'running' | 'done' | 'failed' | 'waits' | 'skipped'

/** What a click on a step opens. */
export type SessionWorkflowTarget =
  /** The run's live output while it runs, else its saved log. */
  | { kind: 'run'; runId: string }
  /** An agent run's own tab. */
  | { kind: 'agent'; runId: string }
  /** The review run's tab, which holds the commit split. */
  | { kind: 'commit'; runId: string }
  /** The conflict list the pane draws inside this step. */
  | { kind: 'conflicts' }
  | { kind: 'none' }

/** A press a workflow admits now; each surface maps it onto an operation. */
export type SessionWorkflowActionId = 'refresh-preparation' | 'prepare-worktree' | 'confirm-environment' | 'review-correction' | 'override-checks' | 'finish-again' | 'stop-holders' | 'keep' | 'discard' | 'retry-setup' | 'stop-agent' | 'open-in-vscode'
  | 'resolve-with-agent' | 'open-merger' | 'solve-with-agent' | 'agree-setup' | 'cancel-setup' | 'update-main' | 'later' | 'remove-row' | 'back-to-work' | 'confirm-stopped' | 'stop-run' | 'remove-run'
  | 'confirm-busy' | 'resume-worker' | 'commit-close' | 'commit-continue' | 'commit-explicit' | 'close-session' | 'cancel-finish' | 'check-finish'
  | 'continue-main' | 'start-linked-session'
  | 'open-folder' | 'open-worker' | 'resolve-in-editor' | 'review-publish' | 'show-saved-copies' | 'reload-review'
  | 'acknowledge-checks' | 'remove-worktree' | 'repair-and-retry' | 'keep-waiting' | 'stop-step'
  | 'leave-out-of-backups' | 'restore-backup' | 'accept-landed'
  | 'delete-leftover' | 'close-landed' | 'open-review-readonly' | 'drop-external-edits'

export interface SessionWorkflowStep {
  /** Stable within the workflow: `1:updating`, `1:check:lint`, `2:review:lib`. */
  key: string
  /** "svn update", "Check lint", "Review (lib)" */
  title: string
  /** One line: "svn update t1", "the check failed", "committed r4". Empty where the title says it all. */
  detail: string
  state: SessionWorkflowStepState
  startedAt: number | null
  endedAt: number | null
  target: SessionWorkflowTarget
  body?: SessionWorkflowBody
}

export type SessionWorkflowBody =
  /** `liveUnknown`: the Host cannot be reached, so no session is named live (`SessionLiveState`). */
  | { kind: 'sessions'; sessions: readonly SessionLiveBrief[]; liveUnknown?: true }
  | { kind: 'commit'; vcs: 'svn' | 'git'; scopeRoot: string; repositories?: import('../worktrees/worktreeState').WorktreeRepositoryReview[]
    /** Each repository takes its own labelled message, even a lone one: a mount, or the rest after another repository published. */
    separateMessages?: true; marked?: string[]; messageCheck?: { message: string; source: CommitMessageSource; findings: CommitMessageFindingInfo[] }
    /** Jamat asked the live worker for this review's commit message (`message:<actionId>` handoff). Absent from older sources. */
    messageRequest?: { at: number; text: string }
    /** Why no agent commit message proposal arrived (WS-REV-03, M3-8). Absent from older sources. */
    proposalReason?: string
    /** Attribution of worktree-relative `/` paths touched by a Finish helper or conflict merger (WS-CHK-06, V12). */
    changedBy?: Record<string, 'helper' | 'merger'>
    /** Words for a selection that leaves files unchecked: the label of the commit press and the note under the list (D14). */
    partial?: { label: string; note: string }
    /** Finish review draft identity (D15, V10). Absent from older sources. */
    identity?: import('../versioning/versioningDraftIdentity').VersioningDraftIdentity }
  | { kind: 'commands'; commands: readonly string[] }
  /** The changed files a main-copy Finish asks about; `more` were found beyond the list. `uncertainPaths` are matched only by shell command/time heuristics. */
  | { kind: 'files'; paths: readonly string[]; more: number; uncertainPaths?: readonly string[]; uncertainMore?: number }
  | { kind: 'log'; runId: string }
  | { kind: 'conflicts'; summary?: string; conflicts?: { entries: SessionSvnConflictInfo[]; more: number }; mergeBrief?: string | null;
    /** Who settles the open conflicts; absent from older sources, which meant the person. */
    owner?: 'person' | 'worker'; readOnly?: true }
  /** Programs detected holding the worktree during a blocked removal, shown above Stop these programs and try again. */
  | { kind: 'holders'; processes: readonly WorktreeHolderInfo[] }

export interface SessionWorkflowRound {
  /** "Finish", then "Update 2", "Update 3" for each update after one that ran through; the targets of one sync share a round. */
  title: string
  steps: SessionWorkflowStep[]
}

export interface SessionWorkflowCommand {
  operation: 'sessions.retrySetup' | 'sessions.discardWorktree' | 'sessions.finishWorktree' | 'sessions.updateMain' | 'sessions.restoreBackup' | 'sessions.acceptLanded' | 'sessions.deleteLeftover' | 'sessions.solveWithAgent' | 'sessions.backToWork' | 'sessions.finalize'
    | 'sessions.remove' | 'sessions.reopen' | 'sessions.finishMain' | 'sessions.retryContinuation' | 'sessions.startLinkedContinuation'
  sessionId?: string
  body: { choice?: 'commit' | 'keep' | 'discard' | 'remove'; agent?: true; reviewCorrection?: true; overrideChecks?: true; refreshPreparation?: true; confirmEnvironment?: true; confirmWorking?: true; repairLock?: true; keepWaiting?: true; deferQueued?: true; excludeFromBackups?: string; actionId?: string; path?: string; confirm?: readonly string[]; stopStep?: import('../worktrees/worktreeFinish').WorktreeLimitedRole; stopHolders?: readonly WorktreeHolderTarget[]; confirmUnpublished?: readonly string[]; dropExternalEdits?: string; acknowledgeSetup?: string; confirmLive?: readonly string[]; expect?: 'stop'; confirmStoppedRunId?: string; mainChoice?: SessionMainFinishChoice }
}

export interface SessionWorkflowAction {
  command?: SessionWorkflowCommand
  overrideChecks?: true
  /** `finish-again` only: sync although the worker has not gone idle. */
  confirmWorking?: true
  /** `stop-holders` only: the exact listed PIDs and birth times to stop before retrying removal. */
  stopHolders?: readonly WorktreeHolderTarget[]
  /** `remove-worktree` only: the exact unpublished paths shown to the person before removal (D18). */
  confirmUnpublished?: readonly string[]
  /** `drop-external-edits` only: the pinned external mount whose edits are saved and reverted (D29). */
  external?: string
  id: SessionWorkflowActionId
  label: string
  primary: boolean
  /** `stop-agent`, `stop-run`, `remove-run`, `stop-step` and `open-merger` only: the run the press stops, removes or opens. */
  runId?: string
  /** `keep-waiting` and `stop-step` only: the limited step or agent role (D20). */
  role?: import('../worktrees/worktreeFinish').WorktreeLimitedRole
  acknowledgeSetup?: string
  /** The exact live-session list displayed with Update, including an empty list. */
  confirmLive?: readonly string[]
  requiresCommit?: true
  /** `requiresCommit` only: the approval publishes with this ending (`SessionFinishPress.ending`). */
  ending?: import('../worktrees/worktreeExecution').FinishEnding
  /** Older peers only: maps to `ending: 'keep'`. */
  keepWorktree?: true
  confirm?: string
  /** `step`: the press belongs to the step that waits or runs now, and is drawn under it; absent: under the whole workflow. */
  place?: 'step'
  /** `later` only: the line the step's presses fold into after the press; the step still waits. */
  deferred?: string
  /** `later` on a queued UPDATE: sends `sessions.updateMain { deferQueued: true }` to leave the queue (D21). */
  deferQueued?: true
  /** `leave-out-of-backups` only: path pattern to append to `worktrees.backupExcludes` before retrying UPDATE (D22). */
  pattern?: string
  /** `restore-backup` only: backup action id to restore (D22). */
  actionId?: string
  /** `delete-leftover` only: main-copy relative path of the excluded-only leftover to delete (D23, S13). */
  path?: string
  /** `delete-leftover` only: exact confirmed paths shown to the person before deleting (D23, S13). */
  confirmPaths?: readonly string[]
  /** A secondary press's one line of when it is needed, drawn beside it, so the primary is the obvious next step. */
  note?: string
  /** Why an ending or action cannot run now; drawn disabled with this reason in the menu (U14). */
  disabledReason?: string
}

/**
 * One chain of a session as steps, composed by the library from the record and its runs; every
 * surface draws it and composes no word of it. It moves only with a stage, a pass or a run's state,
 * never with a poll; durations come from the timestamps, and a running step's live text is the
 * session's or the run's own `step`.
 */
export interface SessionActionsInfo {
  sections: SessionWorkflowInfo[]
}

export interface SessionValidationRun {
  runId: string
  title: string
  startedAt: number
  /** `stop-run` of this run: the same press its own section offers. */
  stop: SessionWorkflowAction
}

export type WorktreeCardWho = 'you' | 'jamat' | 'agent'

export type WorktreeCardState =
  | 'setup-approval' | 'setup-running' | 'setup-failed'
  | 'live' | 'kept' | 'kept-published'
  | 'discard-requested' | 'discard-running' | 'discard-blocked'
  | 'syncing' | 'syncing-worker' | 'checking' | 'worker-resolving' | 'merger-resolving'
  | 'preparing' | 'awaiting-idle' | 'worker-busy' | 'publishing'
  | 'repository-busy:retrying' | 'repository-busy:limit'
  | 'review:ready' | 'review:empty' | 'review:changed' | 'review:incoming'
  | 'conflict-person' | 'checks-failed' | 'checks-acknowledge' | 'install-failed' | 'step-limit'
  | 'environment:install' | 'environment:policy' | 'environment:no-install'
  | 'changed-outside:before' | 'changed-outside:after'
  | 'worker-lost:before' | 'worker-lost:after'
  | 'host-unhealthy' | 'pinned-external' | 'auth' | 'svn-failed'
  | 'locked:worktree' | 'locked:main-copy'
  | 'commit-uncertain' | 'published-with-differences' | 'partially-landed'
  | 'removal-blocked' | 'unpublished-files' | 'preparation-refused' | 'step-error' | 'unreadable'
  | 'continue-running' | 'continue-failed'
  | 'update-pending' | 'update-queued' | 'update-running' | 'update-resolver'
  | 'update-conflicts' | 'update-failed' | 'update-backup-refused'
  | 'landing-blocked' | 'landed-proven' | 'landed-backup' | 'landed-kept-mine' | 'nothing-to-publish' | 'discarded'

export interface WorktreeCardPress extends SessionWorkflowAction {
  /** Desktop only: never sent to a remote row (D14). */
  localOnly?: true
}

export interface WorktreeCardChip {
  who: WorktreeCardWho | null
  state: string
  primary?: string
}

export interface WorktreeStateCard {
  /** The composing row, such as `checks-failed` or `repository-busy:limit`; the CDP reader and tests key on it. */
  state: WorktreeCardState
  who: WorktreeCardWho | null
  title: string
  happened: string
  /** `you`: why it stopped. `jamat`, `agent`: what happens next. */
  why: string
  details?: { label: string; text: string }
  primary: WorktreeCardPress | null
  alternatives: readonly WorktreeCardPress[]
  more: readonly WorktreeCardPress[]
  chip: WorktreeCardChip
}

export interface SessionWorkflowInfo {
  /** Absent from an older source, which a reader draws through `actions`. */
  card?: WorktreeStateCard
  validation?: { cwd: string; checks: 'pending' | 'passed' | 'none' | 'overridden'; checkedAt?: number;
    environmentInputs?: string[]; unverifiedEnvironmentInputs?: string[]; requiredSelection?: string[]; canRun: boolean
    /** The session's requested runs that still run, all inside this worktree, each with its Stop. */
    runs?: SessionValidationRun[] }
  /** Answers from the last Solve-with-agent helper while the Finish still waits. */
  helperResult?: { sessionId?: string; taskId?: string; cause: string; changed: string; nextPress: string; avoidance: string }
  kind: SessionWorkflowKind
  /** Verified publication receipts, retained after the source worktree is removed. */
  revisions?: readonly string[]
  startedAt?: number
  endedAt?: number
  /**
   * The action id, `setup:<sessionId>` for the before chain, `git-finish:<sessionId>:<startedAt>` for
   * a Git Finish, or `ended:<at>` for the ended view: a new press is a new workflow.
   */
  workflowId: string
  /** "Finish of 006-wallet-catalog-paging" */
  title: string
  /** The row mark: "updating", "conflicts need you", "committed". */
  badge: string
  /** The pane header: "Running svn update", "Waits for you: the check lint failed". */
  summary: string
  /** Runs or waits: a surface keeps it in view. False on the ended view. */
  open: boolean
  /** At most 10 rounds of at most 20 steps, the newest kept. */
  rounds: SessionWorkflowRound[]
  actions: SessionWorkflowAction[]
}

/** The result of the last SVN finish of a session, the twin of the bash helper's RESULT line. */
export interface SessionWorktreeOutcome {
  result: SvnFinishResult
  /** `<repository URL>:r<N>`, ordered by repository URL, then revision. */
  revisions: readonly string[]
  /** Always `none` since 3.11: landing is the commit, and nothing writes the main copy after it. */
  main: SvnFinishMainResult
  worktree: SvnFinishWorktreeResult
  /** The lines of the ending, verbatim. */
  lines: readonly string[]
  at: number
  /** The revisions of an SVN action with how each is known; absent before 3.11. */
  labelled?: readonly SvnLabelledRevision[]
  /** Saved overlap backup metadata from UPDATE, retained until the result is removed (D22). */
  backup?: import('../worktrees/worktreeExecution').WorktreeBackupRecord
  /** Landed paths where the UPDATE resolver kept the person's local text (D23, S13). */
  keptMine?: readonly string[]
}

export interface WorktreeQuestionView {
  label: string
  choices: Array<{ id: string; title: string; note: string | null; glyph: string; submitLabel: string | null; closeLabel?: string; danger?: boolean }>
  chosenDefault: string
  startsWorkflow?: readonly string[]
}

export interface SessionWorktreeInfo {
  questions?: { local: WorktreeQuestionView | null; remote: WorktreeQuestionView | null }
  worktreePath: string
  /**
   * svn: where the session runs below the worktree, '/'-separated; absent at the worktree itself and
   * from peers before 3.11.
   */
  cwdSubpath?: string
  /** git: the branch; svn: the checked-out URL. */
  branch: string
  /** git: the commit; svn: `r<rev>`. */
  baseCommit: string
  /** A snapshot from an older peer carries none; `SessionsSnapshotValidation` reads that as git. */
  kind: SessionWorktreeKind
  /** A snapshot from an older peer carries none; `SessionsSnapshotValidation` composes them by kind. */
  choices: readonly SessionFinishChoice[]
  /**
   * Deprecated: no longer measured, always null. Kept because older peers refuse a snapshot
   * without it; a value from such a peer is drawn by nothing.
   */
  diff: { added: number; removed: number; changedFiles: number; capturedAt: number } | null
  /** Deprecated: no longer measured, always false; kept for the same peers as `diff`. */
  baseMoved: boolean
  /** Present only while an SVN action of this worktree runs, its stage in the four legacy words. */
  finish?: { phase: SvnFinishPhase; scopeRoot?: string }
  outcome?: SessionWorktreeOutcome
  /** A live worktree can enter Finish review before its session is stopped. */
  liveFinish?: true
  /**
   * Present while the worktree waits to be removed after the session's end, or was kept by that
   * removal. `summary` is the sentence a surface shows; `reason` is the record's own word.
   */
  cleanup?: SessionWorktreeCleanupInfo
}

export type SessionWorktreeCleanupPhase = 'pending' | 'kept'

export interface SessionWorktreeCleanupInfo {
  phase: SessionWorktreeCleanupPhase
  reason?: string
  summary: string
}

/** Where a removed worktree's work went. Such a session is never reopened, restarted or forked. */
export interface SessionRetiredWorktreeInfo {
  worktreePath: string
  revisions: readonly string[]
  /**
   * A landed row: the Finish committed, and the main copy does not hold the newest revision of each
   * repository yet. The row goes once it does; `behind` is null while the server was not read or
   * could not be reached. Absent on every other tombstone and from peers before 3.11.
   */
  landing?: SessionLandingInfo
}

export interface SessionLandingInfo {
  reason?: string
  /**
   * The person's local state of a landed path in the main copy that an update leaves as it is, so the
   * landing cannot be proven by updating; `summary` says which path, what state and what the person
   * can do. Absent while the proof is only behind or unknown, and from older peers.
   */
  local?: SessionLandingLocal
  /** A landed path held at sparse depth or switched to another URL in the main copy (D23, WS-LND-13). */
  sparse?: string
  /** A landed external mount pinned older than the published revision in the main copy (D23, WS-EXT-02). */
  pin?: SvnLandingPin
  /** Landed paths where the UPDATE resolver kept the person's local text (D23, WS-LND-11). */
  keptMine?: readonly string[]
  /** Unversioned/ignored leftover of a deleted landed path (`removable`: excluded-only or empty dirs). */
  leftover?: SvnLandingLeftover
  /** Epoch ms when the main copy was proven to hold the landed revisions; row stays until Close (D23, U47). */
  provenAt?: number
  mainCopy: string
  /**
   * Revisions between the revision of each working-copy root of the main copy (itself and every
   * floating external mount) and the HEAD of its own repository, summed; null: unknown.
   */
  behind: number | null
  /** The roots that are behind, by path: `.` is the main copy itself. Absent when none is, and from older peers. */
  behindRoots?: readonly SessionLandingBehindRoot[]
  /** `<repository URL>:r<N>`, the newest landed revision of each repository. */
  newest: readonly string[]
}

export interface SessionLandingLocal {
  /** Below the main copy, with `/`. */
  path: string
  item: SvnLocalItem
  /** First entry that no backup exclude covers, for an unversioned or ignored leftover (below the main copy, with `/`). */
  blocker?: string
  summary: string
}

export interface SessionLandingBehindRoot {
  /** `.` or the mount path below the main copy, with `/`. */
  root: string
  behind: number
}

/** A live session that works in a main copy an UPDATE would change under it. */
export interface SessionLiveBrief {
  sessionId: string
  title: string
  number: string | null
}

/**
 * The live sessions in a main copy, from the Host's runtimes. `unknown` while the Host cannot be
 * reached or has not been listed yet: the records keep the life a Host last gave them, which says
 * nothing about a Host that stopped.
 */
export type SessionLiveState =
  | { kind: 'known'; sessions: readonly SessionLiveBrief[] }
  | { kind: 'unknown' }

/** The directory a session's worktree occupies, as a script reads it: git names no URL and no revision. */
export interface SessionWorktreePlace {
  kind: SessionWorktreeKind
  worktreePath: string
  url: string | null
  baseRevision: number | null
}

/** What a create answers. A session in a catalog project carries its number, a worktree session its place. */
export interface SessionCreated {
  sessionId: string
  tabTitle: string
  number?: string
  worktree?: SessionWorktreePlace
}

/**
 * Everything a script may ask about one session's worktree, from its record: the worktree while it
 * stands, the tombstone once it was removed, an SVN finish while one runs, the last outcome and the
 * removal after the session's end: `pending` waits for the process to end or for its reason to go
 * (`in use`, `unlanded r<N>: <paths>`), `kept` is final until a new trigger (`<N> changes`).
 */
export interface WorktreeView {
  title?: string
  tone?: 'wait' | 'error' | 'done' | 'running'
  actions?: SessionWorkflowAction[]
  version: number
  phase: WorktreePhase
  step?: FinishStep
  wait?: WorktreeLifecycle['wait']
  outOfDate: number
  conflicts: number
  summary: string
}

export interface SessionWorktreeState {
  worktreeView?: WorktreeView
  sessionId: string
  worktree: SessionWorktreePlace | null
  retired: { worktreePath: string; revisions: readonly string[]; removedAt: number } | null
  finish: { phase: SvnFinishPhase; scopeRoot: string | null } | null
  /** The SVN action running or waiting for the person; a build before 3.11 leaves the field out. */
  action: SessionSvnActionInfo | null
  outcome: SessionWorktreeOutcome | null
  cleanup: { phase: SessionWorktreeCleanupPhase; reason: string | null } | null
  /**
   * The SVN commits made from this session's commit split, or into its worktree, oldest first.
   * Answered for any session, with or without a worktree. A build before 3.11 leaves the field out.
   */
  receipts: readonly SessionCommitReceiptInfo[]
  /** The step running now, or null. A build before 3.13 leaves the field out. */
  step: SessionStepInfo | null
  /** The session's workflow, as `SessionInfo.workflow`, or null. A build before 3.13 leaves the field out. */
  workflow: SessionWorkflowInfo | null
  actions?: SessionActionsInfo
}

/** How an SVN worktree ended, as its durable result says it. */
export type WorktreeResultKind = 'never-started' | 'committed' | 'nothing' | 'partial' | 'not-committed' | 'discarded' | 'kept' | 'failed'

/** `pending`: the worktree is still on disk and the cleanup removes it once nothing holds it. */
export type WorktreeResultRemoval = 'removed' | 'pending' | 'kept'

/**
 * The durable result of a Finish, a Discard, a Keep or a cleanup of an SVN worktree. It outlives the
 * session: `sessions worktree-results` answers it after the session was removed, for 30 days, or 1
 * day after it was acknowledged. `logs` are copies of the action's run logs beside the result.
 */
/** The message one published revision was committed with, read from its commit intent. */
export interface WorktreeResultCommitMessage {
  /** Repository root URL. */
  repository: string
  revision: number
  message: string
  /** The earlier action of the same worktree that committed this revision; absent when this action did. */
  adoptedFrom?: string
  /** Who wrote this repository's message, and the findings the person confirmed, from this action's review. */
  source?: CommitMessageSource
  acknowledgedFindings?: CommitMessageFinding[]
}

/**
 * The UPDATE of the main copy that holds a result: `revision` is the main copy root's, `repositories`
 * the revision each repository this result published to has there, an external mount's own among them
 * (UA1-J13-7). `repositories` is absent in results of older builds.
 */
export interface WorktreeResultMain {
  revision: number
  by: 'person' | 'agent'
  at: number
  repositories?: { repository: string; revision: number }[]
}

export interface WorktreeResultDto {
  main?: WorktreeResultMain
  /**
   * The latest UPDATE of the session's own main copy that ran but could not prove this landing, with
   * the reason; its logs are kept in `logs`. Gone once an UPDATE records `main`. Absent in older results.
   */
  mainUnproven?: WorktreeResultMain & { reason: string }
  /** The worktree's own repository's committed message when it published, else the approved draft. */
  message?: string
  /** Per published revision, the message it was committed with; absent in results of older builds. */
  messages?: readonly WorktreeResultCommitMessage[]
  messageSource?: CommitMessageSource
  acknowledgedFindings?: CommitMessageFinding[]
  actionId: string
  action: 'finish' | 'discard' | 'cleanup'
  result: WorktreeResultKind
  sessionId: string
  title: string
  tag: string | null
  worktreePath: string
  mainCopy: string
  directoryId: string | null
  removal: WorktreeResultRemoval
  revisions: readonly SvnLabelledRevision[]
  lines: readonly string[]
  logs: readonly { runId: string; title: string; path: string }[]
  notify: { sessionId: string; state: 'pending' | 'delivered' | 'expired'; at: number | null } | null
  /**
   * Whether all committed paths are present in the main copy: `true` once proven and kept since,
   * `false` as of the last svn write to the main copy's working copies, `null` while svn cannot tell.
   */
  holdsLanded: boolean | null
  /** True while the automatic main-copy UPDATE of this Finish runs or waits to run; derived, never stored. */
  mainUpdating: boolean
  at: number
  acknowledgedAt: number | null
  /** How the main-copy landing settled: `'proven'` or `'accepted'` without proof (D23, S13). */
  landing?: 'proven' | 'accepted'
  /** Landed paths where the UPDATE resolver kept the person's local text (D23, S13). */
  keptMine?: readonly string[]
  /** Saved overlap backup metadata from UPDATE, retained until the result is removed (D22). */
  backup?: import('../worktrees/worktreeExecution').WorktreeBackupRecord
}

export type SessionNotifyCause = 'ended' | `group:${string}` | `state:${AutomationState}`

export interface SessionNotifyEventDto {
  cause: SessionNotifyCause
  at: number
  state: 'pending' | 'delivered' | 'expired'
  attempts: number
  settledAt: number | null
}

export interface SessionNotifyDto {
  sessionId: string
  target: string
  text: string
  onGroups: string[]
  onStates: AutomationState[]
  events: SessionNotifyEventDto[]
}

/** What `sessions worktree-results` filters on; every field narrows, none is required. */
export interface WorktreeResultsFilter {
  includeLandingProof?: boolean
  tag?: string
  sessionId?: string
  unacknowledged?: true
}

/** One receipt as `sessions worktree` answers it; revision null: TortoiseSVN closed, which proves nothing. */
export interface SessionCommitReceiptInfo {
  scopeRoot: string
  revision: number | null
  at: number
}

/**
 * What the commit dialog reports once an SVN review settles (`SessionManager.noteCommitted`): every
 * scope it committed with its own revision, in commit order, and the committed paths.
 */
export interface SessionCommitReceipt {
  /** The session of the split; a script run's receipt goes to the session it runs for. */
  sessionId: string
  scopes: readonly { scopeRoot: string; revision: number | null }[]
  /** Absolute committed paths of every scope. */
  paths: readonly string[]
}

/**
 * How a session ended, as the library reads it. Derived from the record every time it is asked for,
 * never stored: a stored verdict would be a fourth written state with writers of its own, and the
 * facts it is derived from - `stopRequested`, `exitReason`, `exitCode`, `life` - are already there.
 *
 * It exists because an exit code alone cannot answer the question. A session somebody finished is
 * killed to end it, and a killed process reports whatever its platform reports, so the number says
 * nothing about whether the ending was wanted. The only portable meaning a code carries is that zero
 * is a process that finished on its own.
 */
export type SessionOutcome = 'finished' | 'failed' | 'interrupted'

/**
 * What a session has to say about the install that had to happen before it could start. Only a
 * session created with a worktree ever carries one; everything else has nothing to report.
 *
 * Three shapes, discriminated, because there are three things that can be true and the fields differ
 * per shape: `setupSessionId` names the session doing the installing, so a client can show it or
 * attach to its terminal, and it exists only where there IS one.
 *
 * `commands` is what that install is running, verbatim. It is on the wire so a running install can be
 * read rather than guessed at - a repository-authored setup is agreed to before it starts, and this
 * is what makes it auditable afterwards.
 */
export type SessionSetupInfo =
  | { state: 'running'; setupSessionId: string; commands: readonly string[] }
  | { state: 'failed'; setupSessionId: string; commands: readonly string[] }
  /** Nothing ran, and this says why. */
  | { state: 'skipped'; reason: string }

/** When a script run runs for its parent: before the parent starts, after its work, or inside it on request. */
export type SessionScriptPhase = 'before' | 'after' | 'inner'

/**
 * Which kind of script a run is. Each kind belongs to one phase and is owned by one flow. `svn`,
 * `checks`, `svn-resolve`, `svn-merge` and `review` are the runs of an SVN action; an older peer
 * drops them and nests them by `setupFor`.
 */
export type SessionScriptId = 'setup' | 'declared' | 'merge-resolve' | 'requested' | 'service' | 'svn' | 'checks' | 'svn-resolve' | 'svn-merge' | 'review'

/** On a script run: the session it runs for, and which script it is. The tree nests the run under it. */
export interface SessionScriptLinkInfo {
  parentId: string
  phase: SessionScriptPhase
  scriptId: SessionScriptId
}

export type SessionScriptRunState = 'running' | 'succeeded' | 'failed' | 'stopped' | 'lost'

/** One run of a parent, still a row or already history, as the `Scripts` menu lists it. */
export interface SessionScriptRunInfo {
  runId: string
  phase: SessionScriptPhase
  scriptId: SessionScriptId
  name: string
  title: string
  state: SessionScriptRunState
  /**
   * The menu line, composed by the library: "Setup i12-x · failed · exit 1 · 24 s". A running run
   * carries no elapsed time, because a field that moves on every poll mints a revision on every poll.
   */
  summary: string
  startedAt: number
  endedAt?: number
  durationText?: string
  exitCode?: number
  /**
   * Empty for a requested run in `SessionInfo.scripts`, which reaches paired peers: an agent's command
   * may carry a token. The local-only `sessions.scripts` reading and the log header keep it.
   */
  commands: readonly string[]
  /** The run's own record still exists, so the tree draws it as a child row with a terminal. */
  row: boolean
  /** `none`: the run has not been settled yet, so nothing was saved or found missing. */
  log: 'saved' | 'unavailable' | 'none'
  /** Why the log is unavailable. */
  logDetail?: string
}

/** The one badge a parent row carries about its before or after scripts, in the library's words. */
export interface SessionScriptsBadge {
  phase: 'before' | 'after'
  state: 'running' | 'failed' | 'skipped' | 'succeeded'
  /** `installing dependencies`, `setup: codegen`, `setup failed`, `setup ✓ 23.6 s`, `checks: tests`. */
  text: string
  title: string
  /** Running or failed: the run row. Succeeded: the history entry that holds the log. */
  runId?: string
}

/** On a parent only, and only where it has anything: runs, a badge, or a launch waiting on a run. */
export interface SessionScriptsInfo {
  /** Rows and history together, newest first. */
  runs: readonly SessionScriptRunInfo[]
  badge?: SessionScriptsBadge
  /** The run the parent's own launch waits for; a click on the parent opens its terminal. */
  waitingOn?: string
}

/** `requested` is judged by its exit code; `service` runs until it is stopped. */
export type SessionScriptKind = 'requested' | 'service'

/**
 * A shell run a live session asks for, drawn as its child. `cwd` is
 * relative to the session's own directory, or absolute inside it; absent is that directory.
 * `title` names the run; absent, the command does.
 */
export interface SessionScriptRequest {
  command: string
  cwd?: string
  title?: string
  /** Absent: `requested`. */
  kind?: SessionScriptKind
}

/** `reused`: a service of the same command and directory already ran, and `runId` names it. */
export interface SessionScriptStart {
  runId: string
  reused: boolean
}

/** A session's runs, newest first, and the saved log of the one run asked for. */
export interface SessionScriptsReading {
  sessionId: string
  runs: readonly SessionScriptRunInfo[]
  /** The tail of the saved log, at most the 256 KiB a log keeps; null when no run was named or it has none. */
  log: { runId: string; text: string; truncated: boolean } | null
  /** Why the run that was named has no log text. */
  logDetail?: string
}

export interface SessionScriptOutput {
  state: SessionScriptRunState
  /** The library's word for `state` where the plain word misleads: `Exited` for a service that ended without a stop. Absent: the reader's own word. */
  stateWord?: string
  source: 'live' | 'log'
  failureReason?: string
  /** The latest output rows, at most 256 KiB in UTF-8 including line separators. */
  lines: readonly string[]
  logReason?: string
  terminal: RuntimeRef | null
  endedAt?: number
}

/** The library's split of a session's title; `SessionTitle` is the one thing that computes it. */
export interface SessionTitleParts {
  /** Full prefix (`'014'`, `'014-015'`, `'218-i8'`, `'148-F1-9'`, `'218-219-i8'`, `'i34'`, `'i34-015'`); null without one. */
  number: string | null
  /** Project-allocated session number (`'014'`, `'014-015'`, `'218'`, `'218-219'`, `'015'`), or null. */
  sessionNumber?: string | null
  /** Caller-supplied reference id (`'i8'`, `'U9'`, `'pr1200'`, `'F1-9'`, `'F2-0B'`), or null. */
  reference?: string | null
  name: string
}

/**
 * The fields of a details save that actually moved, merged into the record in one mutation. A
 * field that is absent is left exactly as it was - which is what keeps a name-only save from
 * silently reverting a colour another surface set moments earlier - while `null` clears (the
 * colour, the note). The name is what follows the number, never the number itself.
 */
export interface SessionDetailsUpdate {
  name?: string
  note?: string | null
  color?: SessionColorName | null
}

export interface SessionLocalHistoryEntry {
  sessionId: string
  category: SessionsSnapshot['categories'][number]
  project: Extract<ProjectBinding, { kind: 'project' }>
  agentId: SessionAgentId
  nativeSessionId: string
  title: string
  model: string | null
  createdAt: number
  lastActivity: number | null
  /** When the session ended, null while it runs or where no ending was ever recorded. */
  endedAt: number | null
  active: boolean
}

export interface SessionFavoriteRecord {
  sessionId: string
  title: string
  tabTitle: string
  project: ProjectBinding
  category: SessionsSnapshot['categories'][number] | null
  agentId: SessionAgentId
  nativeSessionId: string | null
  model: string | null
  color: SessionColorName | null
  createdAt: number
  lastActivity: number | null
  endedAt: number | null
  active: boolean
  retiredWorktree: boolean
}

export interface SessionContinuationInfo {
  step: import('./records/sessionRecord.types').ContinuationStep
  mainDir: string
  revisions: readonly number[]
  delivered?: true
  failed?: { step: import('./records/sessionRecord.types').ContinuationStep; reason: string; fallback?: 'linked-session' }
}

export type NotifyDeferralReason = 'foreign-draft' | 'dialog' | 'not-live' | 'transient'
export type SurfacedDeferralReason = Exclude<NotifyDeferralReason, 'transient'>

export type {
  SessionWaitCreateRequest,
  SessionWaitCreateTrigger,
  SessionWaitInfo,
  SessionWaitRegisterResult,
  SessionWaitStatus,
  SessionWaitTicketRef,
  SessionWaitTrigger,
} from './notifies/sessionWaits.types'

export interface SessionBlockedNotifyInfo {
  id: string
  reason: SurfacedDeferralReason
  text: string
  since: number
  deferredAt: number
  hasDraft: boolean
  /** False when the prompt is clipped or holds a collapsed paste/image so Copy draft & send would be lossy. */
  draftCopyable?: boolean
}

export interface SessionInfo {
  sessionId: string
  kind: 'shell' | 'agent'
  title: string
  /** The split of `title`, composed by the library; the renderer never re-parses the prefix. */
  titleParts: SessionTitleParts
  /**
   * What a tab holding this session is called: the place it runs in, and then the title. Composed
   * by the library rather than by whoever opens the tab, because four surfaces open one and the
   * title alone - `001` - says nothing about which project it belongs to.
   */
  tabTitle: string
  directory: SessionCreateSpec['directory']
  project: ProjectBinding
  agent?: { agentId: SessionAgentId; nativeSessionId?: string; accountId?: string; accountLabel?: string; accountExhausted?: boolean }
  account?: { agentId: SessionAgentId; accountId: string }
  /** Absent = no usage-limit recovery. Moving to another account, or waiting for a reset, after a limit. */
  limitRecovery?: SessionLimitRecoveryInfo
  /** Surfaced deferred wake-up lines waiting on a draft, dialog, or non-live runtime. Absent = none. */
  blockedNotifies?: readonly SessionBlockedNotifyInfo[]
  /** Active or degraded persistent wait subscriptions for this session. Absent = none. */
  waits?: readonly import('./notifies/sessionWaits.types').SessionWaitInfo[]
  worktree?: SessionWorktreeInfo
  retiredWorktree?: SessionRetiredWorktreeInfo
  /** Present when Finish ended with `continue`: tracks the switch into the main copy. */
  continuation?: SessionContinuationInfo
  /** Absent = None. A name only; what it looks like is the renderer's to decide. */
  color?: SessionColorName
  /** The person's note about this session. Absent = none. */
  note?: string
  /** The bot state, drawn as a chip. Absent = none; a value this build does not know reads as absent. */
  automationState?: AutomationState
  /** The tickets this session works on. Absent = not a ticket session; a malformed facet reads as absent. */
  ticket?: SessionTicketFacet
  /** The plan or task file this session works. Absent = no source session; a malformed facet reads as absent. */
  source?: SessionSourceFacet
  /** The timed schedule that launched this session. Absent = manual session; a malformed facet reads as absent. */
  timedSession?: SessionTimedFacet
  /** The control operation id of the sessions.create that made this session. Absent = none. */
  callerOperationId?: string
  life: 'starting' | 'live' | 'ended' | 'lost'
  /**
   * The runtime the record is bound to, `<hostInstanceId>:<generation>`; absent while none is. It
   * changes on every relaunch, so a screen attached to an older runtime knows to attach again.
   */
  runtime?: string
  /** The person's verdict, independent of `life`: what the daily view and the restart chain read. */
  completed?: true
  /** How it ended, for a session that has. Absent while one is starting or live, or waits for setup approval. */
  outcome?: SessionOutcome
  /**
   * Its setup waits for the person to agree to the commands, so nothing runs yet. `life` reads
   * `ended` because no runtime stands behind it; this says it is a wait, never a failure.
   */
  awaitsSetupApproval?: true
  /** Null for a shell: nothing classifies a plain terminal. */
  activity: SessionActivity | null
  /**
   * Absent unless `activity` is `working` because the agent waits on a running sub-agent or agent
   * shell. Shells it only left running (a dev instance, a helper) leave it idle.
   */
  activityDetail?: SessionActivityDetail
  /** Separate optional field: older peers strictly validate the existing activityDetail values. */
  compacting?: true
  /**
   * Only with `activity` `idle`: a service of this session is starting or live, or the agent left a
   * background shell running a dev instance. Older peers draw it as the empty ring.
   */
  shellsRunning?: true
  /**
   * Agent sessions only, for debugging the glyph: the screen hint, the running children and the
   * activity they gave, as one line. Display only; nothing decides on it.
   */
  workDebug?: string
  /** Mandatory, and empty where nothing applies: "no operations" is an answer, absence is not. */
  admits: readonly SessionOperation[]
  /*
   * `outputSeq` and `lastOutputAt` were HERE until 2026-08-24, and are deliberately not any
   * more. They were what remained of the `unread` half of the attention model: the tree drew a
   * dot from `outputSeq` moving past what the user had been shown, and nothing has drawn either
   * since that was deleted.
   *
   * `outputSeq` counts bytes a PTY has written, so a working agent moved it on every poll - and
   * `recompose` decides "did anything change" by stringifying the whole composition. One live
   * session with nobody touching anything therefore minted a revision per poll, pushed the
   * snapshot to every window, and rebuilt and re-rendered the whole tree over a screen nobody
   * was looking at. Excluding them from the identity was tried and is worse: the fields then
   * hold a value from an arbitrary earlier poll.
   *
   * `HostDebugRuntimeRow` keeps the same pair. That surface is a diagnostic and really draws
   * them, and it is read on demand rather than composed into a poll.
   */
  endedAt?: number
  exitCode?: number
  /** Why a session ended with no runtime behind it: the Host's own words when it refused the launch. */
  endedReason?: string
  /**
   * Present only while a launch is stuck: the Host has refused it enough times running that calling
   * the session `starting` would be a lie, and the refusal is one a retry can still lift. `reason`
   * is the Host's own words, the way `endedReason` is; `attempts` is how many refusals stand behind
   * it, so a surface can say how long this has been going on rather than only that it is.
   *
   * Absent covers both ordinary cases: a launch going through normally, and one refused once or
   * twice, which is what a Host restarting looks like and is not worth a word.
   */
  launchWait?: { reason: string; attempts: number }
  /** Still composed for older peers, which draw it; `scripts.badge` says the same and more. */
  setup?: SessionSetupInfo
  /** For older peers: on every script run except the resolver, the session it runs for. */
  setupFor?: string
  /** Present only while this session's worktree is being merged back. */
  merge?: SessionMergeInfo
  /** For older peers: on a resolve session only, whose merge it is settling. */
  resolveFor?: string
  /** On a script run only. */
  script?: SessionScriptLinkInfo
  /** On a parent only. */
  scripts?: SessionScriptsInfo
  /** An SVN action of this session, running or waiting for the person. */
  svnAction?: SessionSvnActionInfo
  worktreeView?: WorktreeView
  /** Absent while this client does nothing for the session; older peers ignore it. */
  step?: SessionStepInfo
  /**
   * The chain running or waiting for the person, or the ended view of the last SVN action until the
   * next press. Absent: no chain and no ended view; an older build leaves it out.
   */
  workflow?: SessionWorkflowInfo
  actions?: SessionActionsInfo
  /** Composed by the library. `sameProject` is the generic nesting rule; the tree applies only display settings. */
  parent?: { sessionId: string; kind: SessionParentKind; sameProject: boolean }
}

/** One session another one started, as `sessions.children` answers it. */
export interface SessionChildInfo {
  sessionId: string
  number: string | null
  title: string
  agentId: SessionAgentId | null
  life: SessionInfo['life']
  kind: SessionParentKind
  sameProject: boolean
}

export interface OrphanInfo {
  runtimeSessionId: string
  alive: boolean
  startedAt: number
}

export interface SessionsSnapshot {
  revision: number
  /**
   * Whether a reconcile the Host actually answered has run yet. It is the difference between
   * "nothing is running" and "nobody has looked yet", which a surface acting on what is lost has to
   * be able to tell apart.
   *
   * A flag rather than the time it happened, deliberately: the revision is the identity of the
   * content, so a timestamp here would move it on every poll and wake every reader twice a second.
   * This changes once, and the answer is the whole of what anybody needs.
   */
  reconciled: boolean
  host: HostStatusInfo
  categories: { id: string; label: string; path: string }[]
  sessions: SessionInfo[]
  orphans: OrphanInfo[]
}

/**
 * What a client must show and hand back to agree to a project's own commands. `commands` is the
 * display list: setup commands verbatim, then `before <name>: <command>` and `after <name>: <command>`,
 * so an older client that shows the list shows everything it agrees to.
 *
 * Named rather than left inline on the refusal arm, which is where it was: a renderer that wanted to
 * carry it through its own model had nothing to import and wrote the shape out, seven times over five
 * files. The next field on it is now one import instead of an eight-file edit.
 *
 * It is on the wire because a `detail` string cannot carry it: a client has to SHOW the commands to
 * ask about them, and hand the hash back verbatim to answer.
 */
export interface SessionSetupAgreement {
  commands: readonly string[]
  hash: string
}

export type SessionsOpErrorCode =
  | 'host-unreachable'
  | 'no-lease'
  /** The Host was reached, answered, and refused the operation; its own words travel in the detail. */
  | 'op-rejected'
  | 'not-found'
  | 'live-refused'
  /** A launch for this session is already waiting for the Host; the reconcile pass owns it. */
  | 'launch-pending'
  | 'invalid-spec'
  | 'records-latched'
  | 'git-missing'
  | 'not-a-repo'
  | 'dirty'
  | 'locked'
  | 'published'
  | 'missing-base'
  | 'worktree-exists'
  | 'git-failed'
  /** svn could not run or refused an SVN worktree operation; its own words travel in the detail. */
  | 'svn-failed'
  | 'already-running'
  | 'spawn-failed'
  | 'boot-timeout'
  /**
   * The project declares its own commands in a `.worktree.json` (`setup` or `scripts`), and nobody on
   * this machine has agreed to run them. That file arrives with a clone, so its commands are the one
   * input this library would execute that nobody here wrote.
   */
  | 'setup-not-acknowledged'
  /**
   * The session numbers file could not be read, or the new count could not be written. It is never
   * fatal: a session is created without a number rather than not created at all.
   */
  | 'numbers-unavailable'
  /**
   * The merge stopped on conflicts. Not a failure: the worktree now holds a half-finished merge,
   * and running Merge again continues from whatever state it has been left in.
   */
  | 'merge-conflict'
  /**
   * Another merge is already running against this repository, or the main copy is mid-merge:
   * one somebody left unfinished, or one this merge itself stopped on conflicts. A foreign
   * merge is never aborted, so the answer says where it is and stops. Also the answer while an
   * SVN finish holds the session.
   */
  | 'merge-pending'
  /**
   * The session's worktree was removed or is gone. It is never started again in the project
   * directory instead; the detail names the revisions its work went to.
   */
  | 'worktree-removed'
  /**
   * An SVN finish took other commits into the worktree that touch the project of its change set, so
   * nothing was committed: the tests ran without them. Finish again commits as it is.
   */
  | 'worktree-updated'
  /** Updating the SVN worktree left conflicts; the detail names them and nothing was committed. */
  | 'worktree-conflict'
  /** Committing an SVN worktree needs this client's commit dialog, and there is none to open. */
  | 'review-unavailable'
  | 'review-stale'
  /** The session still works; the press is repeated with `confirmWorking` to finish it anyway. */
  | 'session-working'
  /** Other live sessions work in the main copy; the UPDATE is repeated with `confirmLive` naming them. */
  | 'live-sessions'
  /** A person already wrote the commit message of that scope; a proposal never replaces it. */
  | 'message-edited'
  | 'message-unchecked'
  | 'never-started'
  /** A main-copy Finish could not type its commit command into the session; the reason travels in the detail. */
  | 'not-delivered'
  /** The option loses incoming work: only the person may choose it, in the window, with a confirmation. */
  | 'person-only'

/** A Host stop or restart: what the old Host could not stop on its way out, each line naming its runtime. */
export interface HostStopWarnings {
  warnings: string[]
}

/** What a Remove with erase took off this machine after the record went, and what it could not. */
export interface SessionErasure {
  sessionId: string
  /** Each file, folder or store entry that went. */
  erased: string[]
  /** Each one that is still there, with the reason. */
  leftovers: string[]
  /** What the person decides: a memory file the conversation wrote, a fork holding a copy of it. */
  notes: string[]
}

export type SessionsOpResult<T = void> =
  | { ok: true; value: T }
  | {
      ok: false
      code: SessionsOpErrorCode
      detail: string
      /** Only on `setup-not-acknowledged`; see `SessionSetupAgreement` for why it is not a string. */
      setup?: SessionSetupAgreement
      /** Only on `live-sessions`: the sessions a confirmation has to name. */
      liveSessions?: readonly SessionLiveBrief[]
      /** Only on a create whose record stays `starting` for a replay: the session that may still appear. */
      recordedSessionId?: string
    }

/**
 * What a terminal surface is handed, frame by frame.
 *
 * Six of them are the Host's own, carried through untouched, and the seventh is this library's:
 * everything a panel needs to know that is not on the wire because it is not the Host's to say.
 * What is deliberately NOT here is every frame the gateway answers itself - a truncated delta and a
 * `terminal.stream-truncated` both mean "your cursor is worthless", and the answer to both is a
 * fresh attach, so a surface only ever sees the snapshot that comes back.
 */
export type TerminalFrame =
  | Extract<
      HostWsServerMsg,
      | { type: 'terminal.attached' }
      | { type: 'terminal.snapshot' }
      | { type: 'terminal.snapshot-start' }
      | { type: 'terminal.snapshot-chunk' }
      | { type: 'terminal.snapshot-end' }
      | { type: 'terminal.snapshot-complete' }
      | { type: 'terminal.data' }
      | { type: 'terminal.delta' }
      | { type: 'terminal.resize' }
      | { type: 'terminal.exit' }
    >
  | {
      type: 'terminal.status'
      /** `connecting` covers both the first attempt and every reconnect; nothing distinguishes them. */
      status: 'connecting' | 'read-only' | 'lost'
      detail: string | null
      /**
       * Why, on a `lost` that came from a refused resolution. A surface reads this instead of the
       * sentence; absent means the loss came from the Host itself and has no code to give.
       */
      code?: 'not-live' | 'unknown-session'
    }

export interface TerminalAttachSpec {
  sessionId: string
  /**
   * Null when the surface has no size to ask for: a panel mounted in a hidden tab measures 0x0, and
   * fitting a terminal to that shrinks the PTY to about two columns. The attach then carries no
   * geometry at all and the PTY keeps whatever size it had.
   */
  size: { cols: number; rows: number } | null
}

export type TerminalAttachResult =
  | { ok: true }
  | {
      ok: false
      /** `not-live` is the ordinary one: an ended session has a record and no runtime to attach to. */
      code: 'not-live' | 'host-unreachable' | 'unknown-session'
      detail: string
    }

/**
 * What this subsystem is holding about the Host, for the one surface built to look at it.
 *
 * **Deliberately unstable, and shaped by the inside.** This is not a `Dto` and it is not kept
 * backward compatible: it changes whenever the subsystem's internals change, because a single
 * section of a single window in this same repository is what reads it. The day something outside
 * this tree wants these facts, it gets a contract of its own rather than this one being frozen.
 *
 * Two fields are absent by construction and must stay absent: the descriptor's `token`, which is
 * main-only, and the launch environment, which carries the whole of `process.env`.
 */
export interface HostDebugStatus {
  capturedAt: number
  presence: HostPresence
  /** Picked field by field out of `HostDescriptor`. `token` is not among them and never will be. */
  descriptor: {
    pid: number
    port: number
    protocol: WireVersion
    capabilities: string[]
    hostVersion: string
    payloadHash: string
    configIdentity: string
    runtimeChannel: RuntimeChannel
    hostInstanceId: string
    hostGeneration: string
    startedAt: number
    processStartedAt: number
  } | null
  /** The protocol THIS client speaks, so a mismatch is readable instead of merely fatal. */
  clientProtocol: WireVersion
  /** What the Host in this tree would report; null is never read as a match. */
  expectedHostVersion: string | null
  controller: { launching: boolean; autoStartAttempted: boolean; lastStartError: string | null }
  watcher: {
    descriptorFile: string
    pollMilliseconds: number
    /** `hostInstanceId:port` - which Host process on which port, WITHOUT the token. */
    identity: string | null
  }
  eventsSocket: {
    connected: boolean
    cursor: number | null
    resyncOwed: boolean
    reconnectAttempt: number
    lastSubscribed:
      | { at: number; throughRevision: number; replayed: number; truncated: boolean }
      | null
  }
  lease: { controllerId: string; leaseId: string | null; expiresAt: number | null }
  reconcile: {
    lastAt: number | null
    lastReason: 'poll' | 'event' | 'resync' | 'operation' | null
    lastListingOk: boolean | null
    refreshPending: boolean
  }
  poll: { windowVisible: boolean; cadenceMilliseconds: number; lastTickAt: number | null }
  /** What this client would spawn. `env` is not here: it carries the whole of `process.env`. */
  launch: {
    ok: boolean
    command: string | null
    args: string[]
    cwd: string | null
    refusal: string | null
  }
  runtimes: HostDebugRuntimeRow[]
  counts: { live: number; dead: number; orphans: number }
}

/**
 * One runtime the Host is holding, joined to the record this client has for it. Dead runtimes are
 * in: the whole point of the table is the difference between what the client believes and what the
 * Host actually holds.
 */
export interface HostDebugRuntimeRow {
  runtimeSessionId: string
  /** Null for a runtime this client has no record of, which is typically an orphan. */
  sessionTitle: string | null
  orphan: boolean
  alive: boolean
  pid: number | null
  generation: number
  startedAt: number
  exitedAt: number | null
  exitCode: number | null
  exitReason: RuntimeSessionInfo['exitReason'] | null
  outputSeq: number
  lastOutputAt: number | null
  /**
   * What the work-state classifier last made of this runtime's screen, and the signals it rested on
   * (`source:signal`). Null for a shell, an orphan, and a runtime never inspected. It is here so a
   * verdict can be read back without a probe: the classifier missing a prompt is invisible until
   * somebody can see WHY it answered what it did.
   */
  work: { hint: AgentWorkHint; signals: string[] } | null
}

export type HostPingResult =
  | {
      at: number
      ok: true
      latencyMilliseconds: number
      /** Picked field by field out of `HostHello`, which carries no token to begin with. */
      hello: {
        protocol: WireVersion
        buildVersion: string
        sourceRevision: string
        platform: string
        arch: string
        hostGeneration: string
        pid: number
        runtimesLive: number
        runtimesDead: number
        eventRevision: number
      }
    }
  | { at: number; ok: false; detail: string }

/**
 * What an agent's input box holds, read off the Host's screen projection. `absent` is no input box
 * at all: the agent is still booting, or a dialog has replaced it. `empty` is the marker with
 * nothing after it or only the agent's dimmed placeholder. `text` is a draft, ANSI stripped, its
 * wrapped continuation rows joined with `\n`.
 */
export type TerminalComposerState =
  | { state: 'absent' }
  | { state: 'empty' }
  | { state: 'text'; text: string }

export interface TerminalComposerReading {
  agentId: SessionAgentId
  alive: boolean
  hint: AgentWorkHint
  composer: TerminalComposerState
  /** A fixture-proven "queued" row is on screen: a busy agent took an Enter and holds the message. */
  queuedRow: boolean
  /** Number of visible queued messages above the composer when the TUI lists each one (`antigravity`). */
  queuedCount: number
  /**
   * Claude: `normalizeTty` of the first row of the newest user message echoed above the input box,
   * marker removed. A prefix of the message when the echo wraps. Null for Codex and without a box.
   */
  echoHead: string | null
  /** How many collapsed-paste placeholders the draft shows (`[Pasted text #1 +14 lines]`). */
  pastePlaceholders: number
  /** The draft holds placeholders and nothing else once they are removed. */
  onlyPlaceholders: boolean
}

export type TerminalComposerResult =
  | { ok: true; reading: TerminalComposerReading }
  | { ok: false; code: 'unknown-session' | 'not-live' | 'not-agent' | 'no-projection' }

/**
 * The whole draft or nothing: `text` only for a box whose start and end are both recognized, because
 * an erase runs backwards from the cursor and would remove any row this reading missed. `clipped` is
 * a box touching the viewport's top edge, `placeholder` a collapsed paste or an image. `eraseBound`
 * is an upper bound of the characters the draft holds, never an exact count.
 */
export type TerminalComposerContent =
  | { kind: 'absent' }
  | { kind: 'empty' }
  | { kind: 'clipped' }
  | { kind: 'placeholder' }
  | { kind: 'text'; text: string; eraseBound: number }

export interface TerminalComposerContentReading {
  agentId: SessionAgentId
  alive: boolean
  hint: AgentWorkHint
  content: TerminalComposerContent
}

export type TerminalComposerContentResult =
  | { ok: true; reading: TerminalComposerContentReading }
  | { ok: false; code: 'unknown-session' | 'not-live' | 'not-agent' | 'no-projection' | 'no-viewport' }

export interface SessionWorktreeSyncResult { revision: number; conflicts: { path: string; kind: import('../svn/svn.types').SvnConflictKind }[] }
