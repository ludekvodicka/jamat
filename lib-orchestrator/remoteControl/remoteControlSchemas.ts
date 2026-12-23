import { z } from 'zod'
import { worktreeRepositoryReviewSchema } from '../sessionManager/worktreeReviewSchema'

import { SessionTitle } from '../sessionManager/records/sessionTitle'
import { SessionColors } from '../sessionManager/sessionColors'
import { AutomationStates } from '../sessionManager/automationStates'
import { SessionSourceFacets } from '../sessionManager/sessionSourceFacets'
import { SessionTicketFacets } from '../sessionManager/sessionTicketFacets'
import { SessionTimedFacets } from '../sessionManager/sessionTimedFacets'
import { SessionGroups } from '../sessionManager/sessionGroups'
import { SessionLimits } from '../sessionManager/sessionLimits'
import type { AutomationState, SessionColorName, SessionGroup, SessionParentKind, SessionSourceFacet, SessionTicketFacet, SessionTimedFacet } from '../sessionManager/sessionManagerApi.types'
import type { RemoteControlOperation, RemoteControlRequestBody } from './remoteControlApi.types'
import { RemoteControlDeliverConst, RemoteControlFilesConst } from './remoteControlProtocol'

/**
 * The pieces every body is built from. Each carries the sentence a caller reads, and the registry puts
 * the field's path in front of it, so `spec.agent.mode: agent mode is invalid` names where it went wrong.
 */
export class RemoteControlZod {
  static readonly idLengthConst = 256
  static readonly pathLengthConst = 32_768

  /** Non-empty text: an id, a path, a name. */
  static text(maximum: number = RemoteControlZod.idLengthConst): z.ZodString {
    return z.string({ error: 'must be a string' })
      .min(1, { error: 'must not be empty' })
      .max(maximum, { error: `exceeds ${maximum} characters` })
  }

  /** Text that may be empty: a prompt, a terminal line. */
  static string(maximum: number): z.ZodString {
    return z.string({ error: 'must be a string' }).max(maximum, { error: `exceeds ${maximum} characters` })
  }

  static integer(minimum: number, maximum: number): z.ZodNumber {
    const error = `must be an integer from ${minimum} to ${maximum}`
    return z.number({ error }).int({ error }).min(minimum, { error }).max(maximum, { error })
  }

  static boolean(): z.ZodBoolean {
    return z.boolean({ error: 'must be a boolean' })
  }

  /** A body with nothing in it, and nothing in it is the assertion: an unknown key is refused. */
  static empty(): z.ZodType<Record<string, never>> {
    return z.strictObject({}) as unknown as z.ZodType<Record<string, never>>
  }

  /**
   * A value whose owner validates it field by field, such as a config section: the body proves only
   * that it is an object, and the owner's refusal names the field it cannot store.
   */
  static ownedObject<T>(): z.ZodType<T> {
    return z.custom<T>((value) => typeof value === 'object' && value !== null && !Array.isArray(value), {
      error: 'must be an object',
    })
  }

  /** The library's own list, so the validator, the CLI parser and the lifecycle refuse the same set. */
  static color(): z.ZodType<SessionColorName> {
    return z.custom<SessionColorName>(SessionColors.isName, {
      error: `must be one of ${SessionColors.namesConst.join(', ')}`,
    })
  }

  static automationState(): z.ZodType<AutomationState> {
    return z.custom<AutomationState>(AutomationStates.isState, {
      error: `must be one of ${AutomationStates.allConst.join(', ')}`,
    })
  }

  /** The library's facet guard, so the wire, the lifecycle and every reader refuse the same facets. */
  static ticketFacet(): z.ZodType<SessionTicketFacet> {
    return z.custom<SessionTicketFacet>(SessionTicketFacets.isFacet, {
      error: `must be a ticket facet: 1 to ${SessionTicketFacets.ticketsMaxConst} tickets, a stage, a group and a plan or null`,
    })
  }

  /** The library's source facet guard, as for the ticket facet. */
  static sourceFacet(): z.ZodType<SessionSourceFacet> {
    return z.custom<SessionSourceFacet>(SessionSourceFacets.isFacet, {
      error: 'must be a source facet: kind plan or task, an absolute file path, a label or null and a caller or null',
    })
  }

