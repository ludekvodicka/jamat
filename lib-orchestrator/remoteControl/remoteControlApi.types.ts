import type { RemoteControlConst, RemoteControlLocalConst } from './remoteControlProtocol'
import type { AccountView } from '../agentAccounts/agentAccountsApi.types'
import type { AgentTaskEvent, AgentTaskInfo, AgentTaskState, AgentTaskToolAnswer, AgentTaskToolRequest } from '../agentTasks/agentTasksApi.types'

import type {
  CatalogCategoryDto,
  CategoryInfo,
  DeletePreview,
  DeleteReport,
  ProjectEntry,
  ProjectListResult,
  ProjectSessionsResult,
  ProjectsOpResult,
  RelocationReport,
} from '../projectManager/projectManagerApi.types'
import type {
  HostDebugStatus,
  HostPingResult,
  HostStopWarnings,
  SessionAgentId,
  SessionChildInfo,
  AutomationState,
  SessionColorName,
  SessionCreated,
  SessionCreateSpec,
  SessionDetailsSaved,
  SessionErasure,
  SessionDetailsUpdate,
  SessionGroup,
  SessionHistoryOpenSpec,
  SessionHistoryReference,
  SessionInfo,
  SessionNotifyDto,
  SessionParentKind,
  SessionScriptRequest,
  SessionScriptsReading,
  SessionsSnapshot,
  SessionWorktreeDirectory,
  SessionWorktreePreview,
  SessionWorktreeState,
  SessionConflictDelegated,
  SessionConflictList,
  SessionConflictResolved,
  SessionConflictsResolved,
  TerminalComposerState,
  TerminalFrame,
  WorktreeResultDto,
} from '../sessionManager/sessionManagerApi.types'
import type { AgentWorkHint } from '../sessionManager/workState/agentWorkInspector.types'
import type { SvnConflictKind, SvnConflictOption } from '../svn/svn.types'
import type { RuntimeChannel } from '../shared/configIdentity.types'
import type { SessionTranscriptReading } from '../sessionTranscriptReader/sessionTranscriptReaderApi.types'
import type {
  RemoteControlPeerPairingBundle,
  RemoteControlPeerProfile,
} from './remoteControlPeerApi.types'

export type RemoteControlProtocol = typeof RemoteControlConst.protocol
export type RemoteControlOperation =
  | typeof RemoteControlConst.operations[number]
  | typeof RemoteControlConst.optionalOperations[number]
export type RemoteControlDescriptorOperation = typeof RemoteControlConst.descriptorOperations[number]
export type RemoteControlOptionalOperation = typeof RemoteControlConst.optionalOperations[number]
export type RemoteControlMutatingOperation = typeof RemoteControlConst.mutatingOperations[number]
export type RemoteControlLocalOperation = typeof RemoteControlLocalConst.operations[number]
export type RemoteControlLocalMutatingOperation =
  typeof RemoteControlLocalConst.mutatingOperations[number]

/**
 * `number` is whatever sits in the session's number slot and is matched against it verbatim: an
 * allocated `014`, a custom `i34`, or a fork pair of either. `SessionTitle.selectorConst` is the
 * one rule, so what a session can be CALLED and what it can be selected by cannot drift apart.
 */
export type RemoteControlSessionSelector =
  | { kind: 'sessionId'; sessionId: string }
  | { kind: 'number'; number: string }

export interface RemoteControlSystemIdentity {
  configIdentity: string
  runtimeChannel: RuntimeChannel
  instanceId: string
  startedAt: number
  applicationVersion: string
}

export interface RemoteControlDescriptor extends RemoteControlSystemIdentity {
  schemaVersion: 1
  protocol: RemoteControlProtocol
  address: '127.0.0.1'
  port: number
  pid: number
  token: string
  operations: readonly RemoteControlDescriptorOperation[]
  optionalOperations?: readonly RemoteControlOptionalOperation[]
  /**
   * The operations the client registered beside the protocol's, by name. A field of its own because a
   * build validates `optionalOperations` against the names it knows and refuses the whole descriptor
   * over one it does not; an older build ignores this field and sees the protocol it knows.
   */
  registryOperations?: readonly string[]
  localOperations?: readonly RemoteControlLocalOperation[]
  websocket: true
}

/**
 * `idle` and `offline` are both "not connected" and they are not the same answer: idle is nobody
 * asked, offline is somebody asked and the dial did not land. A computer that is switched off reads
 * idle here until a window or a command wants it, which is the whole point of dialling on demand.
 */
export type RemoteOutboundConnectionStatus = 'idle' | 'connecting' | 'connected' | 'offline'

/**
 * What both surfaces say about one paired computer. Written once because it is the same fields: the
 * CLI adds a session count to it and the window adds the live connection and its snapshot, and
 * before this they were two lists side by side, drifting one careful edit at a time.
 *
 * The last four are the connection's own diagnosis and are additive on purpose: `remote.computers
 * .list` and the settings screen ask the same connector the same question, so a reason a dial is
 * not happening has one wording rather than one per surface.
 */
export interface RemoteControlComputerFactsDto {
  profileId: string
  remoteComputerId: string
  remoteEndpointId: string
  configIdentity: string
  runtimeChannel: RuntimeChannel
  displayName: string
  endpoint: { host: string; port: number }
  status: RemoteOutboundConnectionStatus
  error: RemoteControlError | null
  /** When a connection to it last stood. It survives the disconnection: that is the whole point. */
  lastConnectedAt: number | null
  /** When the next dial is due, written where the reconnect is scheduled; null while none waits. */
  nextRetryAt: number | null
  /** What that computer answered it runs, from one `system.hello` after the connection stood. */
  applicationVersion: string | null
  /**
   * What it offered BEYOND the operations every controller may call, from that same hello. Null
   * until one has been answered, which is not the same as an empty list: nothing has been asked yet.
   * Names this build does not know are dropped rather than kept as text - a gate reads this.
   */
  optionalOperations: readonly RemoteControlOptionalOperation[] | null
}

/** One paired computer as the CLI is told about it. */
export interface RemoteControlComputerDto extends RemoteControlComputerFactsDto {
  sessionCount: number | null
}

export interface RemoteControlComputersDto {
  revision: number
  computers: readonly RemoteControlComputerDto[]
}

export interface RemoteControlHelloDto extends RemoteControlSystemIdentity {
  protocol: RemoteControlProtocol
  operations: readonly RemoteControlDescriptorOperation[]
  optionalOperations?: readonly RemoteControlOptionalOperation[]
}