  /** The library's timedSession facet guard, as for the ticket and source facets. */
  static timedFacet(): z.ZodType<SessionTimedFacet> {
    return z.custom<SessionTimedFacet>(SessionTimedFacets.isFacet, {
      error: 'must be a timedSession facet: scheduleId, runId and scheduleName',
    })
  }

  /** Only the shape: whether this computer has the group is the client's answer, naming those it has. */
  static group(): z.ZodType<SessionGroup> {
    return z.custom<SessionGroup>(SessionGroups.isId, { error: `is invalid: ${SessionGroups.idRuleConst}` })
  }

  static readonly sessionSelector = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('sessionId'), sessionId: RemoteControlZod.text() }),
    z.strictObject({
      kind: z.literal('number'),
      number: RemoteControlZod.text(SessionTitle.numberCharactersConst).refine(SessionTitle.isSelectorNumber, {
        error: 'must be a session number, a reference id such as "i34" or "F1-9", or their hyphenated combination (e.g. "218-i34", "148-F1-9", "014-015", "218-219-i34")',
      }),
    }),
  ], { error: 'session selector kind must be sessionId or number' })

  static sessionBody(): z.ZodType<{ session: z.infer<typeof RemoteControlZod.sessionSelector> }> {
    return z.strictObject({ session: RemoteControlZod.sessionSelector })
  }

  /**
   * Every issue with its path, joined. A caller fixing a body reads each wrong field in one answer
   * rather than one per round trip.
   */
  static problemOf(error: z.ZodError, operation: string): string {
    return error.issues.map((issue) => {
      const path = issue.path.length === 0 ? `${operation} body` : issue.path.map(String).join('.')
      return `${path}: ${issue.message}`
    }).join('; ')
  }
}

/**
 * A DELIBERATE copy of `AgentSettings.modelShapeConst`: this library may never import app-client-ui,
 * and the value reaches a command line either way. It rules out anything that could be read as a flag
 * by the CLI it is handed to or acted on by the win32 `cmd /d /q /c` wrap - whether the model EXISTS
 * is the agent's own answer and is never checked here.
 */
const modelShapeConst = /^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9]+\])?$/
/** The same deliberate copy, of `AgentSettings.effortShapeConst`: a bare word, never a flag. */
const effortShapeConst = /^[A-Za-z][A-Za-z0-9]*$/
const promptLengthConst = 1_000_000
const terminalTextLengthConst = 1_000_000
const messageLengthConst = 65_536
/** A requested run's title is its row's name in the tree: one short line, as the library holds it. */
const scriptTitleLengthConst = 80

const projectDirectory = z.strictObject({
  mode: z.literal('project'),
  categoryId: RemoteControlZod.text(),
  projectPath: RemoteControlZod.text(RemoteControlZod.pathLengthConst),
  cwd: RemoteControlZod.text(RemoteControlZod.pathLengthConst).optional(),
})

const directory = z.discriminatedUnion('mode', [
  projectDirectory,
  z.strictObject({ mode: z.literal('adHoc'), path: RemoteControlZod.text(RemoteControlZod.pathLengthConst) }),
  z.strictObject({ mode: z.literal('default') }),
], { error: 'directory mode must be project, adHoc or default' })

const agent = z.strictObject({
  agentId: z.enum(['claude', 'codex', 'antigravity'], { error: 'agentId must be claude, codex or antigravity' }),
  accountId: RemoteControlZod.text().optional(),
  mode: z.enum(['new', 'continue', 'resume', 'fork'], { error: 'agent mode is invalid' }),
  nativeSessionId: RemoteControlZod.text().optional(),
  forkParentId: RemoteControlZod.text().optional(),
  initialPrompt: RemoteControlZod.string(promptLengthConst).optional(),
  model: RemoteControlZod.text(128).regex(modelShapeConst, { error: 'model has an invalid shape' }).optional(),
  effort: RemoteControlZod.text(32).regex(effortShapeConst, { error: 'effort has an invalid shape' }).optional(),
})

const worktreeTag = z.string({ error: 'must be a string' })
  .regex(SessionLimits.worktreeTagShape, { error: 'must be 1 to 128 letters, digits, dots, underscores, colons or hyphens' })

const worktree = z.strictObject({
  slug: RemoteControlZod.text(256),
  baseRef: RemoteControlZod.text(1_024).optional(),
  owner: RemoteControlZod.text(RemoteControlZod.pathLengthConst).optional(),
  removeWhenEnded: z.literal(true, { error: 'removeWhenEnded must be true when given' }).optional(),
  tag: worktreeTag.optional(),
  notify: z.strictObject({
    sessionId: RemoteControlZod.text(),
    text: RemoteControlZod.text(SessionLimits.worktreeNotifyCharacters),
  }).optional(),
})

const sessionSpec = z.strictObject({
  account: z.strictObject({ agentId: z.enum(['claude', 'codex']), accountId: RemoteControlZod.text() }).optional(),
  kind: z.enum(['shell', 'agent'], { error: 'session kind must be shell or agent' }),
  directory,
  agent: agent.optional(),
  worktree: worktree.optional(),
  notify: z.strictObject({
    sessionId: RemoteControlZod.text(),
    text: RemoteControlZod.text(SessionLimits.worktreeNotifyCharacters)
      .regex(/^[^\x00-\x1f\x7f\u2028\u2029]+$/, { error: 'must be one line without control characters' }),
    onGroups: z.array(RemoteControlZod.group()).max(8, { error: 'onGroups names at most 8 groups' }),
    onStates: z.array(RemoteControlZod.automationState()).max(4, { error: 'onStates names at most 4 states' }).optional(),
  }).optional(),
  parent: z.strictObject({
    sessionId: RemoteControlZod.text(),
    kind: z.enum(['worktree', 'ticket', 'worker', 'subsession'] satisfies SessionParentKind[],
      { error: 'parent kind must be worktree, ticket, worker or subsession' }),
  }).optional(),
  title: RemoteControlZod.string(512).optional(),
  // The shape alone, here and in the library both: this one is a wire contract and the library's is
  // the write, and neither may be the only place a malformed number is stopped.
  number: RemoteControlZod.text(SessionTitle.numberCharactersConst).refine(SessionTitle.isCustomNumber, {
    error: 'number must be 1-3 letters + 1-6 digits, with an optional hyphenated sub-unit (1-2 digits and up to 2 letters), such as "i34" or "F1-9", or a plan or task id such as "011e.H1"',
  }).optional(),
  color: RemoteControlZod.color().optional(),
  automationState: RemoteControlZod.automationState().optional(),
  ticket: RemoteControlZod.ticketFacet().optional(),
  source: RemoteControlZod.sourceFacet().optional(),
  timedSession: RemoteControlZod.timedFacet().optional(),
  flowId: RemoteControlZod.text().optional(),
  acknowledgeSetup: RemoteControlZod.text().optional(),
  deferSetupAgreement: z.literal(true).optional(),
}).superRefine((spec, context) => {
  if (spec.kind === 'agent' && spec.agent === undefined)
    context.addIssue({ code: 'custom', path: ['agent'], message: 'agent is required for an agent session' })
  if (spec.kind === 'shell' && spec.agent !== undefined)
    context.addIssue({ code: 'custom', path: ['agent'], message: 'agent is not allowed for a shell session' })
})

const commitSessionId = z.string({ error: 'commitSessionId must be a UUID' })
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, { error: 'commitSessionId must be a UUID' })

/**
 * `typed` stays one line: a raw `\r` or `\n` would submit the text early. A paste carries its line
 * breaks inside the bracketed-paste markers, so line breaks and tabs are the only control characters
 * it may carry. An ESC would let the text close the bracketed paste itself (`\x1b[201~\r`).
 */
const terminalDeliver = z.strictObject({
  session: RemoteControlZod.sessionSelector,
  text: RemoteControlZod.string(terminalTextLengthConst),
  input: z.enum(['paste', 'typed'], { error: 'input must be paste or typed' }).optional(),
  readyTimeoutMs: RemoteControlZod.integer(
    RemoteControlDeliverConst.readyTimeoutMinimumMillisecondsConst,
    RemoteControlDeliverConst.readyTimeoutMaximumMillisecondsConst,
  ).optional(),
  submitTimeoutMs: RemoteControlZod.integer(
    RemoteControlDeliverConst.submitTimeoutMinimumMillisecondsConst,
    RemoteControlDeliverConst.submitTimeoutMaximumMillisecondsConst,
  ).optional(),
  queue: RemoteControlZod.boolean().optional(),
}).superRefine((body, context) => {
  const typed = body.input === 'typed'
  const problem = (message: string): void => context.addIssue({ code: 'custom', path: ['text'], message })
  if (body.text.length === 0) problem('text must not be empty')
  else if (typed && body.text.length > RemoteControlDeliverConst.textLengthConst)
    problem(`exceeds ${RemoteControlDeliverConst.textLengthConst} characters`)
  else if (typed && /[\r\n]/.test(body.text)) problem('typed text must be one line: deliver it as a paste instead')
  else if (typed && /[\x00-\x1f\x7f]/.test(body.text)) problem('typed text must not contain control characters')
  else if (!typed && /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(body.text))
    problem('pasted text must not contain control characters other than line breaks and tabs')
})