export interface RemoteControlStatusDto {
  identity: RemoteControlSystemIdentity
  sessions: {
    revision: number
    reconciled: boolean
    count: number
    host: SessionsSnapshot['host']
  }
  tabs: { count: number }
}

/**
 * One model the ANSWERING computer offers, as its own catalog names it. Structural on purpose: this
 * library may never import app-client-ui, where that catalog lives, so the shape is written here and
 * the composing side maps its own entries onto it.
 */
export interface RemoteControlAgentModelDto {
  id: string
  label: string
  kind: 'alias' | 'version'
  context: number
  efforts: readonly string[]
  note?: string
}

export interface RemoteControlAgentDto {
  agentId: SessionAgentId
  /**
   * What the ANSWERING computer has configured for this agent, or null where it has no opinion and
   * the agent starts on its own default. A value that is no longer in `models` is still returned:
   * an id that left the catalog keeps working, and hiding it would draw the wrong thing as chosen.
   */
  configuredModel: string | null
  /** That computer's catalog, which matches ITS CLI versions and not the asking side's. */
  models: readonly RemoteControlAgentModelDto[]
}

export interface RemoteControlAgentsDto {
  agents: readonly RemoteControlAgentDto[]
}

export interface RemoteControlProjectCategoryDto {
  category: CategoryInfo
  listing: ProjectsOpResult<ProjectListResult>
}

export interface RemoteControlProjectsDto {
  categories: readonly RemoteControlProjectCategoryDto[]
}

export interface RemoteControlTabDto {
  commitReviews?: readonly RemoteControlCommitStatusDto[]
  panelId: string
  windowId: string
  key: string
  title: string
  params: Record<string, unknown>
  sessionId: string | null
  active: boolean
}

export type RemoteControlTabCommandDto =
  | { kind: 'opened'; panelId: string; windowId: string }
  | { kind: 'focused-existing'; panelId: string; windowId: string }
  | { kind: 'closed'; panelId: string; windowId: string }

/** One file a `files.list` matched and a controller may read. `version` is what each `files.read` must name. */
export interface RemoteControlFileEntryDto {
  name: string
  path: string
  size: number
  version: string
  sha256: string
}

/** A file the pattern matched but the source will not send. */
export interface RemoteControlFileSkippedDto {
  name: string
  path: string
  size: number
  reason: 'too-large'
}

export interface RemoteControlFilesListDto {
  sessionId: string
  /** The proven real directory the pattern was matched in. */
  directory: string
  pattern: string
  files: RemoteControlFileEntryDto[]
  skipped: RemoteControlFileSkippedDto[]
  totalBytes: number
}

export interface RemoteControlFileChunkDto {
  sessionId: string
  path: string
  version: string
  offset: number
  length: number
  totalSize: number
  eof: boolean
  base64: string
}

export interface RemoteControlTabOpenFileDto {
  kind: 'file-opened'
  panelId: string
  windowId: string
  path: string
}

/**
 * One target of a commit review. A string is a file, or a directory with everything below it. The
 * object names the depth: `empty` is the directory's own node (its property change) and nothing
 * below it, `infinity` is the same as the string. `checked: false` on an `infinity` target shows its
 * rows without checking them: an agent checks only its own files, and the person still sees the
 * other work of the project and may tick it.
 */
export type RemoteControlCommitPath = string
  | { path: string; depth: 'empty'; checked?: true }
  | { path: string; depth: 'infinity'; checked?: boolean }

export interface RemoteControlTabOpenCommitDto {
  kind: 'commit-opened'
  commitSessionId?: string
  panelId: string
  windowId: string
  scopeRoot: string
  messageApplied: boolean
}

export interface RemoteControlCommitStatusDto {
  paths?: readonly string[]
  /** Actual SVN change notifications from successful revisions; absent on older clients and Git. */
  committedPaths?: readonly string[]
  /** Selected changed nodes absent from SVN's successful publication receipt. Never retry the published revision automatically. */
  omittedPaths?: readonly string[]
  kind: 'commit-status'
  commitSessionId: string
  sessionId: string
  vcs: 'svn' | 'git'
  scopeRoot: string
  state: 'editing' | 'running' | 'committed' | 'failed' | 'cancelled' | 'external-closed'
  closed: boolean
  revision: string | null
  detail: string | null
}

export type RemoteControlErrorCode = typeof RemoteControlConst.errorCodes[number]

export interface RemoteControlError {
  code: RemoteControlErrorCode
  detail: string
  data?: Record<string, unknown>
}

export type RemoteControlStepResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RemoteControlError }

export interface RemoteControlSessionCreateDto {
  /**
   * `number` and `worktree` are absent from an older target, and absent where the session has none:
   * a session outside a catalog project carries no number, and one without a worktree no place.
   */
  session: SessionCreated
  tabOpen: RemoteControlStepResult<RemoteControlTabCommandDto> | null
  /**
   * Null when no group was asked for. A group that was asked for and could not be written is a
   * failure of its own step rather than of the create: the session exists, and refusing the call
   * over the section it was filed under would leave the caller holding a session it thinks it does
   * not have. The same shape and the same reason as `tabOpen` beside it.
   */
  groupAssign: RemoteControlStepResult<{ group: SessionGroup }> | null
}

export type RemoteControlSessionWorktreeDto = SessionWorktreeState

export interface RemoteControlSessionTranscriptDto {
  sessionId: string
  transcriptContentUntrusted: true
  reading: SessionTranscriptReading
}

/** A session's script runs; a log is output of a command, so it is untrusted text. */
export interface RemoteControlSessionScriptsDto extends SessionScriptsReading {
  logContentUntrusted: true
}

export interface RemoteControlTerminalPeekDto {
  sessionId: string
  snapshot: {
    type: 'terminal.snapshot'
    projection: Omit<
      Extract<TerminalFrame, { type: 'terminal.snapshot' }>['projection'],
      'raw' | 'screen'
    > & {
      screen: string
      screenTruncated: boolean
    }
  }
  terminalOutputUntrusted: true
}

export interface RemoteControlTerminalSendDto {
  sessionId: string
  accepted: true
  characterCount: number
  enter: boolean
}

/** `paste` wraps the text in bracketed-paste markers as one write; `typed` writes it raw. */
export type RemoteControlTerminalDeliverInput = 'paste' | 'typed'

/** What proved the submit: the user turn in the transcript, a queued row, a new busy hint, or Claude's echo. */
export type RemoteControlTerminalDeliverProof = 'transcript' | 'queued' | 'working' | 'echo'

/** What proved the composer took the text: the text itself, or a new collapsed-paste placeholder. */
export type RemoteControlTerminalDeliverComposeProof = 'text' | 'placeholder'

/**
 * The key that submitted the draft. `tab` only for `queue: true` on a Codex target that was busy at
 * ready time: Codex treats Enter during a running turn as a steer into that turn, and Tab queues.
 */
export type RemoteControlTerminalDeliverSubmitKey = 'enter' | 'tab'

export interface RemoteControlTerminalDeliverDto {
  sessionId: string
  accepted: true
  characterCount: number
  delivered: true
  input: RemoteControlTerminalDeliverInput
  composeProof: RemoteControlTerminalDeliverComposeProof
  proof: RemoteControlTerminalDeliverProof
  submitKey: RemoteControlTerminalDeliverSubmitKey
  readyAfterMs: number
  submittedAfterMs: number
}

export type RemoteControlTerminalDeliverStage = 'validate' | 'attach' | 'ready' | 'compose' | 'submit'

export type RemoteControlTerminalDeliverReason =
  | 'shell-session' | 'not-live'
  | 'dialog' | 'foreign-draft' | 'read-only' | 'in-flight'
  | 'not-ready'
  | 'text-not-visible'
  | 'draft-remains' | 'unproven'
  | 'disconnected' | 'reattached' | 'exited'
  | 'failed'

/** What `RemoteControlError.data` holds on a refused or failed delivery. Codes are the existing ones. */
export interface RemoteControlTerminalDeliverFailureData {
  stage: RemoteControlTerminalDeliverStage
  reason: RemoteControlTerminalDeliverReason
  typed: boolean
  entered: 0 | 1 | 2
  hint: AgentWorkHint | null
  composer: TerminalComposerState | null
}

export type RemoteControlEventKind = 'sessions.changed' | 'tabs.changed'

/**
 * What the activity log carries. `operation.completed` is every successful write, from any caller;
 * the others are the same changes the WebSocket stream names, plus commit reviews and a project todo
 * list that changed (`data.project`), also when the file changed on disk.
 */
export type RemoteControlActivityKind =
  | 'operation.completed' | 'sessions.changed' | 'tabs.changed' | 'commits.changed' | 'projectTodos.changed' | 'timedSessions.changed'

export interface RemoteControlActivityEntry {
  revision: number
  kind: RemoteControlActivityKind
  at: number
  data: Record<string, unknown>
}

/** `last` is the `after` of the next read. */
export interface RemoteControlActivityPage {
  entries: readonly RemoteControlActivityEntry[]
  last: number
  truncated: boolean
}

/** Who called: a process of this machine over HTTP, a paired computer, or this client's own window. */
export type RemoteControlCallerKind = 'local-cli' | 'remote-peer' | 'window'

export type RemoteControlOperationKind = 'read' | 'write'

/** The envelope of any registered operation, the client's own included, read without its typed map. */
export type RemoteControlAnswer =
  | {
      protocol: RemoteControlProtocol
      requestId: string | null
      operation: string | null
      operationId: string | null
      ok: true
      value: unknown
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string | null
      operation: string | null
      operationId: string | null
      ok: false
      error: RemoteControlError
    }

export interface RemoteControlCatalogEntryDto {
  name: string
  kind: RemoteControlOperationKind
  description: string
  /** The JSON Schema of the body, from the same schema the registry validates with. */
  inputSchema: unknown
}

export interface RemoteControlCallRecordDto {
  at: number
  /** Null for a request whose operation could not be read. */
  operation: string | null
  callerKind: RemoteControlCallerKind
  callerId: string
  ok: boolean
  code: RemoteControlErrorCode | null
  /** The library's own code behind `code`, where the operation named one. */
  sourceCode: string | null
  durationMs: number
}

export interface RemoteControlEventDto {
  revision: number
  kind: RemoteControlEventKind
  at: number
}

export type RemoteControlSocketOperation = typeof RemoteControlConst.socketOperations[number]

export type RemoteControlSocketRequest =
  | {
      protocol: RemoteControlProtocol
      requestId: string
      operation: 'events.subscribe'
      afterRevision?: number
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string
      operationId: string
      operation: 'terminal.attach'
      attachId: string
      sessionId: string
      size: { cols: number; rows: number } | null
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string
      operationId: string
      operation: 'terminal.input'
      attachId: string
      data: string
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string
      operationId: string
      operation: 'terminal.resize'
      attachId: string
      cols: number
      rows: number
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string
      operationId: string
      operation: 'terminal.active'
      attachId: string
      active: boolean
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string
      operationId: string
      operation: 'terminal.detach'
      attachId: string
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string
      operationId: string
      operation: 'terminal.pasteImage'
      attachId: string
      /** A PNG or JPEG as base64; the target saves it and answers the path the agent is pasted. */
      data: string
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string
      operationId: string
      operation: 'terminal.pasteFile'
      attachId: string
      /** The sender's id for one file; every chunk of it carries the same one. */
      uploadId: string
      fileName: string
      size: number
      offset: number
      /** This chunk as base64. The answer carries the saved path once the last byte has arrived. */
      data: string
    }

export type RemoteControlSocketResponse =
  | {
      protocol: RemoteControlProtocol
      type: 'response'
      requestId: string | null
      operation: RemoteControlSocketOperation | null
      operationId: string | null
      ok: true
      value: unknown
    }
  | {
      protocol: RemoteControlProtocol
      type: 'response'
      requestId: string | null
      operation: RemoteControlSocketOperation | null
      operationId: string | null
      ok: false
      error: RemoteControlError
    }
  | {
      protocol: RemoteControlProtocol
      type: 'event'
      event: RemoteControlEventDto
    }
  | {
      protocol: RemoteControlProtocol
      type: 'terminal.frame'
      attachId: string
      frame: TerminalFrame
      terminalOutputUntrusted: true
    }