const terminalPeek = z.strictObject({
  session: RemoteControlZod.sessionSelector,
  cols: RemoteControlZod.integer(2, 1_000).optional(),
  rows: RemoteControlZod.integer(1, 500).optional(),
  timeoutMs: RemoteControlZod.integer(50, 60_000).optional(),
}).refine((body) => (body.cols === undefined) === (body.rows === undefined), {
  error: 'cols and rows must be provided together',
})

const tabsOpenCommit = z.strictObject({
  session: RemoteControlZod.sessionSelector,
  vcs: z.enum(['svn', 'git'], { error: 'vcs must be svn or git' }),
  scope: RemoteControlZod.text(RemoteControlZod.pathLengthConst).optional(),
  paths: z.array(z.union([
    RemoteControlZod.text(RemoteControlZod.pathLengthConst),
    z.strictObject({
      path: RemoteControlZod.text(RemoteControlZod.pathLengthConst),
      depth: z.literal('empty'),
      checked: z.literal(true).optional(),
    }),
    z.strictObject({
      path: RemoteControlZod.text(RemoteControlZod.pathLengthConst),
      depth: z.literal('infinity'),
      checked: z.boolean().optional(),
    }),
  ], { error: 'must be a literal path or { path, depth, checked? }; checked: false needs depth infinity' }), {
    error: 'paths must contain between 1 and 5000 literal paths',
  }).min(1, { error: 'paths must contain between 1 and 5000 literal paths' })
    .max(5_000, { error: 'paths must contain between 1 and 5000 literal paths' }).optional(),
  message: RemoteControlZod.string(messageLengthConst).optional(),
})

const panelBody = z.strictObject({ panelId: RemoteControlZod.text() })

/**
 * The body of every protocol operation, as one table keyed by the operation, so an operation without
 * a body schema does not compile, and a schema whose output is not the request type does not either.
 */