export interface RemoteControlOperationMap {
  'system.hello': {
    request: Record<string, never>
    response: RemoteControlHelloDto
  }
  'system.status': {
    request: Record<string, never>
    response: RemoteControlStatusDto
  }
  /** Every operation this client offers, with its kind, description and the JSON Schema of its body. */
  'system.operations': {
    request: Record<string, never>
    response: { operations: readonly RemoteControlCatalogEntryDto[] }
  }
  /** The latest 100 calls of every caller, the window included, oldest first. */
  'system.calls': {
    request: Record<string, never>
    response: { calls: readonly RemoteControlCallRecordDto[] }
  }
  /**
   * The activity log after `after`, waiting at most `waitMs` (30 s) for a first entry. Local only:
   * the WebSocket `events.subscribe` stays the stream a paired computer and an older CLI read.
   */
  'system.events': {
    request: { after?: number; waitMs?: number }
    response: RemoteControlActivityPage
  }
  'projects.list': {
    request: { categoryId?: string; sort?: 'alpha' | 'recent' }
    response: RemoteControlProjectsDto
  }
  /** The catalog's roots as the settings edit them. */
  'projects.config': {
    request: Record<string, never>
    response: readonly CatalogCategoryDto[]
  }
  /** Replace the catalog's roots; every other section of the config stays as it is. */
  'projects.saveConfig': {
    request: { categories: readonly CatalogCategoryDto[] }
    response: Record<string, never>
  }
  'projects.categories': {
    request: Record<string, never>
    response: readonly CategoryInfo[]
  }
  /**
   * One category's projects with its groups, as the launcher draws them. `projects.list` flattens
   * the groups for an older peer; this read keeps them.
   */
  'projects.listing': {
    /** `fresh` reads the category root again instead of the listing cached for 30 s. */
    request: { categoryId: string; sort: 'alpha' | 'recent'; fresh?: boolean }
    response: ProjectListResult
  }
  /** The provider conversations of one project, Claude and Codex. */
  'projects.sessions': {
    request: { categoryId: string; projectName: string }
    response: ProjectSessionsResult
  }
  'projects.create': {
    request: { categoryId: string; name: string; virtualFolderPrefix: string | null }
    response: ProjectEntry
  }
  /** Rename the directory and carry its Claude and Codex history along. */
  'projects.rename': {
    request: { categoryId: string; oldName: string; newName: string }
    response: RelocationReport
  }
  'projects.movePrefix': {
    request: { categoryId: string; name: string; targetPrefix: string | null }
    response: RelocationReport
  }
  'projects.archive': {
    request: { categoryId: string; name: string }
    response: RelocationReport
  }
  /** What a delete would remove, and the token that alone can confirm it, for five minutes. */
  'projects.deletePreview': {
    request: { categoryId: string; name: string }
    response: DeletePreview
  }
  /** Delete the project and its histories; only a preview's token names what goes. */
  'projects.delete': {
    request: { token: string }
    response: DeleteReport
  }
  'sessions.list': {
    request: Record<string, never>
    response: Omit<SessionsSnapshot, 'sessions'> & {
      /** Source-owned titles and ordering. Older controllers omit this field. */
      sessionGroups?: readonly import('../sessionManager/sessionGroups').SessionGroupDefinition[]
      // Older controllers omit group, callerOperationId and uncommitted; current controllers always send group
      // and callerOperationId (null for none), and send uncommitted once the tracker has decided the session.
      sessions: readonly (Omit<SessionInfo, 'callerOperationId'>
        & {
          group?: SessionGroup | null
          callerOperationId?: string | null
          uncommitted?: import('../sessionUncommitted/sessionUncommitted.types').SessionUncommittedCounts
        })[]
    }
  }
  'sessions.create': {
    request: { spec: SessionCreateSpec; openTab?: boolean; group?: SessionGroup }
    response: RemoteControlSessionCreateDto
  }
  'sessions.reopen': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string }
  }
  /**
   * `expect: 'stop'` finishes only a session whose next Finish step is the stop, and refuses any
   * other step with `conflict` (source code `live-refused`): a script that means to stop a running
   * session never starts the Finish Commit of one that ended meanwhile. An older target refuses the
   * key, so a caller sends it only to a target that offered `sessions.worktree`.
   *
   * A worktree whose project declares `scripts.after` runs them first: that press answers success
   * at once and merges nothing, and the Finish continues by itself once they pass. Commands this
   * machine has not agreed to are refused with their `setup` agreement in `data`; the caller repeats
   * the request with that `hash` as `acknowledgeSetup`. Only a target that asked ever meets the key;
   * the CLI sends it only to a target that offers `sessions.scripts`.
   */
  'sessions.finalize': {
    request: { session: RemoteControlSessionSelector; expect?: 'stop'; acknowledgeSetup?: string }
    response: { sessionId: string }
  }
  /**
   * The window's Finish of an agent session in a main copy. Without `mainChoice`, a session with
   * changes of its own waits in Session actions (`choose`); any other stops (`stopped`). With it, a
   * press of that section: a commit types the configured command into the session and commits
   * nothing itself. Local only; `sessions.finalize` stays the plain stop for every other caller.
   */
  'sessions.finishMain': {
    request: { session: RemoteControlSessionSelector; mainChoice?: import('../sessionManager/sessionManagerApi.types').SessionMainFinishChoice }
    response: { sessionId: string; outcome: import('../sessionManager/sessionManagerApi.types').SessionMainFinishOutcome }
  }
  /** Retries a failed Continue-in-main-copy switch from its failed step. Local only. */
  'sessions.retryContinuation': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string }
  }
  /** Starts a new linked main-copy session after a refused conversation move. Local only. */
  'sessions.startLinkedContinuation': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string; createdSessionId: string }
  }
  /**
   * One Jamat tool call of `jamat-mcp`, bound to its task by the token in the body. Local only,
   * mutating; a refusal is an answer with `ok: false` that the model reads.
   */
  'agentTasks.tool': {
    request: AgentTaskToolRequest
    response: AgentTaskToolAnswer
  }
  /** Every agent task of this computer, newest first; granted to paired peers (D17). */
  'agentTasks.list': {
    request: Record<string, never>
    response: { tasks: AgentTaskInfo[] }
  }
  /** One task and at most 256 of its events after `afterSeq` (0 reads from the start). */
  'agentTasks.read': {
    request: { taskId: string; afterSeq?: number }
    response: { info: AgentTaskInfo; events: AgentTaskEvent[] }
  }
  /** Answers one pending question; the first answer wins and a later one is `conflict` naming the first caller. */
  'agentTasks.answer': {
    request: { taskId: string; requestId: string; text: string }
    response: { state: AgentTaskState }
  }
  /** Allows or denies one pending tool permission; the first answer wins. */
  'agentTasks.permission': {
    request: { taskId: string; requestId: string; allow: boolean }
    response: { state: AgentTaskState }
  }
  'agentTasks.cancel': {
    request: { taskId: string }
    response: { state: AgentTaskState }
  }
  /**
   * Moves a task, running or ended, into a PTY session on this computer that resumes its
   * conversation under the task id (D13, D14). A conversation a live terminal owns answers that
   * terminal's session and starts nothing. A window caller is shown the session's tab.
   */
  'agentTasks.openInTerminal': {
    request: { taskId: string }
    response: { sessionId: string }
  }
  /**
   * One session's worktree, read from its record: where it stands, where it went once removed, the
   * SVN finish that runs, the last outcome, the cleanup and the receipts of the SVN commits made from
   * its commit split or into its worktree. A session without a worktree answers its receipts too; a
   * build before 3.11 leaves `receipts` out. Its capability is also the version marker
   * of `worktree.owner` and `worktree.removeWhenEnded` on a create and of `expect` on a finalize.
   */
  'sessions.worktree': {
    request: { session: RemoteControlSessionSelector }
    response: RemoteControlSessionWorktreeDto
  }
  /**
   * Delete an ended record from the list, the tree's Remove. A live runtime is refused with
   * `conflict` rather than stopped: ending work is a separate decision this operation never takes.
   * A worktree is left on disk, as the tree's Remove leaves it.
   *
   * `erase` also deletes what this computer keeps of an agent session's conversation: the agent's
   * transcript and history, Jamat's files of the session and the copies of its record in the
   * recovery points. Local only; `erasure` says what went and what stayed.
   */
  'sessions.remove': {
    request: { session: RemoteControlSessionSelector; erase?: true }
    response: { sessionId: string; erasure?: SessionErasure }
  }
  /**
   * The Finish overlay's Discard: the worktree goes and nothing is brought home, uncommitted work
   * included. A running session or a finish in progress is refused with `conflict`. Local only, as
   * the overlay offers it only on this computer.
   */
  'sessions.discardWorktree': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string }
  }
  /**
   * One press of the Finish dialog on an SVN worktree: Commit, Keep or Discard. It answers once the
   * action is written; the stages go on in the client and are read with `sessions.worktree`.
   * `actionId` is null where nothing goes on. A session that still works is refused with `conflict`
   * (source code `session-working`) until the caller sends `confirmWorking`; an agreement to the
   * project's checks travels as `acknowledgeSetup`. A Git worktree takes `discard` only. `agent` with
   * Commit on a Finish that waits on its conflicts starts the merger for what is left (Resolve with
   * agent); Commit while the merger works is Check again. Local only.
   */
  'sessions.finishWorktree': {
    request: {
      reviewVersion?: number
  repositories?: import('../worktrees/worktreeState').WorktreeRepositoryReview[]
      messageSource?: import('../svn/svnCommitMessageCheck').CommitMessageSource
      acknowledgedFindings?: import('../svn/svnCommitMessageCheck').CommitMessageFinding[]
      session: RemoteControlSessionSelector
      choice: 'commit' | 'discard' | 'keep' | 'remove'
      acknowledgeSetup?: string
      selection?: string[]
      message?: string
      confirmWorking?: true; reviewCorrection?: true; overrideChecks?: true; refreshPreparation?: true; confirmEnvironment?: true; repairLock?: true; keepWaiting?: true; stopStep?: import('../worktrees/worktreeFinish').WorktreeLimitedRole
      /** Blocked removal only (local window click): stop exactly these PIDs with a birth check before retrying. */
      stopHolders?: import('../sessionManager/sessionManagerApi.types').WorktreeHolderTarget[]
      /** `remove` only (local window click): exact unpublished path list confirmed by the person (D18). */
      confirmUnpublished?: string[]
      /** `commit` only (local window click): pinned external mount whose edits are saved and reverted (D29). */
      dropExternalEdits?: string
      /** With an approved selection: how Finish ends (`remove` | `keep` | `continue`). */
      ending?: import('../worktrees/worktreeExecution').FinishEnding
      /** Older peers only: maps to `ending: 'keep'`. */
      keepWorktree?: true
      agent?: true
      /** Discard only: why the worker asks the person to discard the worktree. */
      reason?: string
    }
    response: { sessionId: string; actionId: string | null; joined?: true }
  }
  /**
   * UPDATE of a main copy as an action of the selected session: a landed row updates the main copy
   * its worktree was cut from, any other session the main copy it works in. The runs (`svn update`,
   * the conflict resolver, `svn diff` of what it resolved) are children of that session. Live
   * sessions in the main copy refuse it with `conflict` (source code `live-sessions`, the sessions
   * in `data.liveSessions`) until `confirmLive` names exactly them. Local only.
   */
  'sessions.updateMain': {
    request: { session: RemoteControlSessionSelector; confirmLive?: string[]; keepWaiting?: true; deferQueued?: true; excludeFromBackups?: string }
    response: { sessionId: string; actionId: string; queuedBehind?: string }
  }
  /**
   * Restores saved main-copy overlap edits from a recorded UPDATE backup without overwriting files
   * modified after the update (D22, S12).
   */
  'sessions.restoreBackup': {
    request: { session: RemoteControlSessionSelector; actionId?: string }
    response: { restored: string[]; skippedNewer: string[] }
  }
  /**
   * Accepts an unproven landed row without proving it in the main copy, recording
   * `"published, not proven in the main copy"` (`landing: 'accepted'`) on the durable result (D23, S13).
   */
  'sessions.acceptLanded': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string; landing: 'accepted' }
  }
  /**
   * Deletes an excluded-only leftover of a deleted landed path inside the main copy after proving
   * it removable again at press time (D23, S13).
   */
  'sessions.deleteLeftover': {
    request: { session: RemoteControlSessionSelector; path: string; confirm: readonly string[] }
    response: { sessionId: string; deleted: string }
  }
  /**
   * Dormant wire capability for older peers. Always refuses with review-unavailable; current
   * Finish reviews use the versioned source Session actions draft. Retire at the supported peer floor.
   */
  'sessions.worktreeReview': {
    request: { session: RemoteControlSessionSelector }
    response: { commitSessionId: string; scopeRoot: string }
  }
  /**
   * The full conflict list of an SVN action: its summary and every entry with its description, its
   * state and its options; a review or resolver run names its parent's action through `--self`. A
   * session without a conflict set answers `not-found`. Local only. Its capability is the version
   * marker of every conflict key that follows.
   */
  'sessions.sync': {
    request: { session: RemoteControlSessionSelector }
    response: import('../sessionManager/sessionManagerApi.types').SessionWorktreeSyncResult
  }
  'sessions.conflicts': {
    request: { session: RemoteControlSessionSelector }
    response: SessionConflictList
  }
  /**
   * One option on one conflicted path of an SVN Finish that waits on its conflicts: the path as
   * `sessions conflicts` lists it, an option its entry admits. Jamat saves what the option moves,
   * replaces or resolves away first, runs it step by step and journals each step; a failed step is
   * resumed by the next call. An option that loses incoming work (`keep-mine` of an add) answers
   * `conflict` with source code `person-only` unless the window sends `confirm`. A running action
   * answers `conflict` (`merge-pending`); an unknown path or an option the path does not admit
   * `operation-failed` (`invalid-spec`). The Finish goes on only with Check again. A run's `--self`
   * settles its parent's path as the agent. Local only, mutating.
   */
  'sessions.resolveConflict': {
    request: {
      session: RemoteControlSessionSelector
      path: string
      /** Which conflict of the path, where it holds a text and a property conflict that are both open. */
      kind?: SvnConflictKind
      /** Conflict occurrence UUID (WS-CNF-08, #67): refuses stale confirmations if another occurrence replaced it. */
      occurrenceId?: string
      option: SvnConflictOption
      confirm?: true
    }
    response: SessionConflictResolved
  }
  /**
   * One option for several conflicted paths in one call: `paths` as `sessions conflicts` lists them,
   * or `all` open paths no Jamat rule covers. Every path is checked before the first is settled; an
   * unknown or settled path, a path holding two open conflicts without `kind`, or (with `all`) a path
   * that does not admit the option answers `operation-failed` (`invalid-spec`) and settles nothing.
   * Each path is then settled as `sessions.resolveConflict` settles it; the first refusal stops the
   * call with that refusal, its detail naming the paths settled before it. An option that loses
   * incoming work needs `confirm: true` from the window; the CLI has no confirm flag. Local only, mutating.
   */
  'sessions.resolveConflicts': {
    request: {
      session: RemoteControlSessionSelector
      paths: string[] | 'all'
      kind?: SvnConflictKind
      option: SvnConflictOption
      confirm?: true
    }
    response: SessionConflictsResolved
  }
  /**
   * Delegate one open conflict occurrence of an SVN Finish to the session's agent (Let agent decide),
   * authorizing the worker or merger to choose any admitted option including keep-mine. Local window only, mutating.
   */
  'sessions.delegateConflict': {
    request: {
      session: RemoteControlSessionSelector
      path: string
      kind?: SvnConflictKind
    }
    response: SessionConflictDelegated
  }
  /**
   * Opens a visible agent terminal as a `worker` child of a waiting SVN Finish, Discard, or failed
   * UPDATE resolver, briefed on why it waits; reuses an already-live helper terminal for the same
   * action. Its terminal tab opens. Local only, mutating.
   */
  'sessions.solveWithAgent': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string; tabTitle: string; tabOpen: RemoteControlSessionCreateDto['tabOpen'] }
  }
  /**
   * Reports that the linked Solve-with-agent helper terminal finished its repair, attaches its four
   * answers to Session actions and repeats the waiting step when safe. Refuses reports from another
   * session, for another action, or for an older wait without modifying state. Local only, mutating.
   */
  'sessions.reportWaitHelper': {
    request: {
      session: RemoteControlSessionSelector
      helperSessionId: string
      actionId: string
      waitAt: number
      cause: string
      changed: string
      nextPress: string
      avoidance: string
    }
    response: import('../sessionManager/sessionManagerApi.types').SvnWaitHelperReportResult
  }
  /**
   * Ends an SVN Finish that has published nothing yet and leaves the worktree and its worker as they
   * are, so the session goes on working; the next Finish starts again with a sync. After the commit
   * started it answers `operation-failed` (`person-only`); an agent cannot take back a Finish the
   * person holds. Mutating.
   */
  'sessions.backToWork': {
    request: { session: RemoteControlSessionSelector; confirmStoppedRunId?: string }
    response: { sessionId: string; actionId: string | null }
  }
  /** Local only. Its capability marks support for SessionCreateSpec.notify. */
  'sessions.notifies': {
    request: { sessionId?: string }
    response: { notifies: SessionNotifyDto[] }
  }
  /**
   * The sessions whose parent link names `sessionId`, with their kind and `sameProject`. Local only.
   * Its capability marks support for SessionCreateSpec.parent.
   */
  'sessions.children': {
    request: { sessionId: string }
    response: { children: SessionChildInfo[] }
  }
  /**
   * Set, change or clear a session's parent link after creation; `null` clears it. The parent must
   * exist on the owning computer, cannot be a script run, and cannot be the session itself or any of
   * its descendants. Answered from the snapshot with the computed `sameProject`. Its capability also
   * marks support for `parent.kind = 'subsession'` on `sessions.create`.
   */
  'sessions.parent': {
    request: {
      session: RemoteControlSessionSelector
      parent: { sessionId: string; kind: SessionParentKind } | null
    }
    response: {
      sessionId: string
      parent: { sessionId: string; kind: SessionParentKind; sameProject: boolean } | null
    }
  }
  /**
   * The durable results of SVN worktrees, also of sessions removed since: every Finish, Discard, Keep
   * and cleanup that ended one, oldest first. `tag` matches the create's `worktree.tag`, `sessionId`
   * the session the worktree belonged to. Its capability is also the version marker of
   * `worktree.tag` and `worktree.notify` on a create. Local only.
   */
  'sessions.worktreeResults': {
    request: { tag?: string; sessionId?: string; unacknowledged?: true }
    response: { results: WorktreeResultDto[] }
  }
  /** The caller read a result and acted on it: it goes a day later instead of after 30. Local only. */
  'sessions.acknowledgeWorktreeResult': {
    request: { actionId: string }
    response: { actionId: string }
  }
  /**
   * A worker's commit message, stored for its worktree root (or the working copy of its directory)
   * under its session; nothing opens and nothing is committed. The review of that worktree starts
   * with it. A message a person already wrote there is refused with `conflict` (source code
   * `message-edited`). A worktree root's message under another prefix than it publishes under is
   * refused with `message-unchecked`, before and after its Finish built the review. `findings` are
   * the review's hints on the stored text. `jamat-v3 commit propose --self` is its caller. Local only.
   * `actions` are the proposal's commit actions (`{ id, kind, title, payload }`, at most 20, at most
   * 16 KiB); an unknown kind or a payload its handler refuses is refused with `invalid-spec` and
   * nothing is stored. Without `actions` the proposal keeps the actions it has.
   */
  'sessions.proposeCommit': {
    request: { session: RemoteControlSessionSelector; message: string; directory?: string; actions?: unknown[]; ending?: import('../worktrees/worktreeExecution').FinishEnding }
    response: { scopeRoot: string; findings?: string[] }
  }
  /**
   * The row's Retry setup after a failed install. An unacknowledged setup is refused with its
   * `setup` agreement in `data`; the caller repeats the request with that `hash` as `acknowledgeSetup`.
   */
  'sessions.retrySetup': {
    request: { session: RemoteControlSessionSelector; acknowledgeSetup?: string }
    response: { sessionId: string }
  }
  /**
   * Removes an SVN worktree once the session's process ended, judged at the next pass. It never
   * removes changes or a commit the main copy lacks: those keep the worktree with the reason in
   * `sessions.worktree`. A `kept` worktree is judged again only after this request.
   */
  'sessions.cleanupWorktree': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string }
  }
  'sessions.transcript': {
    request: { session: RemoteControlSessionSelector }
    response: RemoteControlSessionTranscriptDto
  }
  /**
   * The script runs of a session, newest first, rows and history together. With `runId`, also the
   * tail of that run's saved log; a run still going answers `log: null` with `logDetail`, and its
   * terminal is the place to read it. Local only.
   */
  'sessions.scripts': {
    request: { session: RemoteControlSessionSelector; runId?: string }
    response: RemoteControlSessionScriptsDto
  }
  'sessions.clearActions': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string }
  }
  /**
   * Run one shell command for a running session, as its child, judged by its exit code. It runs
   * through the Host, outside the caller's own sandbox. Local only; read the verdict with
   * `sessions.scripts`.
   */
  'sessions.runScript': {
    request: { session: RemoteControlSessionSelector } & SessionScriptRequest
    /** `reused` for a service only; an older controller answers without it. */
    response: { sessionId: string; runId: string; reused?: boolean }
  }
  /** Stop one running inner run of this session. Local only; also marks a controller that takes `kind`. */
  'sessions.stopScript': {
    request: { session: RemoteControlSessionSelector; runId: string }
    response: { sessionId: string; runId: string }
  }
  /** Fork the session's conversation into a new session; `name` replaces the name the fork would take. */
  'sessions.fork': {
    request: { session: RemoteControlSessionSelector; name?: string }
    response: { sessionId: string; tabTitle: string }
  }
  /** Stop what runs and resume the same conversation in a fresh process. */
  'sessions.switchAccount': {
    request: { session: RemoteControlSessionSelector; accountId: string }
    response: { sessionId: string }
  }
  'sessions.restart': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string }
  }
  /** The details dialog's Save: name, note and colour as one write. */
  'sessions.setDetails': {
    request: { session: RemoteControlSessionSelector; update: SessionDetailsUpdate }
    response: SessionDetailsSaved
  }
  /** Take a runtime the Host runs and no record names into the list. */
  'sessions.adoptOrphan': {
    request: { runtimeSessionId: string }
    response: { runtimeSessionId: string }
  }
  /** The session written down for a second agent: machine, agent, conversation id, directory, transcript. */
  'sessions.reference': {
    request: { session: RemoteControlSessionSelector }
    response: { text: string }
  }
  /** The sessions of this list that ran a provider conversation in one project. */
  'sessions.historyReferences': {
    request: { directory: SessionHistoryOpenSpec['directory'] }
    response: { references: SessionHistoryReference[] }
  }
  /** Open a provider conversation from the project history as a session, resumed or forked. */
  'sessions.openHistory': {
    request: { spec: SessionHistoryOpenSpec }
    response: { sessionId: string; tabTitle: string }
  }
  /** The number the next session of a project would take; takes nothing. */
  'sessions.nextNumber': {
    request: { projectPath: string }
    response: { token: string }
  }
  /** Where a worktree of a directory would stand, its owner and the number its session would take; takes nothing. */
  'sessions.worktreePreview': {
    request: { directory: SessionWorktreeDirectory }
    response: SessionWorktreePreview
  }
  /** Take the next number of a project for a session about to be created. */
  'sessions.allocateNumber': {
    request: { projectPath: string }
    response: { token: string }
  }
  /** The Host as this client sees it, without its token. */
  'host.status': {
    request: Record<string, never>
    response: HostDebugStatus
  }
  /** One `GET /hello` to the Host, timed. */
  'host.ping': {
    request: Record<string, never>
    response: HostPingResult
  }
  'host.start': {
    request: Record<string, never>
    response: Record<string, never>
  }
  /**
   * Refused unless the running Host is the one the caller saw, so a stale press stops nothing new.
   * `warnings` names what the old Host could not stop; those processes may still run.
   */
  'host.restart': {
    request: { expectedHostInstanceId: string }
    response: HostStopWarnings
  }
  'host.stop': {
    request: { expectedHostInstanceId: string }
    response: HostStopWarnings
  }
  /**
   * What a session LOOKS like after it exists, which a create could already say and nothing could
   * say afterwards. The caller they are for is a scheduler: a worker that finishes its automatic
   * work and starts waiting for a person has become a different kind of session, and the tree is
   * where a person reads that. Naming it at birth and never again means the row goes on claiming
   * what the session was.
   *
   * Both name the value rather than toggling it, so repeating a request is the same as sending it
   * once. `color` has no way to say "no colour": clearing one is a person's gesture in the menu and
   * no caller has asked for it.
   */
  /** `null` takes the colour away, as the row menu's None does; an older target refuses it. */
  'sessions.color': {
    request: { session: RemoteControlSessionSelector; color: SessionColorName | null }
    response: { sessionId: string; color: SessionColorName | null }
  }
  /**
   * A bot's state of a session, drawn as a chip in its row; `null` clears it and keeps the note.
   * A repeated write changes nothing and announces nothing. The colour and section stay as they are.
   */
  'sessions.automation': {
    request: { session: RemoteControlSessionSelector; state: AutomationState | null }
    response: { sessionId: string; automationState: AutomationState | null }
  }
  'sessions.group': {
    request: { session: RemoteControlSessionSelector; group: SessionGroup }
    response: { sessionId: string; group: SessionGroup }
  }
  /**
   * The person's note about a session, and the one field of a session with a read of its own.
   *
   * It is what a caller writes in order to be READ - by the person hovering the row, and by the
   * next pass of the same automation - so it is the one field where "what does it say now" is a
   * question worth a round trip of its own rather than a filter over `sessions.list`.
   *
   * `null` in `setNote` clears it, which `color` deliberately has no way to say: a colour is a mark
   * somebody chose and takes away by hand, while a note that is no longer true is worse than no
   * note. The stored value is answered back by both, trimmed the way the record holds it.
   */
  'sessions.note': {
    request: { session: RemoteControlSessionSelector }
    response: { sessionId: string; note: string | null }
  }
  'sessions.setNote': {
    request: { session: RemoteControlSessionSelector; note: string | null }
    response: { sessionId: string; note: string | null }
  }
  'agents.describe': {
    request: Record<string, never>
    response: RemoteControlAgentsDto
  }
  'accounts.list': {
    request: { excludeAccount?: { agentId: 'claude' | 'codex' | 'antigravity'; accountId: string } }
    response: readonly AccountView[]
  }
  'tabs.list': {
    request: Record<string, never>
    response: { tabs: readonly RemoteControlTabDto[] }
  }
  'tabs.open': {
    request: { session: RemoteControlSessionSelector }
    response: RemoteControlTabCommandDto
  }
  'tabs.openFile': {
    request: { session: RemoteControlSessionSelector; path: string }
    response: RemoteControlTabOpenFileDto
  }
  /**
   * The regular files a path names on this computer: one file, every file directly in a directory,
   * or the files of a directory whose names match a `*`/`?` pattern in the last segment. A relative
   * path is resolved against the session's working directory; nothing outside the filesystem root
   * of that directory is listed.
   */
  'files.list': {
    request: { session: RemoteControlSessionSelector; path: string }
    response: RemoteControlFilesListDto
  }
  /** One chunk of a file `files.list` named, proved again and refused when its version changed. */
  'files.read': {
    request: { session: RemoteControlSessionSelector; path: string; version: string; offset: number; length: number }
    response: RemoteControlFileChunkDto
  }
  'tabs.openCommit': {
    request: { session: RemoteControlSessionSelector; vcs: 'svn' | 'git'; scope?: string; paths?: readonly RemoteControlCommitPath[]; message?: string }
    response: RemoteControlTabOpenCommitDto
  }
  'tabs.commitStatus': {
    request: { commitSessionId: string }
    response: RemoteControlCommitStatusDto
  }
  'tabs.cancelCommit': {
    request: { commitSessionId: string }
    response: RemoteControlCommitStatusDto
  }
  'tabs.focus': {
    request: { panelId: string }
    response: RemoteControlTabCommandDto
  }
  'tabs.close': {
    request: { panelId: string }
    response: RemoteControlTabCommandDto
  }
  'terminal.peek': {
    request: { session: RemoteControlSessionSelector; cols?: number; rows?: number; timeoutMs?: number }
    response: RemoteControlTerminalPeekDto
  }
  'terminal.send': {
    request: {
      session: RemoteControlSessionSelector
      text: string
      enter?: boolean
      timeoutMs?: number
    }
    response: RemoteControlTerminalSendDto
  }
  'terminal.deliver': {
    request: {
      session: RemoteControlSessionSelector
      text: string
      input?: RemoteControlTerminalDeliverInput
      readyTimeoutMs?: number
      submitTimeoutMs?: number
      /** Queue behind a busy Codex turn with Tab instead of steering it with Enter. Default false. */
      queue?: boolean
    }
    response: RemoteControlTerminalDeliverDto
  }
}

export interface RemoteControlLocalOperationMap {
  'remote.computers.list': {
    request: Record<string, never>
    response: RemoteControlComputersDto
  }
  'remote.pairing.export': {
    request: Record<string, never>
    response: RemoteControlPeerPairingBundle
  }
  /**
   * The bundle and nothing else. Taking another computer in grants ONE direction - this computer
   * may reach that one - and what that computer may do here is the target's own to allow, at its
   * own dialog, so there is no right left for this body to carry.
   */
  'remote.pairing.import': {
    request: { bundle: RemoteControlPeerPairingBundle }
    response: RemoteControlPeerProfile
  }
}

/**
 * The map is closed in BOTH directions.
 *
 * The indexed access below already refuses an operation the map has no entry for. This refuses the
 * other way round: an entry that is no longer an operation, which would otherwise sit here forever
 * describing a request nobody can send. It is a type alias with no runtime part; the constraint is
 * the whole of it, and it fails at this declaration rather than somewhere downstream.
 */
export type RemoteControlOperationMapIsClosed<
  K extends RemoteControlOperation = keyof RemoteControlOperationMap,
> = K

export type RemoteControlRequestBody<K extends RemoteControlOperation> =
  RemoteControlOperationMap[K]['request']
export type RemoteControlResponseBody<K extends RemoteControlOperation> =
  RemoteControlOperationMap[K]['response']