export const RemoteControlBodySchemas: { [K in RemoteControlOperation]: z.ZodType<RemoteControlRequestBody<K>> } = {
  'system.hello': RemoteControlZod.empty(),
  'system.status': RemoteControlZod.empty(),
  'system.operations': RemoteControlZod.empty(),
  'system.calls': RemoteControlZod.empty(),
  'system.events': z.strictObject({
    after: RemoteControlZod.integer(0, Number.MAX_SAFE_INTEGER).optional(),
    waitMs: RemoteControlZod.integer(0, 30_000).optional(),
  }),
  'projects.list': z.strictObject({
    categoryId: RemoteControlZod.text().optional(),
    sort: z.enum(['alpha', 'recent'], { error: 'sort must be alpha or recent' }).optional(),
  }),
  'projects.config': RemoteControlZod.empty(),
  // The library validates every field of a root and refuses what it cannot store, naming it.
  'projects.saveConfig': z.strictObject({
    categories: z.array(z.looseObject({
      id: RemoteControlZod.text(),
      label: RemoteControlZod.string(RemoteControlZod.idLengthConst),
      path: RemoteControlZod.text(RemoteControlZod.pathLengthConst),
    })),
  }),
  'projects.categories': RemoteControlZod.empty(),
  'projects.listing': z.strictObject({
    categoryId: RemoteControlZod.text(),
    sort: z.enum(['alpha', 'recent'], { error: 'sort must be alpha or recent' }),
    fresh: z.boolean().optional(),
  }),
  'projects.sessions': z.strictObject({ categoryId: RemoteControlZod.text(), projectName: RemoteControlZod.text(1_024) }),
  'projects.create': z.strictObject({
    categoryId: RemoteControlZod.text(),
    name: RemoteControlZod.text(1_024),
    virtualFolderPrefix: RemoteControlZod.text(1_024).nullable(),
  }),
  'projects.rename': z.strictObject({
    categoryId: RemoteControlZod.text(),
    oldName: RemoteControlZod.text(1_024),
    newName: RemoteControlZod.text(1_024),
  }),
  'projects.movePrefix': z.strictObject({
    categoryId: RemoteControlZod.text(),
    name: RemoteControlZod.text(1_024),
    targetPrefix: RemoteControlZod.text(1_024).nullable(),
  }),
  'projects.archive': z.strictObject({ categoryId: RemoteControlZod.text(), name: RemoteControlZod.text(1_024) }),
  'projects.deletePreview': z.strictObject({ categoryId: RemoteControlZod.text(), name: RemoteControlZod.text(1_024) }),
  'projects.delete': z.strictObject({ token: RemoteControlZod.text() }),
  'sessions.list': RemoteControlZod.empty(),
  'sessions.create': z.strictObject({
    spec: sessionSpec,
    openTab: RemoteControlZod.boolean().optional(),
    group: RemoteControlZod.group().optional(),
  }),
  'sessions.reopen': RemoteControlZod.sessionBody(),
  'sessions.finalize': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    expect: z.literal('stop', { error: 'expect must be stop' }).optional(),
    acknowledgeSetup: RemoteControlZod.text().optional(),
  }),
  'sessions.remove': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    erase: z.literal(true, { error: 'erase must be true' }).optional(),
  }),
  'sessions.worktree': RemoteControlZod.sessionBody(),
  'sessions.discardWorktree': RemoteControlZod.sessionBody(),
  'sessions.retrySetup': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    acknowledgeSetup: RemoteControlZod.text().optional(),
  }),
  'sessions.cleanupWorktree': RemoteControlZod.sessionBody(),
  'sessions.finishWorktree': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    choice: z.enum(['commit', 'discard', 'keep', 'remove'], { error: 'choice must be commit, discard, keep or remove' }),
    acknowledgeSetup: RemoteControlZod.text().optional(),
    selection: z.array(z.string().min(1).max(32768)).max(10000).optional(),
    message: z.string().max(100000).optional(),
    acknowledgedFindings: z.array(z.enum(['empty', 'no-prefix', 'long-first-line', 'chat-opening', 'markdown', 'reused-after-keep'])).max(6).optional(),
    repositories: z.array(worktreeRepositoryReviewSchema).max(100).optional(),
    reviewVersion: z.number().int().nonnegative().optional(),
    messageSource: z.enum(['agent-proposal', 'person-local', 'person-remote', 'restored-draft', 'kept-attempt', 'unknown']).optional(),
    reviewCorrection: z.literal(true).optional(),
    overrideChecks: z.literal(true).optional(),
    refreshPreparation: z.literal(true).optional(),
    confirmEnvironment: z.literal(true).optional(),
    confirmWorking: z.literal(true, { error: 'confirmWorking must be true' }).optional(),
    repairLock: z.literal(true, { error: 'repairLock must be true' }).optional(),
    keepWaiting: z.literal(true, { error: 'keepWaiting must be true' }).optional(),
    stopStep: z.enum(['sync-hold', 'check', 'install', 'commit', 'merger-start', 'merger', 'resolver', 'helper'],
      { error: 'stopStep must be a known limited step role' }).optional(),
    stopHolders: z.array(z.strictObject({
      pid: RemoteControlZod.integer(1, Number.MAX_SAFE_INTEGER),
      startedAt: RemoteControlZod.integer(0, Number.MAX_SAFE_INTEGER),
    })).min(1, { error: 'stopHolders names at least one process' }).max(200, { error: 'stopHolders names at most 200 processes' }).optional(),
    confirmUnpublished: z.array(RemoteControlZod.text(RemoteControlZod.pathLengthConst)).max(10_000, { error: 'confirmUnpublished names at most 10000 paths' }).optional(),
    dropExternalEdits: RemoteControlZod.text(RemoteControlZod.pathLengthConst).optional(),
    ending: z.enum(['remove', 'keep', 'continue'], { error: 'ending must be remove, keep or continue' }).optional(),
    keepWorktree: z.literal(true, { error: 'keepWorktree must be true' }).optional(),
    agent: z.literal(true, { error: 'agent must be true' }).optional(),
    reason: RemoteControlZod.text(800).optional(),
  }).refine((body) => body.reason === undefined || body.choice === 'discard', { error: 'reason goes with choice discard' })
    .refine((body) => !(body.keepWorktree !== undefined && body.ending !== undefined), { error: 'keepWorktree and ending cannot both be set' })
    .refine((body) => body.ending === undefined || body.choice === 'commit', { error: 'ending goes with choice commit' })
    .refine((body) => body.stopHolders === undefined || body.choice === 'commit', { error: 'stopHolders goes with choice commit' })
    .refine((body) => body.confirmUnpublished === undefined || body.choice === 'remove', { error: 'confirmUnpublished goes with choice remove' })
    .refine((body) => body.repairLock === undefined || body.choice === 'commit', { error: 'repairLock goes with choice commit' })
    .refine((body) => body.keepWaiting === undefined || body.choice === 'commit', { error: 'keepWaiting goes with choice commit' })
    .refine((body) => body.stopStep === undefined || body.choice === 'commit', { error: 'stopStep goes with choice commit' })
    .refine((body) => body.dropExternalEdits === undefined || body.choice === 'commit', { error: 'dropExternalEdits goes with choice commit' }),
  'sessions.updateMain': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    confirmLive: z.array(RemoteControlZod.text(128)).max(200, { error: 'confirmLive names at most 200 sessions' }).optional(),
    keepWaiting: z.literal(true, { error: 'keepWaiting must be true' }).optional(),
    deferQueued: z.literal(true, { error: 'deferQueued must be true' }).optional(),
    excludeFromBackups: RemoteControlZod.text(RemoteControlZod.pathLengthConst).optional(),
  }),
  'sessions.restoreBackup': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    actionId: RemoteControlZod.text(128).optional(),
  }),
  'sessions.acceptLanded': RemoteControlZod.sessionBody(),
  'sessions.deleteLeftover': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    path: RemoteControlZod.text(RemoteControlZod.pathLengthConst),
    confirm: z.array(RemoteControlZod.text(RemoteControlZod.pathLengthConst)).min(1, { error: 'confirm names at least one path' }).max(20, { error: 'confirm names at most 20 paths' }),
  }),
  'sessions.worktreeReview': RemoteControlZod.sessionBody(),
  'sessions.notifies': z.strictObject({ sessionId: RemoteControlZod.text().optional() }),
  'sessions.sync': RemoteControlZod.sessionBody(),
  'sessions.conflicts': RemoteControlZod.sessionBody(),
  'sessions.resolveConflict': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    path: RemoteControlZod.text(4096),
    kind: z.enum(['text', 'property', 'tree', 'diverged'], { error: 'kind must be text, property, tree or diverged' }).optional(),
    occurrenceId: z.string().uuid({ error: 'occurrenceId must be a UUID' }).optional(),
    option: z.enum(['merged', 'take-incoming', 'keep-mine', 'keep-both', 'union'],
      { error: 'option must be merged, take-incoming, keep-mine, keep-both or union' }),
    confirm: z.literal(true, { error: 'confirm must be true' }).optional(),
  }),
  'sessions.resolveConflicts': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    paths: z.union([
      z.literal('all'),
      z.array(RemoteControlZod.text(4096)).min(1, { error: 'paths names at least one path' }).max(2_000, { error: 'paths names at most 2000 paths' }),
    ], { error: 'paths must be "all" or a list of paths' }),
    kind: z.enum(['text', 'property', 'tree', 'diverged'], { error: 'kind must be text, property, tree or diverged' }).optional(),
    option: z.enum(['merged', 'take-incoming', 'keep-mine', 'keep-both', 'union'],
      { error: 'option must be merged, take-incoming, keep-mine, keep-both or union' }),
    confirm: z.literal(true, { error: 'confirm must be true' }).optional(),
  }),
  'sessions.delegateConflict': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    path: RemoteControlZod.text(4096),
    kind: z.enum(['text', 'property', 'tree', 'diverged'], { error: 'kind must be text, property, tree or diverged' }).optional(),
  }),
  'sessions.solveWithAgent': RemoteControlZod.sessionBody(),
  'sessions.reportWaitHelper': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    helperSessionId: RemoteControlZod.text(),
    actionId: RemoteControlZod.text(),
    waitAt: RemoteControlZod.integer(0, Number.MAX_SAFE_INTEGER),
    cause: RemoteControlZod.text(4_000),
    changed: RemoteControlZod.text(4_000),
    nextPress: RemoteControlZod.text(4_000),
    avoidance: RemoteControlZod.text(4_000),
  }),
  'sessions.backToWork': z.strictObject({ session: RemoteControlZod.sessionSelector, confirmStoppedRunId: RemoteControlZod.text().optional() }),
  'sessions.finishMain': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    mainChoice: z.enum(['commit-close', 'commit-continue', 'commit-explicit', 'close', 'cancel', 'check'],
      { error: 'mainChoice must be commit-close, commit-continue, commit-explicit, close, cancel or check' }).optional(),
  }),
  'sessions.retryContinuation': RemoteControlZod.sessionBody(),
  'sessions.startLinkedContinuation': RemoteControlZod.sessionBody(),
  'sessions.children': z.strictObject({ sessionId: RemoteControlZod.text() }),
  'sessions.parent': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    parent: z.strictObject({
      sessionId: RemoteControlZod.text(),
      kind: z.enum(['worktree', 'ticket', 'worker', 'subsession'] satisfies SessionParentKind[],
        { error: 'parent kind must be worktree, ticket, worker or subsession' }),
    }).nullable(),
  }),
  'sessions.worktreeResults': z.strictObject({
    tag: worktreeTag.optional(),
    sessionId: RemoteControlZod.text().optional(),
    unacknowledged: z.literal(true, { error: 'unacknowledged must be true when given' }).optional(),
  }),
  'sessions.acknowledgeWorktreeResult': z.strictObject({ actionId: RemoteControlZod.text(128) }),
  'sessions.proposeCommit': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    message: RemoteControlZod.string(messageLengthConst),
    directory: RemoteControlZod.text(32768).optional(),
    // The client checks the list, its limits and each kind; the array bound only caps the request.
    actions: z.array(z.unknown()).max(100).optional(),
    ending: z.enum(['remove', 'keep', 'continue'], { error: 'ending must be remove, keep or continue' }).optional(),
  }),
  'sessions.transcript': RemoteControlZod.sessionBody(),
  'sessions.clearActions': RemoteControlZod.sessionBody(),
  'sessions.scripts': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    runId: RemoteControlZod.text().optional(),
  }),
  'sessions.runScript': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    command: RemoteControlZod.text(SessionLimits.scriptCommandCharacters),
    cwd: RemoteControlZod.text(RemoteControlZod.pathLengthConst).optional(),
    title: RemoteControlZod.string(scriptTitleLengthConst).optional(),
    kind: z.enum(['requested', 'service']).optional(),
  }),
  'sessions.stopScript': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    runId: RemoteControlZod.text(),
  }),
  'sessions.color': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    color: RemoteControlZod.color().nullable(),
  }),
  'sessions.automation': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    state: RemoteControlZod.automationState().nullable(),
  }),
  'sessions.fork': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    name: RemoteControlZod.string(512).optional(),
  }),
  'sessions.restart': RemoteControlZod.sessionBody(),
  'sessions.switchAccount': z.strictObject({ session: RemoteControlZod.sessionSelector, accountId: RemoteControlZod.text() }),
  'sessions.setDetails': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    update: z.strictObject({
      name: RemoteControlZod.string(512).optional(),
      note: RemoteControlZod.string(SessionLimits.noteCharacters).nullable().optional(),
      color: RemoteControlZod.color().nullable().optional(),
    }),
  }),
  'sessions.adoptOrphan': z.strictObject({ runtimeSessionId: RemoteControlZod.text() }),
  'sessions.reference': RemoteControlZod.sessionBody(),
  'sessions.historyReferences': z.strictObject({ directory: projectDirectory }),
  'sessions.openHistory': z.strictObject({
    spec: z.strictObject({
      directory: projectDirectory,
      agentId: z.enum(['claude', 'codex', 'antigravity'], { error: 'agentId must be claude, codex or antigravity' }),
      nativeSessionId: RemoteControlZod.text(),
      providerName: RemoteControlZod.string(512),
      providerActive: RemoteControlZod.boolean(),
      action: z.enum(['rerun', 'fork'], { error: 'action must be rerun or fork' }).optional(),
    }),
  }),
  'sessions.nextNumber': z.strictObject({ projectPath: RemoteControlZod.text(RemoteControlZod.pathLengthConst) }),
  'sessions.worktreePreview': z.strictObject({ directory: z.discriminatedUnion('mode', [
    projectDirectory,
    z.strictObject({ mode: z.literal('adHoc'), path: RemoteControlZod.text(RemoteControlZod.pathLengthConst) }),
  ], { error: 'directory mode must be project or adHoc' }) }),
  'sessions.allocateNumber': z.strictObject({ projectPath: RemoteControlZod.text(RemoteControlZod.pathLengthConst) }),
  'host.status': RemoteControlZod.empty(),
  'host.ping': RemoteControlZod.empty(),
  'host.start': RemoteControlZod.empty(),
  'host.restart': z.strictObject({ expectedHostInstanceId: RemoteControlZod.text() }),
  'host.stop': z.strictObject({ expectedHostInstanceId: RemoteControlZod.text() }),
  'sessions.group': z.strictObject({ session: RemoteControlZod.sessionSelector, group: RemoteControlZod.group() }),
  'sessions.note': RemoteControlZod.sessionBody(),
  // `null` clears the note and is not an absent key, which is a caller who forgot what to write.
  'sessions.setNote': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    note: RemoteControlZod.string(SessionLimits.noteCharacters).nullable(),
  }),
  'agents.describe': RemoteControlZod.empty(),
  'accounts.list': z.strictObject({ excludeAccount: z.strictObject({ agentId: z.enum(['claude', 'codex', 'antigravity']), accountId: RemoteControlZod.text() }).optional() }),
  'tabs.list': RemoteControlZod.empty(),
  'tabs.open': RemoteControlZod.sessionBody(),
  'tabs.openFile': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    path: RemoteControlZod.text(RemoteControlZod.pathLengthConst),
  }),
  'files.list': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    path: RemoteControlZod.text(RemoteControlZod.pathLengthConst),
  }),
  'files.read': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    path: RemoteControlZod.text(RemoteControlZod.pathLengthConst),
    version: RemoteControlZod.text(),
    offset: RemoteControlZod.integer(0, RemoteControlFilesConst.fileBytesMaxConst),
    length: RemoteControlZod.integer(1, RemoteControlFilesConst.chunkBytesConst),
  }),
  'tabs.openCommit': tabsOpenCommit,
  'tabs.commitStatus': z.strictObject({ commitSessionId }),
  'tabs.cancelCommit': z.strictObject({ commitSessionId }),
  'tabs.focus': panelBody,
  'tabs.close': panelBody,
  'terminal.peek': terminalPeek,
  'terminal.send': z.strictObject({
    session: RemoteControlZod.sessionSelector,
    text: RemoteControlZod.string(terminalTextLengthConst),
    enter: RemoteControlZod.boolean().optional(),
    timeoutMs: RemoteControlZod.integer(50, 60_000).optional(),
  }),
  'terminal.deliver': terminalDeliver,
  'agentTasks.tool': z.strictObject({
    taskId: RemoteControlZod.text(),
    token: RemoteControlZod.text(),
    tool: RemoteControlZod.text(64),
    input: z.unknown(),
  }),
  'agentTasks.list': RemoteControlZod.empty(),
  'agentTasks.read': z.strictObject({
    taskId: RemoteControlZod.text(),
    afterSeq: RemoteControlZod.integer(0, Number.MAX_SAFE_INTEGER).optional(),
  }),
  'agentTasks.answer': z.strictObject({
    taskId: RemoteControlZod.text(),
    requestId: RemoteControlZod.text(),
    text: RemoteControlZod.string(20_000),
  }),
  'agentTasks.permission': z.strictObject({
    taskId: RemoteControlZod.text(),
    requestId: RemoteControlZod.text(),
    allow: RemoteControlZod.boolean(),
  }),
  'agentTasks.cancel': z.strictObject({ taskId: RemoteControlZod.text() }),
  'agentTasks.openInTerminal': z.strictObject({ taskId: RemoteControlZod.text() }),
}