/** The same closure for the local map, for the same reason. */
export type RemoteControlLocalOperationMapIsClosed<
  K extends RemoteControlLocalOperation = keyof RemoteControlLocalOperationMap,
> = K

export type RemoteControlLocalRequestBody<K extends RemoteControlLocalOperation> =
  RemoteControlLocalOperationMap[K]['request']
export type RemoteControlLocalResponseBody<K extends RemoteControlLocalOperation> =
  RemoteControlLocalOperationMap[K]['response']

export type RemoteControlRequest<K extends RemoteControlOperation = RemoteControlOperation> =
  K extends RemoteControlOperation
    ? {
        protocol: RemoteControlProtocol
        requestId: string
        operation: K
        operationId?: string
        body: RemoteControlRequestBody<K>
      }
    : never

export type RemoteControlRequestUnion = {
  [K in RemoteControlOperation]: RemoteControlRequest<K>
}[RemoteControlOperation]

export type RemoteControlLocalRequest<
  K extends RemoteControlLocalOperation = RemoteControlLocalOperation,
> = K extends RemoteControlLocalOperation
  ? {
      protocol: RemoteControlProtocol
      requestId: string
      operation: K
      operationId?: string
      body: RemoteControlLocalRequestBody<K>
    }
  : never

export type RemoteControlLocalRequestUnion = {
  [K in RemoteControlLocalOperation]: RemoteControlLocalRequest<K>
}[RemoteControlLocalOperation]

export type RemoteControlResponse<K extends RemoteControlOperation = RemoteControlOperation> =
  | {
      protocol: RemoteControlProtocol
      requestId: string | null
      operation: K | null
      operationId: string | null
      ok: true
      value: RemoteControlResponseBody<K>
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string | null
      operation: K | null
      operationId: string | null
      ok: false
      error: RemoteControlError
    }

export type RemoteControlLocalResponse<
  K extends RemoteControlLocalOperation = RemoteControlLocalOperation,
> =
  | {
      protocol: RemoteControlProtocol
      requestId: string | null
      operation: K | null
      operationId: string | null
      ok: true
      value: RemoteControlLocalResponseBody<K>
    }
  | {
      protocol: RemoteControlProtocol
      requestId: string | null
      operation: K | null
      operationId: string | null
      ok: false
      error: RemoteControlError
    }

export interface RemoteControlSessionCandidate {
  sessionId: string
  number: string | null
  tabTitle: string
  project: SessionInfo['project']
}
