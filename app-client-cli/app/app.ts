import { HostDescriptorPaths } from '../../lib-orchestrator/hostClient/hostDescriptorPaths'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { readFileSync, statSync } from 'node:fs'
import { PassInbox, type PassEvent } from '../../lib-orchestrator/snapins/passInboxView'
import { PerfReportView } from '../../lib-orchestrator/perfMonitor/perfReportView'
import { CommandLogView } from '../../lib-orchestrator/commandLog/commandLogView'
import { OrchestratorPaths } from '../../lib-orchestrator/shared/orchestratorPaths'
import { AccountBrokerAnswers } from '../../lib-orchestrator/agentAccounts/accountBrokerAnswer'
import type { AccountBrokerAnswer, AccountBrokerCliReason, AccountBrokerProvider, AccountBrokerPurpose, AccountUsageCounts, AccountUsageReportResult } from '../../lib-orchestrator/agentAccounts/accountBrokerApi.types'

import type {
  RemoteControlCatalogEntryDto,
  RemoteControlCommitPath,
  RemoteControlComputerDto,
  RemoteControlComputersDto,
  RemoteControlDescriptor,
  RemoteControlError,
  RemoteControlErrorCode,
  RemoteControlLocalOperation,
  RemoteControlLocalRequest,
  RemoteControlLocalRequestUnion,
  RemoteControlLocalResponse,
  RemoteControlOperation,
  RemoteControlRequest,
  RemoteControlRequestUnion,
  RemoteControlResponse,
  RemoteControlSessionSelector,
  RemoteControlSocketResponse,
  RemoteControlStepResult,
} from '../../lib-orchestrator/remoteControl/remoteControlApi.types'
import {
  RemoteControlCapabilities,
  RemoteControlConst,
  RemoteControlDeliverConst,
} from '../../lib-orchestrator/remoteControl/remoteControlProtocol'
import { RemoteControlClient } from '../../lib-orchestrator/remoteControl/remoteControlClient'
import { RemoteControlPairing } from '../../lib-orchestrator/remoteControl/remoteControlPairing'
import type { RemoteControlPeerPairingBundle } from '../../lib-orchestrator/remoteControl/remoteControlPeerApi.types'
import { SessionTitle } from '../../lib-orchestrator/sessionManager/records/sessionTitle'
import { SessionColors } from '../../lib-orchestrator/sessionManager/sessionColors'
import { AutomationStates } from '../../lib-orchestrator/sessionManager/automationStates'
import { SessionGroups } from '../../lib-orchestrator/sessionManager/sessionGroups'
import type {
  SessionAgentId,
  AutomationState,
  SessionColorName,
  SessionCreateSpec,
  SessionGroup,
  SessionParentKind,
} from '../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { SessionsSnapshotValidation } from '../../lib-orchestrator/sessionManager/sessionsSnapshotValidation'
import { ErrorText } from '../../lib-orchestrator/shared/errorText'
import { AppClientCliError } from './appClientCliError'
import { AppConfig } from './appConfig'
import { CliArguments } from './cliArguments'
import { CliJsonFile } from './cliJsonFile'
import { JsonShape } from '../../lib-orchestrator/shared/jsonShape'
import { LocalInstanceResolver } from './localInstanceResolver'
import { SessionSelectorResolver } from './sessionSelectorResolver'
import { SelfSession } from './selfSession'
import { WorktreeActionLines } from './worktreeActionLines'
import { CommitMessageFile } from './commitMessageFile'
import { CommitAsideLauncher, type CommitAsideRequest } from './commitAsideLauncher'
import { CommitStatusReader } from './commitStatusReader'
import { ScriptRunReader } from './scriptRunReader'
import { FilePull } from './filePull'
import { TimedSessionsCli, type TimedSessionsCliPlan } from './timedSessionsCli'

export interface AppClientCliClientPort {
  execute(request: RemoteControlRequestUnion, signal?: AbortSignal): Promise<RemoteControlResponse>
  executeLocal(request: RemoteControlLocalRequestUnion): Promise<RemoteControlLocalResponse>
  executeRemote(
    remoteEndpointId: string,
    request: RemoteControlRequestUnion,
  ): Promise<RemoteControlResponse>
  watchEvents(options: {
    afterRevision?: number
    signal?: AbortSignal
    onMessage(message: Exclude<RemoteControlSocketResponse, { type: 'terminal.frame' }>): void
  }): Promise<RemoteControlStepResult<void>>
}

export interface AppClientCliDeps {
  env: NodeJS.ProcessEnv
  cwd(): string
  readMessage(file: string): string
  writeMessageFile(text: string): Promise<string>
  aside: Pick<CommitAsideLauncher, 'open'>
  loadConfig(args: CliArguments): AppConfig
  discover(config: AppConfig): Promise<RemoteControlStepResult<RemoteControlDescriptor>>
    | RemoteControlStepResult<RemoteControlDescriptor>
  client(descriptor: RemoteControlDescriptor, options?: { timeoutMilliseconds?: number }): AppClientCliClientPort
  operationId(): string
  requestId(): string
  write(value: string): void
  readJson(file: string): unknown
  /** The whole standard input as text; only `accounts report` reads it. */
  readStdin(): string
  signal?: AbortSignal
  now(): number
  pause(milliseconds: number, signal?: AbortSignal): Promise<void>
}

type AppClientCliPlan =
  | CommitPlan
  | { kind: 'pass'; directory: string; event?: PassEvent }
  | { kind: 'perf'; since: number }
  | { kind: 'command-log'; since: number; failed: boolean; grep: string | null; limit: number }
  | { kind: 'pick'; args: CliArguments; caller: string; purpose: AccountBrokerPurpose; providers?: readonly AccountBrokerProvider[] }
  | { kind: 'report'; args: CliArguments; caller: string; purpose: AccountBrokerPurpose; accountId: string; provider?: AccountBrokerProvider; models: Record<string, AccountUsageCounts> }
  | { kind: 'commit-status'; id: string; wait: boolean; timeoutMs: number }
  | {
      kind: 'request'
      request: RemoteControlRequestUnion
      computer: string | null
      workingDirectory: string | null
      clientTimeoutMs?: number
      /** `sessions scripts run --wait`: how long to wait for the run's verdict. */
      scriptWaitMs?: number
      /** `sessions scripts run --kind service`: watch the service through its settle window. */
      serviceSettle?: true
      /** `files pull`: where the listed files are written, and whether existing ones are replaced. */
      pull?: { to: string; overwrite: boolean }
    }
  | { kind: 'local'; request: RemoteControlLocalRequestUnion }
  | { kind: 'events'; afterRevision?: number }
  | { kind: 'operation'; request: RemoteControlRequest<'system.operations'>; name: string }
  | {
      kind: 'call'
      operation: string
      body: unknown
      requestId: string
      operationId: string | null
      requiredFields?: readonly { option: string; field: string }[]
      /** Fields silently omitted when an older controller's inputSchema does not declare them. */
      optionalFields?: readonly string[]
      /** Adds a fallback `wake` status to a successful answer when an older controller omitted it. */
      fallbackWake?: { registered: false; reason: string }
      /** Resolves a local session selector (`--number` / `--working-directory`) to `body.sessionId`. */
      resolveSessionId?: { selector: RemoteControlSessionSelector; workingDirectory: string | null }
    }
  | TimedSessionsCliPlan

interface CommitPlan {
  kind: 'commit'
  args: CliArguments
  vcs: 'svn' | 'git'
  selector: RemoteControlSessionSelector | null
  scope: string | null
  paths?: readonly RemoteControlCommitPath[]
  workingDirectory: string | null
  message: string | null
  messageFile: string | null
  fallback: 'tortoise' | 'report'
  wait: boolean
  timeoutMs: number
  requestId: string
  operationId: string
}

export class AppClientCli {
  private readonly deps: AppClientCliDeps

  constructor(
    private readonly argv: readonly string[],
    deps?: Partial<AppClientCliDeps>,
  ) {
    this.deps = {
      env: deps?.env ?? process.env,
      cwd: deps?.cwd ?? (() => process.cwd()),
      readMessage: deps?.readMessage ?? CommitMessageFile.read,
      writeMessageFile: deps?.writeMessageFile ?? CommitMessageFile.write,
      aside: deps?.aside ?? new CommitAsideLauncher(),
      loadConfig: deps?.loadConfig ?? ((args) => AppConfig.load(args, deps?.env ?? process.env)),
      discover: deps?.discover ?? ((config) => new LocalInstanceResolver().resolve({
        ...(config.configDir === null ? {} : { configDir: config.configDir }),
        ...(config.configIdentity === null ? {} : { configIdentity: config.configIdentity }),
        ...(config.runtimeChannel === null ? {} : { channel: config.runtimeChannel }),
      })),
      client: deps?.client ?? ((descriptor, options) => new RemoteControlClient(descriptor, options)),
      operationId: deps?.operationId ?? randomUUID,
      requestId: deps?.requestId ?? randomUUID,
      write: deps?.write ?? ((value) => process.stdout.write(`${value}\n`)),
      readJson: deps?.readJson ?? CliJsonFile.read,
      readStdin: deps?.readStdin ?? (() => readFileSync(0, 'utf8')),
      now: deps?.now ?? Date.now,
      pause: deps?.pause ?? CommitStatusReader.pause,
      ...(deps?.signal === undefined ? {} : { signal: deps.signal }),
    }
  }

  async run(): Promise<number> {
    let plan: AppClientCliPlan | null = null
    try {
      const help = CliArguments.helpOf(this.argv)
      if (help !== null) {
        this.write({ ok: true, value: help })
        return 0
      }
      const args = CliArguments.parse(this.argv)
      plan = this.plan(args)
      if (plan.kind === 'pass') return await this.runPass(plan)
      if (plan.kind === 'commit') return await this.runCommit(plan)
      if (plan.kind === 'pick') return await this.runPick(plan)
      if (plan.kind === 'report') return await this.runReport(plan)
      const config = this.deps.loadConfig(args)
      if (plan.kind === 'perf' || plan.kind === 'command-log') {
        if (config.configIdentity === null || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(config.configIdentity) || config.runtimeChannel === null)
          throw new AppClientCliError('invalid-request', `${plan.kind === 'perf' ? 'perf report' : 'commands log'} needs --config-dir, or --config-identity and --channel, or the session controller identity`)
        if (plan.kind === 'command-log') {
          this.write({ ok: true, value: await CommandLogView.read(OrchestratorPaths.commandLogDirectory(config.configIdentity, config.runtimeChannel),
            { since: plan.since, until: this.deps.now(), failed: plan.failed, grep: plan.grep, limit: plan.limit }) })
          return 0
        }
        const directory = OrchestratorPaths.clientPerfDirectory(config.configIdentity, config.runtimeChannel)
        this.write({ ok: true, value: await PerfReportView.read([directory,
          HostDescriptorPaths.perfDirectory(config.configIdentity, config.runtimeChannel)], plan.since, this.deps.now()) })
        return 0
      }
      const descriptor = await this.deps.discover(config)
      if (!descriptor.ok)
        return this.finishFailure(plan, descriptor.error)
      const client = plan.kind === 'request' && plan.clientTimeoutMs !== undefined
        ? this.deps.client(descriptor.value, { timeoutMilliseconds: plan.clientTimeoutMs })
        : this.deps.client(descriptor.value)
      if (plan.kind === 'commit-status') {
        if (!RemoteControlCapabilities.of(descriptor.value).includes('tabs.commitStatus'))
          return this.finishFailure(plan, { code: 'unavailable', detail: 'tabs.commitStatus is not exposed by this AppClientUI' })
        return await this.readCommitStatus(client, plan.id, plan.wait, plan.timeoutMs, config)
      }
      if (plan.kind === 'request') {
        if (AppClientCli.capabilityGatedConst.includes(plan.request.operation)
          && !RemoteControlCapabilities.of(descriptor.value).includes(plan.request.operation))
          return this.finishFailure(plan, {
            code: 'unavailable',
            detail: `${plan.request.operation} is not exposed by this AppClientUI`,
          })
        const features = AppClientCli.featuresOf(plan.request)
        const feature = features.find((needed) => !RemoteControlCapabilities.of(descriptor.value).includes(needed.operation))
        if (feature !== undefined)
          return this.finishFailure(plan, {
            code: 'unavailable',
            detail: `${feature.option} needs ${feature.operation}, which this AppClientUI does not expose; update AppJamatV3`,
          })
        let remoteEndpointId: string | null = null
        if (plan.computer !== null) {
          const endpoint = await this.remoteEndpoint(client, plan.computer)
          if (!endpoint.ok) return this.finishFailure(plan, endpoint.error)
          remoteEndpointId = endpoint.value.remoteEndpointId
          const required = [...new Set([plan.request.operation, ...features.map((needed) => needed.operation)])]
            .filter((operation) => RemoteControlConst.optionalOperations.some((optional) => optional === operation))
          if (required.length > 0) {
            let offered: readonly string[] | null = endpoint.value.optionalOperations
            if (offered === null) {
              const hello = await client.executeRemote(remoteEndpointId, this.request('system.hello', {}, this.deps.requestId()))
              if (!hello.ok) return this.finishFailure(plan, hello.error)
              offered = 'optionalOperations' in hello.value && Array.isArray(hello.value.optionalOperations)
                ? hello.value.optionalOperations.filter((operation): operation is string => typeof operation === 'string') : []
            }
            const missing = required.find((operation) => !offered.includes(operation))
            if (missing) return this.finishFailure(plan, { code: 'unavailable', detail: `${missing} is not exposed by ${endpoint.value.displayName}; update the source AppJamatV3` })
          }
        }
        if (plan.request.operation === 'sessions.create' && args.option('--account') !== null) {
          const selected = args.option('--account')!
          const requestedAgent = plan.request.body.spec.agent
          if (!requestedAgent) throw new AppClientCliError('invalid-request', '--account requires --agent')
          const listing = this.request('accounts.list', {}, this.deps.requestId())
          const response = remoteEndpointId === null ? await client.execute(listing) : await client.executeRemote(remoteEndpointId, listing)
          if (response.ok) {
            if (!Array.isArray(response.value)) throw new AppClientCliError('invalid-request', 'Invalid accounts response')
            const candidates = response.value.filter((value: unknown) => JsonShape.isRecord(value)
              && value.agentId === requestedAgent.agentId && (value.accountId === selected || value.label === selected))
            const exact = candidates.filter(value => value.accountId === selected)
            const match = exact.length === 1 ? exact : candidates
            if (match.length !== 1 || typeof match[0].accountId !== 'string')
              throw new AppClientCliError('invalid-request', `Account not found or ambiguous: ${selected}`)
            requestedAgent.accountId = match[0].accountId
          } else if (remoteEndpointId === null || response.error.code !== 'forbidden')
            return this.finishFailure(plan, response.error)
        }
        const chosen = plan.request.operation === 'sessions.create' ? plan.request.body.spec.agent : undefined
        if (chosen !== undefined && (chosen.model !== undefined || chosen.effort !== undefined)) {
          const describe = this.request('agents.describe', {}, this.deps.requestId())
          const described = remoteEndpointId === null ? await client.execute(describe) : await client.executeRemote(remoteEndpointId, describe)
          if (!described.ok) return this.finishFailure(plan, described.error)
          const problem = AppClientCli.agentChoiceProblem(described.value, chosen.agentId, chosen.model, chosen.effort)
          if (problem !== null) throw new AppClientCliError('invalid-request', problem)
        }
        const canonical = await this.canonicalRequest(
          client,
          remoteEndpointId,
          plan.request,
          plan.workingDirectory,
        )
        if (!canonical.ok) return this.finishFailure(plan, canonical.error)
        const response: RemoteControlResponse = remoteEndpointId === null
          ? await client.execute(canonical.value)
          : await client.executeRemote(remoteEndpointId, canonical.value)
        if (plan.scriptWaitMs !== undefined && response.ok)
          return await this.waitScriptRun(client, response, plan.scriptWaitMs)
        if (plan.serviceSettle && response.ok)
          return await this.settleServiceRun(client, response)
        if (plan.pull !== undefined && response.ok && remoteEndpointId !== null && canonical.value.operation === 'files.list')
          return await this.pullFiles(client, remoteEndpointId, response, canonical.value.body.session, plan.pull)
        if (plan.request.operation === 'tabs.cancelCommit' && response.ok
          && !AppClientCli.closedCancel(response.value, plan.request.body.commitSessionId)) {
          if (!RemoteControlCapabilities.of(descriptor.value).includes('tabs.commitStatus'))
            return this.finishFailure(plan, { code: 'operation-failed', detail: 'The response did not confirm a closed, cancelled review; check the same review before reopening' })
          return await this.confirmCancel(client, plan, response, plan.request.body.commitSessionId)
        }
        const answered = (plan.request.operation === 'sessions.worktree' || plan.request.operation === 'sessions.finishWorktree') && response.ok ? JsonShape.record(response.value) : null
        // The lines name no --computer, so only a local answer gets them.
        const worktree = answered === null || remoteEndpointId !== null ? answered
          : WorktreeActionLines.annotate(answered, SelfSession.of(this.deps.env)?.sessionId ?? null)
        const view = JsonShape.record(worktree?.worktreeView)
        const joinedMessage = worktree === null ? null : WorktreeActionLines.joinedMessageOf(worktree)
        this.write(worktree === null ? response
          : {
            ...response,
            value: {
              ...worktree,
              ...typeof view?.summary === 'string' ? { lifecycle: view.summary } : {},
              ...joinedMessage === null ? {} : { message: joinedMessage },
            },
          })
        return AppClientCli.exitCode(response.ok ? null : response.error.code)
      } else if (plan.kind === 'local') {
        const response = await client.executeLocal(plan.request)
        this.write(response)
        return AppClientCli.exitCode(response.ok ? null : response.error.code)
      } else if (plan.kind === 'operation') {
        const catalog = await this.catalog(client, descriptor.value, plan.request)
        if (!catalog.ok) return this.finishFailure(plan, catalog.error)
        const name = plan.name
        const entry = catalog.value.find((candidate) => candidate.name === name)
        if (entry === undefined)
          return this.finishFailure(plan, { code: 'not-found', detail: `No operation ${JSON.stringify(plan.name)}` })
        this.write({ ...AppClientCli.answerIds(plan.request), ok: true, value: entry })
        return 0
      } else if (plan.kind === 'call') {
        const catalog = await this.catalog(client, descriptor.value, this.request('system.operations', {}, this.deps.requestId()))
        if (!catalog.ok) return this.finishFailure(plan, catalog.error)
        const operation = plan.operation
        const entry = catalog.value.find((candidate) => candidate.name === operation)
        if (entry === undefined) {
          const missing = plan.requiredFields?.[0]
          if (missing !== undefined)
            return this.finishFailure(plan, {
              code: 'unavailable',
              detail: `${missing.option} needs ${plan.operation}.${missing.field}, which this AppClientUI does not expose; update AppJamatV3`,
            })
          return this.finishFailure(plan, { code: 'not-found', detail: `No operation ${JSON.stringify(plan.operation)}` })
        }
        const properties = JsonShape.record(JsonShape.record(entry.inputSchema)?.properties)
        if (plan.requiredFields !== undefined) {
          const missing = plan.requiredFields.find((needed) => properties === null || !Object.hasOwn(properties, needed.field))
          if (missing !== undefined)
            return this.finishFailure(plan, {
              code: 'unavailable',
              detail: `${missing.option} needs ${plan.operation}.${missing.field}, which this AppClientUI does not expose; update AppJamatV3`,
            })
        }
        if (entry.kind === 'read' && plan.operationId !== null)
          return this.finishFailure(plan, { code: 'invalid-request', detail: `${plan.operation} reads; --operation-id is for a write` })
        let body = plan.body
        if (plan.resolveSessionId !== undefined && JsonShape.isRecord(body)) {
          const { selector, workingDirectory } = plan.resolveSessionId
          if (selector.kind === 'sessionId') body = { ...body, sessionId: selector.sessionId }
          else {
            const resolver = new SessionSelectorResolver({
              list: async () => {
                const listRequest = this.request('sessions.list', {}, this.deps.requestId())
                const response = await client.execute(listRequest)
                return response.ok
                  ? { ok: true, value: response.value }
                  : { ok: false, error: response.error }
              },
            })
            const canonical = await resolver.canonical(selector, workingDirectory ?? undefined)
            if (!canonical.ok) return this.finishFailure(plan, canonical.error)
            body = { ...body, sessionId: canonical.value.sessionId }
          }
        }
        if (plan.optionalFields !== undefined && JsonShape.isRecord(body)) {
          const filtered: Record<string, unknown> = { ...body }
          for (const field of plan.optionalFields)
            if (properties === null || !Object.hasOwn(properties, field)) delete filtered[field]
          body = filtered
        }
        const request = {
          protocol: RemoteControlConst.protocol,
          requestId: plan.requestId,
          operation: plan.operation,
          ...(entry.kind === 'write' ? { operationId: plan.operationId ?? this.deps.operationId() } : {}),
          body,
        } as RemoteControlRequestUnion
        const response = await client.execute(request)
        if (response.ok && plan.fallbackWake !== undefined) {
          const value = JsonShape.record(response.value)
          this.write(value !== null && !Object.hasOwn(value, 'wake')
            ? { ...response, value: { ...value, wake: plan.fallbackWake } }
            : response)
        } else this.write(response)
        return AppClientCli.exitCode(response.ok ? null : response.error.code)
      } else if (plan.kind === 'timed-sessions') {
        if (!RemoteControlCapabilities.of(descriptor.value).includes(plan.operation))
          return this.finishFailure(plan, { code: 'unavailable', detail: `${plan.operation} is not exposed by this AppClientUI` })
        const response = await TimedSessionsCli.execute(plan, client, this.deps, AppClientCli.agentChoiceProblem)
        this.write(response)
        return AppClientCli.exitCode(response.ok ? null : response.error.code)
      } else if (plan.kind === 'events') {
        const watched = await client.watchEvents({
          ...(plan.afterRevision === undefined ? {} : { afterRevision: plan.afterRevision }),
          ...(this.deps.signal === undefined ? {} : { signal: this.deps.signal }),
          onMessage: (message) => this.write(message),
        })
        if (watched.ok) return 0
        return this.finishFailure(plan, watched.error)
      } else
        throw new Error(`Unknown CLI plan: ${JSON.stringify(plan)}`)
    } catch (error) {
      const failure = error instanceof AppClientCliError
        ? { code: error.code, detail: error.message }
        : { code: 'operation-failed' as const, detail: ErrorText.of(error) }
      return this.finishFailure(plan, failure)
    }
  }

  private passPlan(args: CliArguments): AppClientCliPlan {
    const directory = args.required('--pass')
    const kind = args.required('--kind')
    const allowed: Record<string, string[]> = { started: ['--agent', '--pp-version', '--trail'], working: [],
      note: ['--note-file'], done: ['--outcome', '--waiting', '--detail-file', '--note-file', '--report-file'] }
    if (!Object.hasOwn(allowed, kind)) throw new AppClientCliError('invalid-request', `Unknown event kind ${kind}`)
    for (const flag of ['--agent', '--pp-version', '--trail', '--outcome', '--waiting', '--detail-file', '--note-file', '--report-file'])
      if (args.option(flag) !== null && !allowed[kind]!.includes(flag))
        throw new AppClientCliError('invalid-request', `${flag} is not valid for ${kind}`)
    const file = (flag: string, required: boolean): string | undefined => {
      const path = required ? args.required(flag) : args.option(flag)
      if (path === null) return undefined
      try {
        if (statSync(path).size > 65_536) throw new Error(`${flag} exceeds 64 KiB`)
        return readFileSync(path, 'utf8')
      } catch (error) { throw new AppClientCliError('invalid-request', ErrorText.of(error)) }
    }
    let event: unknown
    if (kind === 'started') event = { kind, at: this.deps.now(), agent: args.option('--agent') ?? undefined,
      ppVersion: args.option('--pp-version') ?? undefined, trail: args.option('--trail') ?? undefined }
    else if (kind === 'working') event = { kind, at: this.deps.now() }
    else if (kind === 'note') event = { kind, at: this.deps.now(), note: file('--note-file', true) }
    else if (kind === 'done') event = { kind, at: this.deps.now(), outcome: args.required('--outcome'),
      waiting: args.option('--waiting') ?? undefined, detail: file('--detail-file', true),
      note: file('--note-file', false), report: file('--report-file', false) }
    else throw new Error(`Unknown event kind ${kind}`)
    try { return { kind: 'pass', directory, event: PassInbox.validateEvent(event) } }
    catch (error) { throw new AppClientCliError('invalid-request', ErrorText.of(error)) }
  }

  private async runPass(plan: Extract<AppClientCliPlan, { kind: 'pass' }>): Promise<number> {
    let inbox: PassInbox
    try { inbox = await PassInbox.open(plan.directory) }
    catch (error) {
      this.write({ ok: false, error: { code: 'pass-refused', detail: ErrorText.of(error) } })
      return 3
    }
    if (!plan.event) {
      this.write({ ok: true, value: await inbox.brief() })
      return 0
    }
    let stored: number
    try { stored = await inbox.append(plan.event) }
    catch (error) {
      this.write({ ok: false, error: { code: 'write-failed', detail: ErrorText.of(error) } })
      return 5
    }
    let delivered = false
    try {
      const descriptor = await this.deps.discover({ configDir: null, identity: null,
        configIdentity: inbox.identity, runtimeChannel: inbox.channel })
      if (descriptor.ok && descriptor.value.configIdentity === inbox.identity && descriptor.value.runtimeChannel === inbox.channel) {
        const operation: string = 'snapins.passWake'
        const answer = await this.deps.client(descriptor.value).execute({ protocol: RemoteControlConst.protocol,
          requestId: this.deps.requestId(), operationId: this.deps.operationId(), operation,
          body: { passDirectory: inbox.directory } } as unknown as RemoteControlRequestUnion)
        delivered = answer.ok
      }
    } catch { delivered = false }
    this.write({ ok: true, value: { stored, delivered } })
    return 0
  }

  /**
   * Every outcome with an answer exits 0 (`docs/architecture/account-broker.md`): a failed choice is
   * a Main answer, and only a usage error, thrown before discovery, exits non-zero.
   */
  private async runPick(plan: Extract<AppClientCliPlan, { kind: 'pick' }>): Promise<number> {
    let config: AppConfig
    try { config = this.deps.loadConfig(plan.args) }
    catch (error) {
      // A selection that names no running instance, such as a config directory without an identity, is an answer.
      if (!(error instanceof AppClientCliError) || error.code === 'invalid-request') throw error
      this.write({ ok: true, value: AccountBrokerAnswers.main(AppClientCli.pickReasonsConst[error.code]) })
      return 0
    }
    const stop = new AbortController()
    const deadline = this.deps.pause(AppClientCli.pickDeadlineMsConst, stop.signal)
      .then(() => AccountBrokerAnswers.main('timeout'), () => AccountBrokerAnswers.main('timeout'))
    const answer = await Promise.race([this.pick(plan, config, stop.signal), deadline])
    stop.abort()
    this.write({ ok: true, value: answer })
    return 0
  }

  /** Like `accounts pick`: every outcome exits 0, and only a usage error, thrown before discovery, exits non-zero. */
  private async runReport(plan: Extract<AppClientCliPlan, { kind: 'report' }>): Promise<number> {
    const missed = (reason: AccountBrokerCliReason): AccountUsageReportResult => ({ recorded: false, reason })
    let config: AppConfig
    try { config = this.deps.loadConfig(plan.args) }
    catch (error) {
      if (!(error instanceof AppClientCliError) || error.code === 'invalid-request') throw error
      this.write({ ok: true, value: missed(AppClientCli.pickReasonsConst[error.code]) })
      return 0
    }
    const stop = new AbortController()
    const deadline = this.deps.pause(AppClientCli.pickDeadlineMsConst, stop.signal).then(() => missed('timeout'), () => missed('timeout'))
    const result = await Promise.race([this.report(plan, config, stop.signal), deadline])
    stop.abort()
    this.write({ ok: true, value: result })
    return 0
  }

  private async report(plan: Extract<AppClientCliPlan, { kind: 'report' }>, config: AppConfig, signal: AbortSignal): Promise<AccountUsageReportResult> {
    try {
      const descriptor = await this.deps.discover(config)
      if (!descriptor.ok) return { recorded: false, reason: AppClientCli.pickReasonsConst[descriptor.error.code] }
      if (!RemoteControlCapabilities.of(descriptor.value).includes('accounts.report')) return { recorded: false, reason: 'unsupported' }
      const operation: string = 'accounts.report'
      const response = await this.deps.client(descriptor.value, { timeoutMilliseconds: AppClientCli.pickDeadlineMsConst }).execute({
        protocol: RemoteControlConst.protocol, requestId: this.deps.requestId(), operationId: this.deps.operationId(), operation,
        body: {
          caller: plan.caller,
          purpose: plan.purpose,
          accountId: plan.accountId,
          ...(plan.provider === undefined ? {} : { provider: plan.provider }),
          models: plan.models,
        } } as unknown as RemoteControlRequestUnion, signal)
      if (response.ok) return { recorded: true }
      return { recorded: false, reason: response.error.code === 'timeout' ? 'timeout' : 'error' }
    } catch { return { recorded: false, reason: 'error' } }
  }

  private async pick(plan: Extract<AppClientCliPlan, { kind: 'pick' }>, config: AppConfig, signal: AbortSignal): Promise<AccountBrokerAnswer> {
    try {
      const descriptor = await this.deps.discover(config)
      if (!descriptor.ok) return AccountBrokerAnswers.main(AppClientCli.pickReasonsConst[descriptor.error.code])
      if (!RemoteControlCapabilities.of(descriptor.value).includes('accounts.pick')) return AccountBrokerAnswers.main('unsupported')
      const client = this.deps.client(descriptor.value, { timeoutMilliseconds: AppClientCli.pickDeadlineMsConst })
      const operation: string = 'accounts.pick'
      const execute = (withProviders: boolean) => client.execute({
        protocol: RemoteControlConst.protocol, requestId: this.deps.requestId(), operationId: this.deps.operationId(), operation,
        body: { caller: plan.caller, purpose: plan.purpose, ...(withProviders && plan.providers !== undefined ? { providers: plan.providers } : {}) },
      } as unknown as RemoteControlRequestUnion, signal)
      let response = await execute(true)
      // An older Jamat rejects `providers` on its strict v1 body with `invalid-request`; retry once without it.
      if (!response.ok && response.error.code === 'invalid-request' && plan.providers !== undefined)
        response = await execute(false)
      if (response.ok && AccountBrokerAnswers.is(response.value)) return response.value
      return AccountBrokerAnswers.main(!response.ok && response.error.code === 'timeout' ? 'timeout' : 'error')
    } catch { return AccountBrokerAnswers.main('error') }
  }

  private pickPlan(args: CliArguments): AppClientCliPlan {
    const caller = this.brokerCaller(args)
    const rawProviders = args.option('--providers')
    if (rawProviders === null) return { kind: 'pick', args, ...caller }
    const parts = rawProviders.split(',')
    if (parts.length === 0 || !parts.every(AccountBrokerAnswers.isProvider))
      throw new AppClientCliError('invalid-request', `--providers must be a comma-separated list of ${AccountBrokerAnswers.providersConst.join(', ')}`)
    if (new Set(parts).size !== parts.length)
      throw new AppClientCliError('invalid-request', '--providers must not repeat a provider')
    return { kind: 'pick', args, ...caller, providers: parts }
  }

  /** Arguments first, then stdin, all before discovery: a malformed report is a usage error. */
  private reportPlan(args: CliArguments): AppClientCliPlan {
    const caller = this.brokerCaller(args)
    const accountId = args.required('--account')
    if (!AccountBrokerAnswers.callerPatternConst.test(accountId))
      throw new AppClientCliError('invalid-request', '--account must be 1 to 64 characters of A-Z a-z 0-9 . _ -')
    const rawProvider = args.option('--provider')
    let provider: AccountBrokerProvider | undefined
    if (rawProvider !== null) {
      if (!AccountBrokerAnswers.isProvider(rawProvider))
        throw new AppClientCliError('invalid-request', `--provider must be one of ${AccountBrokerAnswers.providersConst.join(', ')}`)
      // Omit the default `claude` member so older strict v1 instances keep accepting Claude reports.
      switch (rawProvider) {
        case 'claude': break
        case 'antigravity':
        case 'codex': provider = rawProvider; break
        default: throw new Error(`Unknown broker provider: ${JSON.stringify(rawProvider)}`)
      }
    }
    let result: unknown
    try { result = JSON.parse(this.deps.readStdin()) }
    catch (error) { throw new AppClientCliError('invalid-request', `stdin must hold Claude's result JSON: ${ErrorText.of(error)}`) }
    const models = AccountBrokerAnswers.usageModels(result)
    if (models === null)
      throw new AppClientCliError('invalid-request', `stdin must hold modelUsage with 1 to ${AccountBrokerAnswers.maxModelsConst} models and whole token counts`)
    return { kind: 'report', args, ...caller, accountId, ...(provider === undefined ? {} : { provider }), models }
  }

  private brokerCaller(args: CliArguments): { caller: string; purpose: AccountBrokerPurpose } {
    const caller = args.required('--caller')
    if (!AccountBrokerAnswers.callerPatternConst.test(caller))
      throw new AppClientCliError('invalid-request', '--caller must be 1 to 64 characters of A-Z a-z 0-9 . _ -')
    const purpose = args.required('--purpose')
    const purposes: readonly string[] = AccountBrokerAnswers.purposesConst
    if (!purposes.includes(purpose))
      throw new AppClientCliError('invalid-request', `--purpose must be one of ${AccountBrokerAnswers.purposesConst.join(', ')}`)
    return { caller, purpose: purpose as AccountBrokerPurpose }
  }

  private sinceOf(args: CliArguments): number {
    const duration = /^(\d+(?:\.\d+)?)(m|h|d)$/.exec(args.option('--since') ?? '2h')
    const units: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 }
    const ms = duration === null ? NaN : Number(duration[1]) * units[duration[2]]!
    if (!Number.isFinite(ms) || ms <= 0)
      throw new AppClientCliError('invalid-request', '--since must be a positive duration such as 30m, 2h or 7d')
    return Math.max(0, this.deps.now() - ms)
  }

  private plan(args: CliArguments): AppClientCliPlan {
    if (args.command === 'perf report') return { kind: 'perf', since: this.sinceOf(args) }
    if (args.command === 'commands log')
      return { kind: 'command-log', since: this.sinceOf(args), failed: args.has('--failed'), grep: args.option('--grep'),
        limit: args.integer('--limit', 1, 5_000) ?? 200 }
    if (args.command === 'snapins pass brief') return { kind: 'pass', directory: args.required('--pass') }
    if (args.command === 'snapins pass event') return this.passPlan(args)
    if (args.command === 'accounts pick') return this.pickPlan(args)
    if (args.command === 'accounts report') return this.reportPlan(args)
    if (args.command === 'commit-svn-jamat') return this.commitPlan(args, 'svn')
    else if (args.command === 'commit-git-jamat') return this.commitPlan(args, 'git')
    else if (args.command === 'commit status') {
      const id = this.commitId(args)
      return { kind: 'commit-status', id, wait: args.has('--wait'), timeoutMs: this.commitTimeout(args) }
    }
    if (args.command === 'operations get')
      return {
        kind: 'operation',
        request: this.request('system.operations', {}, this.deps.requestId()),
        name: args.required('--operation'),
      }
    if (args.command.startsWith('todos ')) return this.todosPlan(args)
    if (args.command.startsWith('timed-sessions ')) return TimedSessionsCli.plan(args, this.deps)
    if (args.command === 'app restart')
      return { kind: 'call', operation: 'app.restart', body: {}, requestId: this.deps.requestId(), operationId: args.option('--operation-id') }
    if (args.command === 'tickets open') {
      const named = (option: '--stage' | '--mode' | '--agent' | '--model' | '--effort', field: string) => {
        const value = args.option(option)
        return value === null ? {} : { [field]: value }
      }
      const noWake = args.has('--no-wake')
      const selfSessionId = SelfSession.of(this.deps.env)?.sessionId ?? null
      const parentSessionId = args.option('--parent-session') ?? this.implicitParentSessionId(args)
      const wake = noWake ? (false as const) : selfSessionId === null ? undefined : { sessionId: selfSessionId }
      const fallbackWake = noWake
        ? { registered: false as const, reason: 'disabled by caller' }
        : selfSessionId === null
          ? { registered: false as const, reason: 'no calling session' }
          : { registered: false as const, reason: 'this AppClientUI does not support ticket open wake; update AppJamatV3' }
      return {
        kind: 'call',
        operation: 'tickets.open',
        requestId: this.deps.requestId(),
        operationId: args.option('--operation-id'),
        ...(wake === undefined ? {} : { optionalFields: ['wake'] }),
        fallbackWake,
        body: {
          url: args.required('--url'),
          ...named('--stage', 'stage'),
          ...named('--mode', 'isolation'),
          ...named('--agent', 'agent'),
          ...named('--model', 'model'),
          ...named('--effort', 'effort'),
          ...(parentSessionId === null ? {} : { parentSessionId }),
          ...(wake === undefined ? {} : { wake }),
        },
      }
    }
    if (args.command === 'tickets attempts')
      return { kind: 'call', operation: 'tickets.attempts', requestId: this.deps.requestId(), operationId: args.option('--operation-id'),
        body: { url: args.required('--url') } }
    if (args.command === 'tickets close')
      return { kind: 'call', operation: 'tickets.close', requestId: this.deps.requestId(), operationId: args.option('--operation-id'),
        body: { session: this.selfOrSelector(args) } }
    if (args.command === 'plans attempts')
      return { kind: 'call', operation: 'plans.attempts', requestId: this.deps.requestId(), operationId: args.option('--operation-id'),
        body: { path: resolve(this.deps.cwd(), args.required('--path')) } }
    if (args.command === 'plans watch') {
      const clear = args.has('--clear')
      const notifySession = args.option('--notify-session')
      const notifyText = args.option('--notify-text')
      const notifyPhases = args.option('--notify-on-phase')
      if (clear && (notifySession !== null || notifyText !== null || notifyPhases !== null))
        throw new AppClientCliError('invalid-request', '--clear cannot be combined with --notify-session, --notify-text or --notify-on-phase')
      if (!clear && (notifySession === null) !== (notifyText === null))
        throw new AppClientCliError('invalid-request', '--notify-session and --notify-text must be provided together')
      if (!clear && notifyPhases !== null && notifySession === null)
        throw new AppClientCliError('invalid-request', '--notify-on-phase requires --notify-session and --notify-text')
      if (!clear && notifySession === null)
        throw new AppClientCliError('invalid-request', 'plans watch needs --notify-session and --notify-text, or --clear')
      const onPhases = notifyPhases === null ? null
        : [...new Set(notifyPhases.split(',').map((phase) => AppClientCli.planWatchPhaseNamed(phase.trim())))]
      return { kind: 'call', operation: 'plans.watch', requestId: this.deps.requestId(), operationId: args.option('--operation-id'),
        ...(onPhases === null ? {} : { requiredFields: [{ option: '--notify-on-phase', field: 'onPhases' }] }),
        body: { path: resolve(this.deps.cwd(), args.required('--path')),
          ...(clear ? { clear: true as const }
            : { sessionId: notifySession!, text: notifyText!, ...(onPhases === null ? {} : { onPhases }) }) } }
    }
    if (args.command === 'plans open') {
      const named = (option: '--label' | '--number' | '--mode' | '--agent' | '--model' | '--effort', field: string) => {
        const value = args.option(option)
        return value === null ? {} : { [field]: value }
      }
      const kind = args.option('--kind') ?? 'plan'
      if (kind !== 'plan' && kind !== 'task') throw new AppClientCliError('invalid-request', '--kind must be plan or task')
      let caller: string | null = null
      if (args.has('--exclude-self')) {
        if (args.option('--mode') !== 'wc') throw new AppClientCliError('invalid-request', '--exclude-self belongs to a WC start: add --mode wc')
        const self = SelfSession.of(this.deps.env)
        if (self === null) throw new AppClientCliError('invalid-request', "--exclude-self needs JAMAT_V3_SESSION_ID, which only a Jamat session's terminal has")
        caller = self.sessionId
      }
      const items = args.option('--items')
      const owner = args.option('--owner')
      const tickets = args.values('--ticket').map((raw) => {
        const equals = raw.indexOf('=')
        const ref = equals > 0 ? raw.slice(0, equals).trim() : ''
        const ids = equals > 0 ? AppClientCli.itemIds(raw.slice(equals + 1)) : []
        if (!ref || ids.length === 0) throw new AppClientCliError('invalid-request', '--ticket must be <owner/repo#N>=<id,id>')
        return { ref, items: ids }
      })
      const parentSessionId = args.option('--parent-session') ?? this.implicitParentSessionId(args)
      return { kind: 'call', operation: 'plans.open', requestId: this.deps.requestId(), operationId: args.option('--operation-id'),
        body: { kind, path: resolve(this.deps.cwd(), args.required('--path')), title: args.required('--title'),
          ...(owner === null ? {} : { owner: resolve(this.deps.cwd(), owner) }), ...(items === null ? {} : { items: AppClientCli.itemIds(items) }),
          ...(tickets.length === 0 ? {} : { tickets }),
          ...named('--label', 'label'), ...named('--number', 'number'), ...named('--mode', 'isolation'), ...named('--agent', 'agent'),
          ...named('--model', 'model'), ...named('--effort', 'effort'), ...(caller === null ? {} : { caller }),
          ...(parentSessionId === null ? {} : { parentSessionId }) } }
    }
    if (args.command === 'call') {
      const bodyText = args.option('--body')
      const bodyFile = args.option('--body-file')
      let body: unknown = {}
      if (bodyText !== null)
        try { body = JSON.parse(bodyText) } catch (error) {
          throw new AppClientCliError('invalid-request', `--body is not JSON: ${ErrorText.of(error)}`)
        }
      else if (bodyFile !== null) body = this.deps.readJson(bodyFile)
      return {
        kind: 'call',
        operation: args.required('--operation'),
        body,
        requestId: this.deps.requestId(),
        operationId: args.option('--operation-id'),
      }
    }
    if (args.command === 'events watch') {
      const afterRevision = args.integer('--after-revision', 0, Number.MAX_SAFE_INTEGER)
      return { kind: 'events', ...(afterRevision === undefined ? {} : { afterRevision }) }
    }
    const requestId = this.deps.requestId()
    if (args.command === 'remote computers list')
      return {
        kind: 'local',
        request: this.localRequest('remote.computers.list', {}, requestId),
      }
    else if (args.command === 'remote pairing export')
      return {
        kind: 'local',
        request: this.localRequest('remote.pairing.export', {}, requestId),
      }
    else if (args.command === 'remote pairing import') {
      const bundle = this.pairingBundle(this.deps.readJson(args.required('--file')))
      return {
        kind: 'local',
        request: this.localRequest(
          'remote.pairing.import',
          { bundle },
          requestId,
          this.operationId(args),
        ),
      }
    } else if (args.command === 'status')
      return this.requestPlan(args, this.request('system.status', {}, requestId))
    else if (args.command === 'operations list')
      return this.requestPlan(args, this.request('system.operations', {}, requestId))
    else if (args.command === 'calls list')
      return this.requestPlan(args, this.request('system.calls', {}, requestId))
    else if (args.command === 'events poll') {
      const after = args.integer('--after', 0, Number.MAX_SAFE_INTEGER)
      const waitMs = args.integer('--wait-ms', 0, 30_000)
      return this.requestPlan(args, this.request('system.events', {
        ...(after === undefined ? {} : { after }),
        ...(waitMs === undefined ? {} : { waitMs }),
      }, requestId))
    }
    else if (args.command === 'projects list') {
      const categoryId = args.option('--category-id')
      const sort = args.option('--sort')
      if (sort !== null && sort !== 'alpha' && sort !== 'recent')
        throw new AppClientCliError('invalid-request', '--sort must be alpha or recent')
      return this.requestPlan(args, this.request('projects.list', {
          ...(categoryId === null ? {} : { categoryId }),
          ...(sort === null ? {} : { sort }),
        }, requestId))
    } else if (args.command === 'accounts list')
      return this.requestPlan(args, this.request('accounts.list', {}, requestId))
    else if (args.command === 'sessions list')
      return this.requestPlan(args, this.request('sessions.list', {}, requestId))
    else if (args.command === 'sessions create') {
      const group = AppClientCli.groupOf(args.option('--group'))
      return this.requestPlan(args, this.request(
          'sessions.create',
          {
            spec: this.sessionSpec(args),
            ...(args.has('--open-tab') ? { openTab: true } : {}),
            ...(group === null ? {} : { group }),
          },
          requestId,
          this.operationId(args),
        ))
    } else if (args.command === 'sessions reopen')
      return this.requestPlan(args, this.request(
          'sessions.reopen',
          { session: this.selector(args) },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions finalize') {
      const expect = args.option('--expect')
      if (expect !== null && expect !== 'stop')
        throw new AppClientCliError('invalid-request', '--expect must be stop')
      const acknowledgeSetup = args.option('--acknowledge-setup')
      return this.requestPlan(args, this.request(
          'sessions.finalize',
          {
            session: this.selector(args),
            ...(expect === null ? {} : { expect }),
            ...(acknowledgeSetup === null ? {} : { acknowledgeSetup }),
          },
          requestId,
          this.operationId(args),
        ))
    } else if (args.command === 'sessions worktree')
      return this.requestPlan(args, this.request(
          'sessions.worktree',
          { session: this.selfOrSelector(args) },
          requestId,
        ))
    else if (args.command === 'sessions sync')
      return this.requestPlan(args, this.request('sessions.sync', { session: this.selfOrSelector(args) }, requestId, this.operationId(args)))
    else if (args.command === 'sessions conflicts')
      return this.requestPlan(args, this.request('sessions.conflicts', { session: this.selfOrSelector(args) }, requestId))
    else if (args.command === 'sessions resolve-conflict') {
      const option = args.required('--option')
      if (option !== 'merged' && option !== 'take-incoming' && option !== 'keep-mine' && option !== 'keep-both' && option !== 'union')
        throw new AppClientCliError('invalid-request', '--option must be merged, take-incoming, keep-mine, keep-both or union')
      const kind = args.option('--kind')
      if (kind !== null && kind !== 'text' && kind !== 'property' && kind !== 'tree' && kind !== 'diverged')
        throw new AppClientCliError('invalid-request', '--kind must be text, property, tree or diverged')
      const path = args.option('--path')
      const pathsFile = args.option('--paths-file')
      if ([path !== null, pathsFile !== null, args.has('--all')].filter((named) => named).length !== 1)
        throw new AppClientCliError('invalid-request', 'Name the paths with exactly one of --path, --paths-file or --all')
      if (path !== null)
        return this.requestPlan(args, this.request(
            'sessions.resolveConflict',
            { session: this.selfOrSelector(args), path, ...kind === null ? {} : { kind }, option },
            requestId,
            this.operationId(args),
          ))
      if (args.option('--computer') !== null)
        throw new AppClientCliError('invalid-request', '--paths-file and --all are local only; settle a path of another computer with --path')
      if (kind !== null && args.has('--all'))
        throw new AppClientCliError('invalid-request', '--kind cannot be combined with --all; each path keeps its own kind')
      return this.requestPlan(args, this.request(
          'sessions.resolveConflicts',
          { session: this.selfOrSelector(args), paths: pathsFile === null ? 'all' : this.conflictPaths(pathsFile), ...kind === null ? {} : { kind }, option },
          requestId,
          this.operationId(args),
        ))
    }
    else if (args.command === 'sessions back-to-work')
      return this.requestPlan(args, this.request('sessions.backToWork', { session: this.selfOrSelector(args) }, requestId, this.operationId(args)))
    else if (args.command === 'sessions solve-with-agent')
      return this.requestPlan(args, this.request('sessions.solveWithAgent', { session: this.selector(args) }, requestId, this.operationId(args)))
    else if (args.command === 'sessions helper-done') {
      const selfId = SelfSession.of(this.deps.env)?.sessionId ?? null
      const explicitHelper = args.option('--helper-session-id')?.trim() ?? null
      if (selfId !== null && explicitHelper !== null && explicitHelper !== selfId)
        throw new AppClientCliError('invalid-request', '--helper-session-id conflicts with JAMAT_V3_SESSION_ID')
      const helperSessionId = selfId ?? explicitHelper
      if (helperSessionId === null || helperSessionId === '')
        throw new AppClientCliError('invalid-request', 'sessions helper-done requires JAMAT_V3_SESSION_ID (inside the helper terminal) or --helper-session-id')
      const waitAtRaw = args.required('--wait-at')
      const waitAt = Number(waitAtRaw)
      if (!/^\d+$/.test(waitAtRaw) || !Number.isSafeInteger(waitAt) || waitAt < 0)
        throw new AppClientCliError('invalid-request', '--wait-at must be a non-negative integer timestamp')
      return this.requestPlan(args, this.request('sessions.reportWaitHelper', {
        session: this.selector(args),
        helperSessionId,
        actionId: args.required('--action-id'),
        waitAt,
        cause: args.required('--cause'),
        changed: args.required('--changed'),
        nextPress: args.required('--next-press'),
        avoidance: args.required('--avoidance'),
      }, requestId, this.operationId(args)))
    }
    else if (args.command === 'sessions close')
      return this.requestPlan(args, this.request(
          'sessions.remove',
          { session: this.selector(args) },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions purge')
      return this.requestPlan(args, this.request(
          'sessions.remove',
          { session: this.selector(args), erase: true as const },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions remove')
      return this.requestPlan(args, this.request(
          'sessions.remove',
          { session: this.selector(args), ...args.has('--erase') ? { erase: true as const } : {} },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions discard-worktree')
      return this.requestPlan(args, this.request(
          'sessions.discardWorktree',
          { session: this.selector(args) },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions retry-setup') {
      const acknowledgeSetup = args.option('--acknowledge-setup')
      return this.requestPlan(args, this.request(
          'sessions.retrySetup',
          { session: this.selector(args), ...(acknowledgeSetup === null ? {} : { acknowledgeSetup }) },
          requestId,
          this.operationId(args),
        ))
    } else if (args.command === 'sessions finish-worktree') {
      const choice = args.required('--choice')
      if (choice !== 'commit' && choice !== 'discard' && choice !== 'keep')
        throw new AppClientCliError('invalid-request', '--choice must be commit, discard or keep')
      const ending = args.option('--ending')
      if (ending !== null && ending !== 'remove' && ending !== 'keep' && ending !== 'continue')
        throw new AppClientCliError('invalid-request', '--ending must be remove, keep or continue')
      if (ending !== null && choice !== 'commit')
        throw new AppClientCliError('invalid-request', '--ending goes with --choice commit')
      if (args.has('--agent') && choice !== 'commit')
        throw new AppClientCliError('invalid-request', '--agent goes with --choice commit: it starts the merger for the conflicts that are left')
      if (args.has('--refresh-preparation') && (choice !== 'commit' || args.has('--agent')))
        throw new AppClientCliError('invalid-request', '--refresh-preparation goes with --choice commit and does not start a conflict resolver')
      const reason = args.option('--reason')
      if (reason !== null && choice !== 'discard')
        throw new AppClientCliError('invalid-request', '--reason goes with --choice discard: it tells the person why you ask for Discard')
      if (reason !== null && (reason.trim() === '' || reason.length > 800 || [...reason].some((character) => character < ' ')))
        throw new AppClientCliError('invalid-request', '--reason is one line of at most 800 characters')
      const acknowledgeSetup = args.option('--acknowledge-setup')
      return this.requestPlan(args, this.request(
          'sessions.finishWorktree',
          {
            session: this.selfOrSelector(args),
            choice,
            ...(ending === null ? {} : { ending }),
            ...(reason === null ? {} : { reason }),
            ...(acknowledgeSetup === null ? {} : { acknowledgeSetup }),
            ...(args.has('--confirm-working') ? { confirmWorking: true as const } : {}),
            ...(args.has('--refresh-preparation') ? { refreshPreparation: true as const } : {}),
            ...(args.has('--agent') ? { agent: true as const } : {}),
          },
          requestId,
          this.operationId(args),
        ))
    } else if (args.command === 'sessions update-main') {
      const confirmLive = args.option('--confirm-live')
      return this.requestPlan(args, this.request(
          'sessions.updateMain',
          {
            session: this.selfOrSelector(args),
            ...(confirmLive === null ? {} : { confirmLive: confirmLive.split(',').map((id) => id.trim()).filter((id) => id !== '') }),
          },
          requestId,
          this.operationId(args),
        ))
    } else if (args.command === 'sessions notifies') {
      const sessionId = args.option('--session-id')
      return this.requestPlan(args, this.request('sessions.notifies', {
        ...(sessionId === null ? {} : { sessionId }),
      }, requestId))
    } else if (args.command === 'sessions wait')
      return this.sessionWaitPlan(args, requestId)
    else if (args.command === 'sessions waits') {
      const hasSelector = args.has('--self')
        || args.option('--session-id') !== null
        || args.option('--number') !== null
        || args.option('--working-directory') !== null
      const selector = hasSelector ? this.selfOrSelector(args) : null
      return {
        kind: 'call',
        operation: 'sessions.waits',
        requestId,
        operationId: args.option('--operation-id'),
        body: selector !== null && selector.kind === 'sessionId' ? { sessionId: selector.sessionId } : {},
        ...(selector !== null && selector.kind !== 'sessionId'
          ? { resolveSessionId: { selector, workingDirectory: args.option('--working-directory') } }
          : {}),
      }
    } else if (args.command === 'sessions unwait') {
      const id = args.option('--id')
      const all = args.has('--all')
      if ((id === null) === !all)
        throw new AppClientCliError('invalid-request', 'sessions unwait needs exactly one of --id and --all')
      const selector = this.selfOrSelector(args)
      return {
        kind: 'call',
        operation: 'sessions.unwait',
        requestId,
        operationId: args.option('--operation-id'),
        body: {
          ...(selector.kind === 'sessionId' ? { sessionId: selector.sessionId } : {}),
          ...(all ? { all: true as const } : { id: id! }),
        },
        ...(selector.kind !== 'sessionId'
          ? { resolveSessionId: { selector, workingDirectory: args.option('--working-directory') } }
          : {}),
      }
    } else if (args.command === 'sessions children')
      return this.requestPlan(args, this.request('sessions.children', { sessionId: args.required('--session-id') }, requestId))
    else if (args.command === 'sessions parent') {
      const parentSession = args.option('--parent-session')
      const parentKind = args.option('--parent-kind')
      const clear = args.has('--clear')
      if (clear && (parentSession !== null || parentKind !== null))
        throw new AppClientCliError('invalid-request', '--clear cannot be used with --parent-session or --parent-kind')
      if (!clear && parentSession === null && parentKind === null)
        throw new AppClientCliError('invalid-request', 'sessions parent needs --parent-session and --parent-kind, or --clear')
      if (!clear && (parentSession === null || parentKind === null))
        throw new AppClientCliError('invalid-request', '--parent-session and --parent-kind must be provided together')
      return this.requestPlan(args, this.request(
        'sessions.parent',
        {
          session: this.selfOrSelector(args),
          parent: clear ? null : { sessionId: parentSession!, kind: AppClientCli.parentKindOf(parentKind!) },
        },
        requestId,
        this.operationId(args),
      ))
    }
    else if (args.command === 'sessions worktree-results') {
      const tag = args.option('--tag')
      const sessionId = args.option('--session-id')
      return this.requestPlan(args, this.request(
          'sessions.worktreeResults',
          {
            ...(tag === null ? {} : { tag }),
            ...(sessionId === null ? {} : { sessionId }),
            ...(args.has('--unacknowledged') ? { unacknowledged: true as const } : {}),
          },
          requestId,
        ))
    } else if (args.command === 'sessions acknowledge-worktree-result')
      return this.requestPlan(args, this.request(
          'sessions.acknowledgeWorktreeResult',
          { actionId: args.required('--action-id') },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions cleanup-worktree')
      return this.requestPlan(args, this.request(
          'sessions.cleanupWorktree',
          { session: this.selector(args) },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions color')
      return this.requestPlan(args, this.request(
          'sessions.color',
          {
            session: this.selector(args),
            color: AppClientCli.colorNamed(args.required('--color')),
          },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions group')
      return this.requestPlan(args, this.request(
          'sessions.group',
          {
            session: this.selector(args),
            group: AppClientCli.groupNamed(args.required('--group')),
          },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'sessions automation') {
      const state = args.option('--state')
      const clear = args.has('--clear')
      if (state !== null && clear)
        throw new AppClientCliError('invalid-request', '--state and --clear cannot be used together')
      if (state === null && !clear)
        throw new AppClientCliError('invalid-request', 'sessions automation needs --state or --clear')
      return this.requestPlan(args, this.request(
        'sessions.automation',
        { session: this.selfOrSelector(args), state: state === null ? null : AppClientCli.automationStateNamed(state) },
        requestId,
        this.operationId(args),
      ))
    }
    else if (args.command === 'sessions items') {
      const items = args.option('--items')
      const path = args.option('--path')
      if (!args.has('--set') && (items !== null || path !== null))
        throw new AppClientCliError('invalid-request', '--items and --path belong to sessions items --set')
      if (args.has('--set') && items === null) throw new AppClientCliError('invalid-request', 'sessions items --set needs --items')
      return { kind: 'call', operation: 'sessions.items', requestId, operationId: args.option('--operation-id'),
        body: { sessionId: this.itemsSession(args),
          ...(args.has('--set') ? { set: { ids: AppClientCli.itemIds(items!), ...(path === null ? {} : { path: resolve(this.deps.cwd(), path) }) } } : {}) } }
    }
    else if (args.command === 'sessions deliver')
      return { kind: 'call', operation: 'sessions.deliver', requestId, operationId: args.option('--operation-id'),
        body: { sessionId: this.itemsSession(args), items: AppClientCli.itemIds(args.required('--items')) } }
    else if (args.command === 'sessions note') {
      const note = args.option('--note')
      const clear = args.has('--clear')
      if (note !== null && clear)
        throw new AppClientCliError('invalid-request', '--note and --clear cannot be used together')
      if (note === null && !clear)
        return this.requestPlan(args, this.request(
          'sessions.note',
          { session: this.selfOrSelector(args) },
          requestId,
        ))
      return this.requestPlan(args, this.request(
        'sessions.setNote',
        { session: this.selfOrSelector(args), note: clear ? null : note },
        requestId,
        this.operationId(args),
      ))
    }
    else if (args.command === 'sessions transcript')
      return this.requestPlan(args, this.request(
          'sessions.transcript',
          { session: this.selector(args) },
          requestId,
        ))
    else if (args.command === 'sessions scripts') {
      const runId = args.option('--run-id')
      return this.requestPlan(args, this.request(
          'sessions.scripts',
          { session: this.selfOrSelector(args), ...(runId === null ? {} : { runId }) },
          requestId,
        ))
    } else if (args.command === 'sessions scripts run') {
      const kind = args.option('--kind')
      if (kind !== null && kind !== 'requested' && kind !== 'service')
        throw new AppClientCliError('invalid-request', `Unknown --kind ${JSON.stringify(kind)}; use requested or service`)
      const wait = args.has('--wait')
      if (kind === 'service' && (wait || args.option('--timeout-ms') !== null))
        throw new AppClientCliError('invalid-request', '--wait and --timeout-ms do not apply to --kind service; a service runs until it is stopped')
      if (args.option('--timeout-ms') !== null && !wait)
        throw new AppClientCliError('invalid-request', '--timeout-ms requires --wait for sessions scripts run')
      const timeoutMs = args.integer('--timeout-ms', 1, ScriptRunReader.timeoutMaximumMillisecondsConst)
        ?? ScriptRunReader.timeoutMillisecondsConst
      const cwd = args.option('--cwd')
      const title = args.option('--title')
      return {
        ...this.requestPlan(args, this.request(
          'sessions.runScript',
          {
            session: this.selfOrSelector(args),
            command: args.required('--command'),
            ...(cwd === null ? {} : { cwd }),
            ...(title === null ? {} : { title }),
            ...(kind === 'service' ? { kind } : {}),
          },
          requestId,
          this.operationId(args),
        )),
        ...(wait ? { scriptWaitMs: timeoutMs } : {}),
        ...(kind === 'service' ? { serviceSettle: true as const } : {}),
      }
    } else if (args.command === 'sessions scripts stop')
      return this.requestPlan(args, this.request(
        'sessions.stopScript',
        { session: this.selfOrSelector(args), runId: args.required('--run-id') },
        requestId,
        this.operationId(args),
      ))
    else if (args.command === 'commit cancel')
      return this.requestPlan(args, this.request('tabs.cancelCommit',
        { commitSessionId: this.commitId(args) }, requestId, this.operationId(args)))
    else if (args.command === 'commit propose') {
      if (!args.has('--self'))
        throw new AppClientCliError('invalid-request', 'commit propose is the command of a worker and needs --self')
      const messageFile = args.option('--message-file')
      const message = messageFile === null ? args.option('--message') : this.deps.readMessage(messageFile)
      if (message === null) throw new AppClientCliError('invalid-request', 'commit propose needs --message or --message-file')
      if (!message.trim()) throw new AppClientCliError('invalid-request', 'The proposed commit message is empty')
      const actionsFile = args.option('--actions-file')
      const actions = actionsFile === null ? null : this.actionsOf(actionsFile)
      const ending = args.option('--ending')
      if (ending !== null && ending !== 'remove' && ending !== 'keep' && ending !== 'continue')
        throw new AppClientCliError('invalid-request', '--ending must be remove, keep or continue')
      return this.requestPlan(args, this.request(
          'sessions.proposeCommit',
          { session: this.selfOrSelector(args), message: CommitMessageFile.validate(message), ...(args.option('--directory') === null ? {} : { directory: args.option('--directory')! }),
            ...(actions === null ? {} : { actions }), ...(ending === null ? {} : { ending }) },
          requestId,
          this.operationId(args),
        ))
    }
    else if (args.command === 'tabs list')
      return this.requestPlan(args, this.request('tabs.list', {}, requestId))
    else if (args.command === 'tabs open')
      return this.requestPlan(args, this.request(
          'tabs.open',
          { session: this.selector(args) },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'files pull') {
      if (args.option('--computer') === null)
        throw new AppClientCliError('invalid-request', 'files pull copies from another computer; name it with --computer')
      return {
        ...this.requestPlan(args, this.request('files.list', { session: this.selector(args), path: args.required('--path') }, requestId)),
        pull: { to: resolve(this.deps.cwd(), args.required('--to')), overwrite: args.has('--overwrite') },
      }
    }
    else if (args.command === 'tabs open-file')
      return this.requestPlan(args, this.request(
          'tabs.openFile',
          { session: this.selfOrSelector(args), path: args.required('--path') },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'tabs focus')
      return this.requestPlan(args, this.request(
          'tabs.focus',
          { panelId: args.required('--panel-id') },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'tabs close')
      return this.requestPlan(args, this.request(
          'tabs.close',
          { panelId: args.required('--panel-id') },
          requestId,
          this.operationId(args),
        ))
    else if (args.command === 'terminal peek') {
      const cols = args.integer('--cols', 2, 1_000)
      const rows = args.integer('--rows', 1, 500)
      if ((cols === undefined) !== (rows === undefined))
        throw new AppClientCliError(
          'invalid-request',
          '--cols and --rows must be provided together',
        )
      const timeoutMs = args.integer('--timeout-ms', 50, 60_000)
      return this.requestPlan(args, this.request('terminal.peek', {
          session: this.selector(args),
          ...(cols === undefined ? {} : { cols }),
          ...(rows === undefined ? {} : { rows }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        }, requestId))
    } else if (args.command === 'terminal send') {
      const timeoutMs = args.integer('--timeout-ms', 50, 60_000)
      return this.requestPlan(args, this.request('terminal.send', {
          session: this.selector(args),
          text: args.required('--text'),
          ...(args.has('--enter') ? { enter: true } : {}),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        }, requestId, this.operationId(args)))
    } else if (args.command === 'terminal deliver') {
      const readyTimeoutMs = args.integer(
        '--ready-timeout-ms',
        RemoteControlDeliverConst.readyTimeoutMinimumMillisecondsConst,
        RemoteControlDeliverConst.readyTimeoutMaximumMillisecondsConst,
      ) ?? RemoteControlDeliverConst.readyTimeoutMillisecondsConst
      const submitTimeoutMs = args.integer(
        '--submit-timeout-ms',
        RemoteControlDeliverConst.submitTimeoutMinimumMillisecondsConst,
        RemoteControlDeliverConst.submitTimeoutMaximumMillisecondsConst,
      ) ?? RemoteControlDeliverConst.submitTimeoutMillisecondsConst
      return {
        ...this.requestPlan(args, this.request('terminal.deliver', {
          session: this.selector(args),
          text: args.required('--text'),
          ...(args.has('--typed') ? { input: 'typed' as const } : {}),
          readyTimeoutMs,
          submitTimeoutMs,
          ...(args.has('--queue') ? { queue: true } : {}),
        }, requestId, this.operationId(args))),
        // The host may spend ready + compose + submit before it answers, which can outlast the
        // client's 65 s default; 5 s covers the round trip itself.
        clientTimeoutMs: readyTimeoutMs + RemoteControlDeliverConst.composeTimeoutMillisecondsConst
          + submitTimeoutMs + AppClientCli.deliverMarginMillisecondsConst,
      }
    } else
      throw new Error(`Unknown parsed CLI command: ${JSON.stringify(args.command)}`)
  }

  private commitPlan(args: CliArguments, vcs: 'svn' | 'git'): CommitPlan {
    const self = args.has('--self') ? SelfSession.of(this.deps.env) : null
    const selector = args.has('--self') ? self === null ? null : { kind: 'sessionId' as const, sessionId: self.sessionId } : this.selector(args)
    const messageFile = args.option('--message-file')
    const message = messageFile === null ? args.option('--message') : this.deps.readMessage(messageFile)
    if (message !== null) CommitMessageFile.validate(message)
    const scope = args.option('--path')
    if (scope !== null && !scope.trim()) throw new AppClientCliError('invalid-request', '--path cannot be empty')
    const pathsFile = args.option('--paths-file')
    let paths: RemoteControlCommitPath[] | undefined
    if (pathsFile !== null) {
      const input = this.deps.readJson(pathsFile)
      if (scope !== null || !Array.isArray(input) || input.length === 0 || input.length > 5_000)
        throw new AppClientCliError('invalid-request', '--paths-file must contain a JSON array of 1 to 5000 paths and cannot be combined with --path')
      paths = input.map((entry: unknown): RemoteControlCommitPath => {
        const target = JsonShape.record(entry)
        const path = typeof entry === 'string' ? entry : target?.path
        const keys = target === null ? '' : Object.keys(target).sort().join(',')
        // Exact keys: a misspelled depth must never fall back to a whole directory, and a node-only
        // directory that checks nothing would name nothing.
        if (typeof path !== 'string' || !path.trim() || /[\0\r\n]/.test(path)
          || (typeof entry !== 'string' && (target === null || (keys !== 'depth,path' && keys !== 'checked,depth,path')
            || (target.checked !== undefined && typeof target.checked !== 'boolean')
            || !(target.depth === 'infinity' || (target.depth === 'empty' && target.checked !== false)))))
          throw new AppClientCliError('invalid-request',
            '--paths-file entries must be literal paths or { "path": "...", "depth": "empty" | "infinity", "checked"?: boolean }; "checked": false needs "depth": "infinity"')
        const absolute = resolve(this.deps.cwd(), path)
        // `checked: true` is the default and is not sent, so an older Jamat still opens that review.
        if (typeof entry === 'string') return absolute
        else if (target?.depth === 'empty') return { path: absolute, depth: 'empty' }
        else if (target?.depth === 'infinity') return target.checked === false ? { path: absolute, depth: 'infinity', checked: false } : { path: absolute, depth: 'infinity' }
        else throw new Error(`Unknown commit path depth: ${JSON.stringify(target?.depth)}`)
      })
    }
    const fallback = args.option('--fallback') ?? 'tortoise'
    if (fallback !== 'tortoise' && fallback !== 'report') throw new AppClientCliError('invalid-request', '--fallback must be tortoise or report')
    return { kind: 'commit', args, vcs, selector, scope, workingDirectory: args.option('--working-directory'), message, messageFile, fallback,
      ...(paths === undefined ? {} : { paths }),
      wait: args.has('--wait'), timeoutMs: this.commitTimeout(args),
      requestId: this.deps.requestId(), operationId: this.operationId(args) }
  }

  /** Paths as `sessions conflicts` lists them, relative to the action's root: never resolved against this directory. */
  private conflictPaths(file: string): string[] {
    const input = this.deps.readJson(file)
    if (!Array.isArray(input) || input.length === 0 || input.length > 2_000
      || input.some((path: unknown) => typeof path !== 'string' || !path.trim() || /[\0\r\n]/.test(path)))
      throw new AppClientCliError('invalid-request', '--paths-file must contain a JSON array of 1 to 2000 conflicted paths as sessions conflicts lists them')
    return input as string[]
  }

  /** The commit actions of `commit propose`: a JSON array the client checks against each kind. */
  private actionsOf(file: string): unknown[] {
    const parsed = this.deps.readJson(file)
    if (!Array.isArray(parsed)) throw new AppClientCliError('invalid-request', '--actions-file must contain a JSON array of commit actions')
    return parsed
  }

  private commitId(args: CliArguments): string {
    const id = args.required('--commit-session-id')
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new AppClientCliError('invalid-request', '--commit-session-id must be a UUID')
    return id
  }

  private async runCommit(plan: CommitPlan): Promise<number> {
    const config = this.deps.loadConfig(plan.args)
    const descriptor = await this.deps.discover(config)
    if (!descriptor.ok) return descriptor.error.code === 'unavailable'
      ? this.finishAside(plan, 'jamat-unavailable') : this.finishFailure(plan, descriptor.error)
    if (!RemoteControlCapabilities.of(descriptor.value).includes('tabs.openCommit'))
      return this.finishFailure(plan, { code: 'unavailable', detail: 'tabs.openCommit is not exposed by this AppClientUI' })
    if (plan.selector === null) return this.finishAside(plan, 'session-not-open')
    const client = this.deps.client(descriptor.value)
    const listed = await client.execute(this.request('sessions.list', {}, this.deps.requestId()))
    if (!listed.ok) return this.finishFailure(plan, listed.error)
    const snapshot = SessionsSnapshotValidation.parse(listed.value)
    if (snapshot === null) return this.finishFailure(plan, { code: 'operation-failed', detail: 'AppClientUI returned an invalid sessions snapshot' })
    const canonical = await new SessionSelectorResolver({ list: async () => ({ ok: true, value: snapshot }) })
      .canonical(plan.selector, plan.workingDirectory ?? undefined)
    if (!canonical.ok) return canonical.error.code === 'not-found'
      ? this.finishAside(plan, 'session-not-open') : this.finishFailure(plan, canonical.error)
    const session = snapshot.sessions.find((info) => info.sessionId === canonical.value.sessionId)
    if (session?.life !== 'live') return this.finishAside(plan, 'session-not-open')
    if (plan.wait && !RemoteControlCapabilities.of(descriptor.value).includes('tabs.commitStatus'))
      return this.finishFailure(plan, { code: 'unavailable', detail: 'tabs.commitStatus is not exposed by this AppClientUI; update Jamat before waiting for native review' })
    const response = await client.execute(this.request('tabs.openCommit', {
      session: canonical.value, vcs: plan.vcs,
      ...(plan.scope === null ? {} : { scope: plan.scope }), ...(plan.message === null ? {} : { message: plan.message }),
      ...(plan.paths === undefined ? {} : { paths: plan.paths }),
    }, plan.requestId, plan.operationId))
    if (response.ok && plan.wait) {
      const opened = JsonShape.record(response.value)
      if (opened?.kind !== 'commit-opened' || typeof opened.commitSessionId !== 'string')
        return this.finishFailure(plan, { code: 'operation-failed', detail: 'The commit opened without a trackable UUID; its outcome is unknown' })
      return this.readCommitStatus(client, opened.commitSessionId, true, plan.timeoutMs, config)
    }
    this.write(response)
    return AppClientCli.exitCode(response.ok ? null : response.error.code)
  }

  private commitTimeout(args: CliArguments): number {
    if (args.option('--timeout-ms') !== null && !args.has('--wait'))
      throw new AppClientCliError('invalid-request', '--timeout-ms requires --wait for commit commands')
    return args.integer('--timeout-ms', 1, CommitStatusReader.timeoutMillisecondsConst) ?? CommitStatusReader.timeoutMillisecondsConst
  }

  private static closedCancel(value: unknown, id: string): boolean {
    return CommitStatusReader.valid(value, id) && value.state === 'cancelled' && value.closed
  }

  /**
   * The cancel answer can carry the review as it was before its window closed, and the closed,
   * cancelled state follows a moment later. Read the same review until it closes, within a bound,
   * instead of reporting a cancel that did happen as failed.
   */
  private async confirmCancel(client: AppClientCliClientPort, plan: Extract<AppClientCliPlan, { kind: 'request' }>,
    answer: RemoteControlResponse, id: string): Promise<number> {
    const reader = new CommitStatusReader({
      read: signal => client.execute(this.request('tabs.commitStatus', { commitSessionId: id }, this.deps.requestId()), signal),
      now: this.deps.now, pause: this.deps.pause,
    })
    let status: RemoteControlResponse
    try {
      status = await reader.read(id, true, AppClientCli.cancelCloseWaitMsConst, this.deps.signal)
    } catch (error) {
      return this.finishFailure(plan, { code: 'operation-failed',
        detail: `The review did not close as cancelled within ${AppClientCli.cancelCloseWaitMsConst / 1_000} s; check it with commit status before reopening: ${ErrorText.of(error)}` })
    }
    if (!status.ok) return this.finishFailure(plan, status.error)
    if (AppClientCli.closedCancel(status.value, id)) {
      this.write({ ...answer, value: status.value })
      return 0
    }
    const state = CommitStatusReader.valid(status.value, id) ? status.value.state : 'unknown'
    return this.finishFailure(plan, { code: 'operation-failed',
      detail: `The review closed as ${state}, not cancelled; check it with commit status before reopening` })
  }

  /**
   * A restarted client listens on a new port with a new token, so an `unavailable` answer discovers it
   * again; the review it restores keeps its UUID, and the next read reaches it there.
   */
  private async readCommitStatus(client: AppClientCliClientPort, id: string, wait: boolean, timeoutMs: number, config: AppConfig): Promise<number> {
    let current = client
    const reader = new CommitStatusReader({
      read: async (signal) => {
        const answer = await current.execute(this.request('tabs.commitStatus', { commitSessionId: id }, this.deps.requestId()), signal)
        if (answer.ok || answer.error.code !== 'unavailable') return answer
        const descriptor = await this.deps.discover(config)
        if (descriptor.ok) current = this.deps.client(descriptor.value)
        return answer
      },
      now: this.deps.now, pause: this.deps.pause,
    })
    const response = await reader.read(id, wait, timeoutMs, this.deps.signal)
    this.write(response)
    return AppClientCli.exitCode(response.ok ? null : response.error.code)
  }

  private async finishAside(plan: CommitPlan, reason: CommitAsideRequest['reason'], scope = resolve(this.deps.cwd(), plan.scope ?? '.')): Promise<number> {
    if (plan.fallback === 'report') {
      this.write({ ok: true, value: { kind: 'fallback-required', reason, scope,
        ...(plan.paths === undefined ? {} : { paths: plan.paths }) } })
      return 0
    } else if (plan.fallback !== 'tortoise') throw new Error(`Unknown commit fallback: ${JSON.stringify(plan.fallback)}`)
    // Tortoise has no depth per target, so it would open the directory with its subtree.
    if (plan.paths?.some((path) => typeof path !== 'string' && path.depth === 'empty'))
      return this.finishFailure(plan, { code: 'invalid-request', detail: 'Tortoise cannot keep a directory to its own node; open this review in Jamat' })
    // Tortoise checks every row it shows, so a shown-only project would be committed whole (r345).
    if (plan.paths?.some((path) => typeof path !== 'string' && path.checked === false))
      return this.finishFailure(plan, { code: 'invalid-request', detail: 'Tortoise cannot show rows unchecked; open this review in Jamat' })
    const messageFile = plan.messageFile === null
      ? plan.message === null ? null : await this.deps.writeMessageFile(plan.message)
      : resolve(this.deps.cwd(), plan.messageFile)
    const result = await this.deps.aside.open({ vcs: plan.vcs, scope, messageFile, reason,
      ...(plan.paths === undefined ? {} : { paths: plan.paths.map((path) => typeof path === 'string' ? path : path.path) }) })
    this.write(result)
    return AppClientCli.exitCode(result.ok ? null : result.error.code)
  }

  private requestPlan(
    args: CliArguments,
    request: RemoteControlRequestUnion,
  ): Extract<AppClientCliPlan, { kind: 'request' }> {
    const computer = args.option('--computer')
    if (computer !== null && computer.trim().length === 0)
      throw new AppClientCliError('invalid-request', '--computer must not be empty')
    if (computer !== null && request.operation === 'sessions.create' && request.body.spec.notify !== undefined)
      throw new AppClientCliError('invalid-request', '--notify-* options are local only and cannot be used with --computer')
    if (computer !== null && args.has('--self'))
      throw new AppClientCliError('invalid-request', '--self belongs to this computer; name the source session explicitly with --session-id')
    if (computer !== null && (args.option('--acknowledge-setup') !== null || args.has('--confirm-working') || args.option('--confirm-live') !== null))
      throw new AppClientCliError('invalid-request', 'Human agreements must be confirmed in the source Session actions view')
    if (computer !== null
      && request.operation === 'sessions.create'
      && args.has('--open-tab'))
      throw new AppClientCliError(
        'invalid-request',
        '--open-tab is a local UI option and cannot be used with --computer',
      )
    return {
      kind: 'request',
      request,
      computer,
      workingDirectory: args.option('--working-directory'),
    }
  }

  private sessionSpec(args: CliArguments): SessionCreateSpec {
    const directory = args.option('--directory')
    const categoryId = args.option('--category-id')
    const projectPath = args.option('--project-path')
    if (directory !== null && (categoryId !== null || projectPath !== null))
      throw new AppClientCliError(
        'invalid-request',
        '--directory cannot be combined with --category-id or --project-path',
      )
    if ((categoryId === null) !== (projectPath === null))
      throw new AppClientCliError(
        'invalid-request',
        '--category-id and --project-path must be provided together',
      )
    const directorySpec: SessionCreateSpec['directory'] = directory !== null
      ? { mode: 'adHoc', path: directory }
      : categoryId !== null && projectPath !== null
        ? { mode: 'project', categoryId, projectPath }
        : { mode: 'default' }
    const agentId = args.option('--agent')
    const mode = args.option('--mode')
    const nativeSessionId = args.option('--native-session-id')
    const forkParentId = args.option('--fork-parent-id')
    const initialPrompt = args.option('--prompt')
    const model = args.option('--model')
    const effort = args.option('--effort')
    if (agentId === null
      && [mode, nativeSessionId, forkParentId, initialPrompt, model, effort, args.option('--account')].some((value) => value !== null))
      throw new AppClientCliError('invalid-request', 'Agent options require --agent')
    if (agentId !== null && agentId !== 'claude' && agentId !== 'codex' && agentId !== 'antigravity')
      throw new AppClientCliError('invalid-request', '--agent must be claude, codex or antigravity')
    if (mode !== null && mode !== 'new' && mode !== 'continue' && mode !== 'resume' && mode !== 'fork')
      throw new AppClientCliError(
        'invalid-request',
        '--mode must be new, continue, resume or fork',
      )
    const worktree = args.option('--worktree')
    const baseRef = args.option('--base-ref')
    if (baseRef !== null && worktree === null)
      throw new AppClientCliError('invalid-request', '--base-ref requires --worktree')
    const owner = args.option('--worktree-owner')
    if (owner !== null && worktree === null)
      throw new AppClientCliError('invalid-request', '--worktree-owner requires --worktree')
    if (owner !== null && !owner.trim())
      throw new AppClientCliError('invalid-request', '--worktree-owner cannot be empty')
    const removeWhenEnded = args.has('--worktree-remove-when-ended')
    if (removeWhenEnded && worktree === null)
      throw new AppClientCliError('invalid-request', '--worktree-remove-when-ended requires --worktree')
    const tag = args.option('--worktree-tag')
    if (tag !== null && worktree === null)
      throw new AppClientCliError('invalid-request', '--worktree-tag requires --worktree')
    const notifySession = args.option('--worktree-notify-session')
    const notifyText = args.option('--worktree-notify-text')
    if ((notifySession === null) !== (notifyText === null))
      throw new AppClientCliError('invalid-request', '--worktree-notify-session and --worktree-notify-text must be provided together')
    if (notifySession !== null && worktree === null)
      throw new AppClientCliError('invalid-request', '--worktree-notify-session requires --worktree')
    const sessionNotifyTarget = args.option('--notify-session')
    const sessionNotifyText = args.option('--notify-text')
    const sessionNotifyGroups = args.option('--notify-on-group')
    const sessionNotifyStates = args.option('--notify-on-state')
    if ((sessionNotifyTarget === null) !== (sessionNotifyText === null))
      throw new AppClientCliError('invalid-request', '--notify-session and --notify-text must be provided together')
    if (sessionNotifyGroups !== null && sessionNotifyTarget === null)
      throw new AppClientCliError('invalid-request', '--notify-on-group requires --notify-session and --notify-text')
    if (sessionNotifyStates !== null && sessionNotifyTarget === null)
      throw new AppClientCliError('invalid-request', '--notify-on-state requires --notify-session and --notify-text')
    const onStates = sessionNotifyStates === null ? null
      : sessionNotifyStates.split(',').map((state) => AppClientCli.automationStateNamed(state.trim(), '--notify-on-state'))
    const parentSession = args.option('--parent-session')
    const parentKind = args.option('--parent-kind')
    if ((parentSession === null) !== (parentKind === null))
      throw new AppClientCliError('invalid-request', '--parent-session and --parent-kind must be provided together')
    const title = args.option('--title')
    const number = AppClientCli.customNumberOf(args.option('--number'))
    const color = AppClientCli.colorOf(args.option('--color'))
    const automationState = args.option('--automation-state')
    const flowId = args.option('--flow-id')
    const acknowledgeSetup = args.option('--acknowledge-setup')
    return {
      kind: agentId === null ? 'shell' : 'agent',
      directory: directorySpec,
      ...(agentId === null ? {} : {
        agent: {
          agentId,
          mode: mode ?? 'new',
          ...(nativeSessionId === null ? {} : { nativeSessionId }),
          ...(forkParentId === null ? {} : { forkParentId }),
          ...(initialPrompt === null ? {} : { initialPrompt }),
          ...(model === null ? {} : { model }),
          ...(effort === null ? {} : { effort }),
        },
      }),
      ...(worktree === null ? {} : {
        worktree: {
          slug: worktree,
          ...(baseRef === null ? {} : { baseRef }),
          ...(owner === null ? {} : { owner: resolve(this.deps.cwd(), owner) }),
          ...(removeWhenEnded ? { removeWhenEnded: true as const } : {}),
          ...(tag === null ? {} : { tag }),
          ...(notifySession === null || notifyText === null ? {} : { notify: { sessionId: notifySession, text: notifyText } }),
        },
      }),
      ...(sessionNotifyTarget === null || sessionNotifyText === null ? {} : {
        notify: {
          sessionId: sessionNotifyTarget,
          text: sessionNotifyText,
          onGroups: sessionNotifyGroups === null ? [] : sessionNotifyGroups.split(',').map((id) => id.trim()),
          ...(onStates === null ? {} : { onStates: [...new Set(onStates)] }),
        },
      }),
      ...(parentSession === null || parentKind === null ? {} : {
        parent: { sessionId: parentSession, kind: AppClientCli.parentKindOf(parentKind) },
      }),
      ...(title === null ? {} : { title }),
      ...(number === null ? {} : { number }),
      ...(color === null ? {} : { color }),
      ...(automationState === null ? {} : { automationState: AppClientCli.automationStateNamed(automationState, '--automation-state') }),
      ...(flowId === null ? {} : { flowId }),
      ...(acknowledgeSetup === null ? {} : { acknowledgeSetup }),
    }
  }

  /**
   * Refused here as well as at the target, for the reason `--agent` and `--mode` are: the spec this
   * method returns is TYPED, so a name that reached it unproven would be a cast. The list is the
   * library's own, so the local refusal and the remote one can never name different colours.
   */
  private static colorOf(value: string | null): SessionColorName | null {
    return value === null ? null : AppClientCli.colorNamed(value)
  }

  /**
   * Checked against the catalog of the computer that will run the session (`agents.describe`),
   * never this CLI's own: a peer on another build offers other models. The target's configured
   * model counts as offered, because it already starts on it. An effort is checked against the
   * model the session starts on, or against every level the catalog names when that model is not
   * in it. The settings field stays free text; only this flag is held to the catalog.
   */
  private static agentChoiceProblem(
    described: unknown,
    agentId: SessionAgentId,
    model: string | undefined,
    effort: string | undefined,
  ): string | null {
    const agents = JsonShape.record(described)?.agents
    const entry = Array.isArray(agents)
      ? agents.map((agent: unknown) => JsonShape.record(agent)).find((agent) => agent?.agentId === agentId) ?? null
      : null
    if (entry === null) return `The target does not describe the ${agentId} agent, so --model and --effort cannot be checked`
    const models = (Array.isArray(entry.models) ? entry.models : [])
      .map((option: unknown) => JsonShape.record(option))
      .filter((option): option is Record<string, unknown> => typeof option?.id === 'string')
    const configured = typeof entry.configuredModel === 'string' ? entry.configuredModel : null
    const offered = models.map((option) => option.id as string)
    if (configured !== null && !offered.includes(configured)) offered.push(configured)
    if (model !== undefined && !offered.includes(model))
      return `--model ${model} is not offered for ${agentId} by the target; offered: ${offered.join(', ')}`
    if (effort === undefined) return null
    const startsOn = model ?? configured
    const levelsOf = (option: Record<string, unknown>): string[] =>
      Array.isArray(option.efforts) ? option.efforts.filter((level): level is string => typeof level === 'string') : []
    const option = models.find((candidate) => candidate.id === startsOn)
    const levels = option !== undefined ? levelsOf(option) : [...new Set(models.flatMap(levelsOf))]
    const subject = option !== undefined ? `${agentId} model ${startsOn}` : agentId
    if (levels.length === 0) return `--effort is not taken by ${subject}; omit it`
    if (!levels.includes(effort)) return `--effort ${effort} is not offered for ${subject}; offered: ${levels.join(', ')}`
    return null
  }

  /**
   * The number a create may BRING, which is not the number a selector says: `--number` picks a
   * session everywhere else and names one here, and the two grammars differ on purpose. Selecting
   * matches whatever is in the slot, including the `014` the answering computer handed out;
   * bringing one may only be the custom shape, because an allocated number is that computer's to
   * give. Refused here as well as at the target, for the reason `--color` is: the spec this
   * method feeds is TYPED, and a shape that reached it unproven would be a cast.
   */
  private static customNumberOf(value: string | null): string | null {
    if (value === null) return null
    if (!SessionTitle.isCustomNumber(value))
      throw new AppClientCliError(
        'invalid-request',
        '--number on a create must be a reference id of 1-3 letters + 1-6 digits (optionally with '
        + 'a hyphenated sub-unit of 1-2 digits and up to 2 letters), such as i34, U9, or F1-9, or a plan '
        + 'or task id such as 011e, 011e.H1 or 011e.U3. '
        + "In a catalog project it pairs with the project's session number as NNN-i34 or NNN-F1-9",
      )
    return value
  }

  /** The same list where the colour is the whole request rather than one field of a create. */
  private static colorNamed(value: string): SessionColorName {
    if (!SessionColors.isName(value))
      throw new AppClientCliError(
        'invalid-request',
        `--color must be one of ${SessionColors.namesConst.join(', ')}`,
      )
    return value
  }

  /** The library's own list, so the local refusal and the target's name the same four states. */
  private static automationStateNamed(value: string, option = '--state'): AutomationState {
    if (!AutomationStates.isState(value))
      throw new AppClientCliError('invalid-request', `${option} must be one of ${AutomationStates.allConst.join(', ')}`)
    return value
  }

  private static readonly planWatchPhasesConst = ['review', 'waiting', 'blocked'] as const

  private static planWatchPhaseNamed(value: string): (typeof AppClientCli.planWatchPhasesConst)[number] {
    const phase = AppClientCli.planWatchPhasesConst.find((known) => known === value)
    if (phase === undefined)
      throw new AppClientCliError('invalid-request', `--notify-on-phase must be one of ${AppClientCli.planWatchPhasesConst.join(', ')}`)
    return phase
  }

  private static readonly parentKindsConst: readonly SessionParentKind[] = ['worktree', 'ticket', 'worker', 'subsession']

  private static parentKindOf(value: string): SessionParentKind {
    const kind = AppClientCli.parentKindsConst.find((known) => known === value)
    if (kind === undefined)
      throw new AppClientCliError('invalid-request', `--parent-kind must be one of ${AppClientCli.parentKindsConst.join(', ')}`)
    return kind
  }

  /**
   * Only the SHAPE, unlike `colorOf` above, and the difference is the whole of what changed on
   * 2026-09-22. The palette is fixed, so this parser can name every colour it will take. The groups
   * are sections a person made on the computer that will answer, and that computer may not be this
   * one, so a parser listing groups here would be listing somebody else's. A well-formed id that the
   * target does not have comes back as `invalid-request` naming the groups it does have.
   */
  private static groupOf(value: string | null): SessionGroup | null {
    return value === null ? null : AppClientCli.groupNamed(value)
  }

  private static groupNamed(value: string): SessionGroup {
    if (!SessionGroups.isId(value))
      throw new AppClientCliError('invalid-request', `--group is invalid: ${SessionGroups.idRuleConst}`)
    return value
  }

  private selector(args: CliArguments): RemoteControlSessionSelector {
    const sessionId = args.option('--session-id')
    const number = args.option('--number')
    const workingDirectory = args.option('--working-directory')
    if ((sessionId === null) === (number === null))
      throw new AppClientCliError(
        'invalid-request',
        `Exactly one of --session-id or --number is required for ${args.command}`,
      )
    if (workingDirectory !== null && workingDirectory.trim().length === 0)
      throw new AppClientCliError('invalid-request', '--working-directory cannot be empty')
    if (sessionId !== null) {
      if (workingDirectory !== null)
        throw new AppClientCliError(
          'invalid-request',
          '--working-directory cannot be combined with --session-id',
        )
      return { kind: 'sessionId', sessionId }
    }
    if (number !== null && SessionTitle.isSelectorNumber(number)) return { kind: 'number', number }
    throw new AppClientCliError(
      'invalid-request',
      '--number must be a session number such as 014, a reference id such as i34, F1-9 or 011e.H1, or '
      + 'their hyphenated combination (e.g. 218-i34, 148-F1-9, 014-015)',
    )
  }

  /** `--self` is the session whose terminal runs this CLI, named by the variable Jamat gave it. */
  /** Each `todos` command is one `projectTodos.*` operation, sent through the same path as `call`. */
  private todosPlan(args: CliArguments): AppClientCliPlan {
    const call = (operation: string, body: Record<string, unknown>): AppClientCliPlan =>
      ({ kind: 'call', operation, body, requestId: this.deps.requestId(), operationId: args.option('--operation-id') })
    if (args.command === 'todos open')
      return call('projectTodos.open', { session: this.selfOrSelector(args), ...(args.has('--sidebar') ? { view: 'sidebar' } : {}) })
    const project = args.option('--project')
    if (project !== null && (args.has('--self') || args.option('--session-id') !== null || args.option('--number') !== null))
      throw new AppClientCliError('invalid-request', '--project cannot be combined with a session selector')
    const address = project === null ? { session: this.selfOrSelector(args) } : { project: resolve(this.deps.cwd(), project) }
    const texts = (...names: ('--title' | '--category' | '--comment' | '--color')[]): Record<string, string> =>
      Object.fromEntries(names.flatMap((name) => { const value = args.option(name); return value === null ? [] : [[name.slice(2), value]] }))
    if (args.command === 'todos restore') return call('projectTodos.restore', { ...address, id: args.required('--id') })
    if (args.command === 'todos list') {
      if (args.has('--open') && args.has('--done')) throw new AppClientCliError('invalid-request', '--open and --done cannot be used together')
      const filter = {
        ...(args.option('--query') === null ? {} : { text: args.option('--query') }),
        ...(args.option('--category') === null ? {} : { category: args.option('--category') }),
        ...(args.option('--color') === null ? {} : { color: args.option('--color') }),
        ...(args.option('--author') === null ? {} : { author: args.option('--author') }),
        ...(args.has('--open') ? { done: false } : args.has('--done') ? { done: true } : {}),
      }
      return call('projectTodos.list', { ...address, ...(Object.keys(filter).length === 0 ? {} : { filter }) })
    }
    let operation: Record<string, unknown>
    if (args.command === 'todos add')
      operation = { kind: 'add', title: args.required('--title'), ...texts('--category', '--comment', '--color') }
    else if (args.command === 'todos edit') {
      const fields = texts('--title', '--category', '--comment', '--color')
      if (Object.keys(fields).length === 0)
        throw new AppClientCliError('invalid-request', 'todos edit needs --title, --category, --comment or --color')
      operation = { kind: 'edit', id: args.required('--id'), ...fields }
    }
    else if (args.command === 'todos done' || args.command === 'todos reopen')
      operation = { kind: 'toggle', id: args.required('--id'), done: args.command === 'todos done' }
    else if (args.command === 'todos remove') operation = { kind: 'remove', id: args.required('--id') }
    else throw new Error(`Unknown todos command: ${JSON.stringify(args.command)}`)
    return call('projectTodos.apply', { ...address, operation })
  }

  /** Calling Jamat session from env when talking to the same controller; omitted outside a session or on another target. */
  private implicitParentSessionId(args: CliArguments): string | null {
    if (args.option('--config-dir') !== null || args.option('--config-identity') !== null) return null
    const self = SelfSession.of(this.deps.env)
    if (self === null) return null
    const channel = args.option('--channel')
    if (channel !== null && self.controller !== null && channel !== self.controller.channel) return null
    return self.sessionId
  }

  /** The session of an items command: `--self`, or `--session-id` for a person acting on a worker. */
  private itemsSession(args: CliArguments): string {
    const explicit = args.option('--session-id')
    if (args.has('--self') === (explicit !== null))
      throw new AppClientCliError('invalid-request', `${args.command} needs exactly one of --self and --session-id`)
    if (explicit !== null) return explicit
    const self = SelfSession.of(this.deps.env)
    if (self === null)
      throw new AppClientCliError('invalid-request', `--self needs JAMAT_V3_SESSION_ID, which only a Jamat session's terminal has; name the session for ${args.command}`)
    return self.sessionId
  }

  /** A comma list of item ids; an empty value is the empty list. Jamat checks each id. */
  private static itemIds(value: string): string[] {
    return value.split(',').map((id) => id.trim()).filter((id) => id !== '')
  }

  private selfOrSelector(args: CliArguments): RemoteControlSessionSelector {
    if (!args.has('--self')) return this.selector(args)
    const self = SelfSession.of(this.deps.env)
    if (self === null)
      throw new AppClientCliError('invalid-request', `--self needs JAMAT_V3_SESSION_ID, which only a Jamat session's terminal has; name the session for ${args.command}`)
    return { kind: 'sessionId', sessionId: self.sessionId }
  }

  private sessionWaitPlan(args: CliArguments, requestId: string): AppClientCliPlan {
    const selector = this.selfOrSelector(args)
    const onTicket = args.option('--on-ticket')
    const onSession = args.option('--on-session')
    const onEnd = args.has('--on-end')
    const onState = args.option('--on-state')
    const onSvnRev = args.option('--on-svn-rev')
    const after = args.option('--after')
    const onPlan = args.option('--on-plan')
    const items = args.option('--items')
    const at = args.option('--at')
    const every = args.option('--every')
    const maxAttemptsRaw = args.option('--max-attempts')
    const note = args.option('--note')

    if (note !== null && note.length > 400)
      throw new AppClientCliError('invalid-request', '--note must be at most 400 characters')

    const hasTimer = (onSvnRev === null && after !== null) || at !== null || every !== null
    const triggerCount = [onTicket !== null, onSession !== null, onSvnRev !== null, onPlan !== null, hasTimer]
      .filter(Boolean).length
    if (triggerCount === 0)
      throw new AppClientCliError('invalid-request', 'sessions wait needs one trigger: --on-ticket, --on-session, --on-svn-rev, --on-plan, or a timer (--after, --at, --every)')
    if (triggerCount > 1)
      throw new AppClientCliError('invalid-request', 'sessions wait accepts only one trigger per call')

    if ((onEnd || onState !== null) && onSession === null)
      throw new AppClientCliError('invalid-request', '--on-end and --on-state belong to --on-session')
    if (items !== null && onPlan === null)
      throw new AppClientCliError('invalid-request', '--items belongs to --on-plan')
    if (maxAttemptsRaw !== null && every === null)
      throw new AppClientCliError('invalid-request', '--max-attempts belongs to --every')

    let trigger: Record<string, unknown>
    if (onTicket !== null) {
      trigger = { kind: 'ticket', url: onTicket }
    } else if (onSession !== null) {
      const onStates = onState === null
        ? []
        : [...new Set(onState.split(',').map((entry) => AppClientCli.automationStateNamed(entry.trim())))]
      if (!onEnd && onStates.length === 0)
        throw new AppClientCliError('invalid-request', '--on-session needs --on-end and/or --on-state')
      trigger = { kind: 'session', watchedSessionId: onSession, onEnd, onStates }
    } else if (onSvnRev !== null) {
      const isRemote = /^(?:https?|svn|svn\+ssh|file):\/\//i.test(onSvnRev.trim())
      const target = isRemote ? onSvnRev.trim() : resolve(this.deps.cwd(), onSvnRev)
      let afterRevision: number | undefined
      if (after !== null) {
        if (!/^\d+$/.test(after.trim()))
          throw new AppClientCliError('invalid-request', '--after with --on-svn-rev must be a non-negative revision number')
        afterRevision = Number(after.trim())
      }
      trigger = { kind: 'svn-rev', target, ...(afterRevision === undefined ? {} : { afterRevision }) }
    } else if (onPlan !== null) {
      const path = resolve(this.deps.cwd(), onPlan)
      const parsedItems = items === null ? undefined : AppClientCli.itemIds(items)
      if (parsedItems !== undefined && parsedItems.length === 0)
        throw new AppClientCliError('invalid-request', '--items must name at least one item id')
      trigger = { kind: 'plan', path, ...(parsedItems === undefined ? {} : { items: parsedItems }) }
    } else {
      const timerModes = [after !== null, at !== null, every !== null].filter(Boolean).length
      if (timerModes !== 1)
        throw new AppClientCliError('invalid-request', '--after, --at and --every are mutually exclusive')
      if (after !== null) {
        const afterMs = AppClientCli.parseDurationMs(after, '--after')
        trigger = { kind: 'timer', mode: 'after', afterMs }
      } else if (at !== null) {
        const atMs = AppClientCli.parseIsoDateTime(at, this.deps.now())
        trigger = { kind: 'timer', mode: 'at', at: atMs }
      } else {
        const everyMs = AppClientCli.parseDurationMs(every!, '--every')
        if (everyMs < 5 * 60_000)
          throw new AppClientCliError('invalid-request', '--every must be at least 5m')
        let maxAttempts: number | undefined
        if (maxAttemptsRaw !== null) {
          if (!/^\d+$/.test(maxAttemptsRaw.trim()))
            throw new AppClientCliError('invalid-request', '--max-attempts must be a positive integer')
          const value = Number(maxAttemptsRaw.trim())
          if (value < 1 || value > 1_000)
            throw new AppClientCliError('invalid-request', '--max-attempts must be between 1 and 1000')
          maxAttempts = value
        }
        trigger = { kind: 'timer', mode: 'every', everyMs, ...(maxAttempts === undefined ? {} : { maxAttempts }) }
      }
    }

    return {
      kind: 'call',
      operation: 'sessions.wait',
      requestId,
      operationId: args.option('--operation-id'),
      body: {
        ...(selector.kind === 'sessionId' ? { sessionId: selector.sessionId } : {}),
        trigger,
        ...(note === null ? {} : { note }),
      },
      ...(selector.kind !== 'sessionId'
        ? { resolveSessionId: { selector, workingDirectory: args.option('--working-directory') } }
        : {}),
    }
  }

  /** Parses compact duration strings like `30s`, `15m`, `2h`, `1d`, or `1h30m` into milliseconds. */
  private static parseDurationMs(raw: string, flag: string): number {
    const trimmed = raw.trim()
    const pattern = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i
    const match = pattern.exec(trimmed)
    if (match === null || trimmed.length === 0)
      throw new AppClientCliError('invalid-request', `${flag} must be a duration such as 15m, 2h, 1d or 1h30m`)
    const days = match[1] === undefined ? 0 : Number(match[1])
    const hours = match[2] === undefined ? 0 : Number(match[2])
    const minutes = match[3] === undefined ? 0 : Number(match[3])
    const seconds = match[4] === undefined ? 0 : Number(match[4])
    const total = (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000
    if (!Number.isSafeInteger(total) || total <= 0)
      throw new AppClientCliError('invalid-request', `${flag} must be a positive duration`)
    return total
  }

  /** Parses an ISO 8601 date-time (`YYYY-MM-DDTHH:MM[:SS][Z|±HH:MM]`, local when offset omitted) and refuses past times. */
  private static parseIsoDateTime(raw: string, now: number): number {
    const trimmed = raw.trim()
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(trimmed))
      throw new AppClientCliError('invalid-request', '--at must be an ISO 8601 date-time (e.g. 2026-12-17T09:00 or 2026-12-17T09:00:00Z)')
    const ms = Date.parse(trimmed)
    if (!Number.isFinite(ms))
      throw new AppClientCliError('invalid-request', `--at is not a valid date-time: ${raw}`)
    if (ms <= now)
      throw new AppClientCliError('invalid-request', '--at must be in the future')
    return ms
  }

  private async pullFiles(
    client: AppClientCliClientPort,
    remoteEndpointId: string,
    listed: Extract<RemoteControlResponse, { ok: true }>,
    session: RemoteControlSessionSelector,
    pull: { to: string; overwrite: boolean },
  ): Promise<number> {
    const result = await new FilePull({
      read: (chunk) => client.executeRemote(remoteEndpointId, this.request('files.read', { session, ...chunk }, this.deps.requestId())),
    }).pull(listed.value, pull.to, pull.overwrite)
    const outcome = result.ok ? FilePull.outcomeOf(result.value) : result
    const ids = { protocol: listed.protocol, requestId: listed.requestId, operation: listed.operation, operationId: listed.operationId }
    this.write(outcome.ok ? { ...ids, ok: true, value: outcome.value } : { ...ids, ok: false, error: outcome.error })
    return AppClientCli.exitCode(outcome.ok ? null : outcome.error.code)
  }

  private async waitScriptRun(
    client: AppClientCliClientPort,
    started: Extract<RemoteControlResponse, { ok: true }>,
    timeoutMs: number,
  ): Promise<number> {
    const value = JsonShape.record(started.value)
    const sessionId = value?.sessionId
    const runId = value?.runId
    if (typeof sessionId !== 'string' || typeof runId !== 'string')
      throw new AppClientCliError('operation-failed', 'The run started without a run id; read sessions scripts for its outcome')
    const verdict = await new ScriptRunReader({
      read: () => client.execute(this.request('sessions.scripts', {
        session: { kind: 'sessionId', sessionId },
        runId,
      }, this.deps.requestId())),
      now: this.deps.now,
      pause: this.deps.pause,
    }).read(runId, timeoutMs, this.deps.signal)
    const ids = {
      protocol: started.protocol,
      requestId: started.requestId,
      operation: started.operation,
      operationId: started.operationId,
    }
    this.write(verdict.ok ? { ...ids, ok: true, value: verdict.value } : { ...ids, ok: false, error: verdict.error })
    return AppClientCli.exitCode(verdict.ok ? null : verdict.error.code)
  }

  private async settleServiceRun(
    client: AppClientCliClientPort,
    started: Extract<RemoteControlResponse, { ok: true }>,
  ): Promise<number> {
    const value = JsonShape.record(started.value)
    const sessionId = value?.sessionId
    const runId = value?.runId
    const reused = value?.reused === true
    if (typeof sessionId !== 'string' || typeof runId !== 'string')
      throw new AppClientCliError('operation-failed', 'The service started without a run id; read sessions scripts for its state')
    const verdict = await new ScriptRunReader({
      read: () => client.execute(this.request('sessions.scripts', {
        session: { kind: 'sessionId', sessionId },
        runId,
      }, this.deps.requestId())),
      now: this.deps.now,
      pause: this.deps.pause,
    }).settleService({ sessionId, runId, reused }, this.deps.signal)
    const ids = {
      protocol: started.protocol,
      requestId: started.requestId,
      operation: started.operation,
      operationId: started.operationId,
    }
    this.write(verdict.ok ? { ...ids, ok: true, value: verdict.value } : { ...ids, ok: false, error: verdict.error })
    return AppClientCli.exitCode(verdict.ok ? null : verdict.error.code)
  }

  private async canonicalRequest(
    client: AppClientCliClientPort,
    remoteEndpointId: string | null,
    request: RemoteControlRequestUnion,
    workingDirectory: string | null,
  ): Promise<RemoteControlStepResult<RemoteControlRequestUnion>> {
    if (request.operation === 'sessions.reopen'
      || request.operation === 'sessions.finalize'
      || request.operation === 'sessions.worktree'
      || request.operation === 'sessions.sync'
      || request.operation === 'sessions.conflicts'
      || request.operation === 'sessions.resolveConflict'
      || request.operation === 'sessions.resolveConflicts'
      || request.operation === 'sessions.solveWithAgent'
      || request.operation === 'sessions.reportWaitHelper'
      || request.operation === 'sessions.backToWork'
      || request.operation === 'sessions.remove'
      || request.operation === 'sessions.discardWorktree'
      || request.operation === 'sessions.retrySetup'
      || request.operation === 'sessions.cleanupWorktree'
      || request.operation === 'sessions.finishWorktree'
      || request.operation === 'sessions.updateMain'
      || request.operation === 'sessions.worktreeReview'
      || request.operation === 'sessions.proposeCommit'
      || request.operation === 'sessions.color'
      || request.operation === 'sessions.automation'
      || request.operation === 'sessions.parent'
      || request.operation === 'sessions.group'
      || request.operation === 'sessions.note'
      || request.operation === 'sessions.setNote'
      || request.operation === 'sessions.transcript'
      || request.operation === 'sessions.scripts'
      || request.operation === 'sessions.runScript'
      || request.operation === 'sessions.stopScript'
      || request.operation === 'tabs.open'
      || request.operation === 'tabs.openFile'
      || request.operation === 'files.list'
      || request.operation === 'tabs.openCommit'
      || request.operation === 'terminal.peek'
      || request.operation === 'terminal.send'
      || request.operation === 'terminal.deliver') {
      const resolver = new SessionSelectorResolver({
        list: async () => {
          const listRequest = this.request('sessions.list', {}, this.deps.requestId())
          const response = remoteEndpointId === null
            ? await client.execute(listRequest)
            : await client.executeRemote(remoteEndpointId, listRequest)
          return response.ok
            ? { ok: true, value: response.value }
            : { ok: false, error: response.error }
        },
      })
      const canonical = await resolver.canonical(
        request.body.session,
        workingDirectory ?? undefined,
      )
      if (!canonical.ok) return canonical
      return {
        ok: true,
        value: {
          ...request,
          body: { ...request.body, session: canonical.value },
        } as RemoteControlRequestUnion,
      }
    } else if (request.operation === 'system.hello'
      || request.operation === 'accounts.list'
      || request.operation === 'system.status'
      || request.operation === 'system.operations'
      || request.operation === 'system.calls'
      || request.operation === 'system.events'
      || request.operation === 'projects.list'
      || request.operation === 'sessions.list'
      || request.operation === 'sessions.create'
      || request.operation === 'sessions.worktreeResults'
      || request.operation === 'sessions.notifies'
      || request.operation === 'sessions.children'
      || request.operation === 'sessions.acknowledgeWorktreeResult'
      || request.operation === 'tabs.list'
      || request.operation === 'tabs.cancelCommit'
      || request.operation === 'tabs.focus'
      || request.operation === 'tabs.close')
      return { ok: true, value: request }
    else
      throw new Error(`Unknown control request: ${JSON.stringify(request)}`)
  }

  /**
   * Every option an older AppClientUI would refuse, each with the operation whose capability marks a
   * build that takes it. Such a build validates the body with exact keys and refuses the whole request
   * over one it does not know, so each option is checked here by name and nothing is sent. All pairs,
   * not the first: a `--parent-session` the target takes must not hide an `--automation-state` it lacks.
   */
  private static featuresOf(
    request: RemoteControlRequestUnion,
  ): { option: string; operation: RemoteControlOperation }[] {
    const features: { option: string; operation: RemoteControlOperation }[] = []
    if (request.operation === 'files.list') features.push({ option: 'files pull', operation: 'files.read' })
    if (request.operation === 'sessions.create') {
      const spec = request.body.spec
      if (spec.parent !== undefined) {
        features.push({ option: '--parent-session', operation: 'sessions.children' })
        if (spec.parent.kind === 'subsession')
          features.push({ option: '--parent-kind subsession', operation: 'sessions.parent' })
      }
      if (spec.notify !== undefined) features.push({ option: '--notify-*', operation: 'sessions.notifies' })
      if (spec.automationState !== undefined) features.push({ option: '--automation-state', operation: 'sessions.automation' })
      // A 3.23 controller offers sessions.notifies but its strict notify schema refuses onStates.
      if (spec.notify?.onStates !== undefined) features.push({ option: '--notify-on-state', operation: 'sessions.automation' })
      if (spec.worktree?.owner !== undefined) features.push({ option: '--worktree-owner', operation: 'sessions.worktree' })
      if (spec.worktree?.removeWhenEnded !== undefined)
        features.push({ option: '--worktree-remove-when-ended', operation: 'sessions.worktree' })
      if (spec.worktree?.tag !== undefined) features.push({ option: '--worktree-tag', operation: 'sessions.worktreeResults' })
      if (spec.worktree?.notify !== undefined)
        features.push({ option: '--worktree-notify-session', operation: 'sessions.worktreeResults' })
    }
    if (request.operation === 'sessions.scripts') features.push({ option: 'sessions scripts', operation: 'sessions.scripts' })
    if (request.operation === 'sessions.runScript') {
      features.push({ option: 'sessions scripts run', operation: 'sessions.scripts' })
      if (request.body.kind !== undefined) features.push({ option: '--kind', operation: 'sessions.stopScript' })
    }
    if (request.operation === 'sessions.stopScript') features.push({ option: 'sessions scripts stop', operation: 'sessions.stopScript' })
    // Before `--expect`: a build that offers sessions.scripts also offers sessions.worktree.
    if (request.operation === 'sessions.finalize' && request.body.acknowledgeSetup !== undefined)
      features.push({ option: '--acknowledge-setup', operation: 'sessions.scripts' })
    if (request.operation === 'sessions.finalize' && request.body.expect !== undefined)
      features.push({ option: '--expect', operation: 'sessions.worktree' })
    // The merger came with the conflict list: a build without `sessions.conflicts` refuses the key.
    if (request.operation === 'sessions.finishWorktree' && request.body.agent !== undefined)
      features.push({ option: '--agent', operation: 'sessions.conflicts' })
    return features
  }

  private operationId(args: CliArguments): string {
    return args.option('--operation-id') ?? this.deps.operationId()
  }

  private async remoteEndpoint(
    client: AppClientCliClientPort,
    selector: string,
  ): Promise<RemoteControlStepResult<RemoteControlComputerDto>> {
    const listed = await client.executeLocal(this.localRequest(
      'remote.computers.list',
      {},
      this.deps.requestId(),
    ))
    if (!listed.ok) return { ok: false, error: listed.error }
    const computers = listed.value as RemoteControlComputersDto
    const matches = computers.computers.filter((computer) =>
      computer.profileId === selector
      || computer.remoteComputerId === selector
      || computer.remoteEndpointId === selector
      || computer.displayName === selector)
    if (matches.length === 1) return { ok: true, value: matches[0] }
    if (matches.length === 0)
      return {
        ok: false,
        error: {
          code: 'not-found',
          detail: `No remote computer matches ${JSON.stringify(selector)}`,
        },
      }
    return {
      ok: false,
      error: {
        code: 'conflict',
        detail: `Remote computer ${JSON.stringify(selector)} is ambiguous`,
        data: {
          candidates: matches.map((computer) => ({
            profileId: computer.profileId,
            remoteComputerId: computer.remoteComputerId,
            remoteEndpointId: computer.remoteEndpointId,
            configIdentity: computer.configIdentity,
            runtimeChannel: computer.runtimeChannel,
            displayName: computer.displayName,
            status: computer.status,
          })),
        },
      },
    }
  }

  private pairingBundle(input: unknown): RemoteControlPeerPairingBundle {
    const value = JsonShape.record(input)
    const candidate = value?.protocol === RemoteControlConst.protocol
      && value.operation === 'remote.pairing.export'
      && value.ok === true
      ? value.value
      : input
    try { return RemoteControlPairing.parse(candidate) }
    catch (error) {
      throw new AppClientCliError(
        'invalid-request',
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  private request<K extends RemoteControlOperation>(
    operation: K,
    body: RemoteControlRequest<K>['body'],
    requestId: string,
    operationId?: string,
  ): RemoteControlRequest<K> {
    return {
      protocol: RemoteControlConst.protocol,
      requestId,
      operation,
      ...(operationId === undefined ? {} : { operationId }),
      body,
    } as RemoteControlRequest<K>
  }

  private localRequest<K extends RemoteControlLocalOperation>(
    operation: K,
    body: RemoteControlLocalRequest<K>['body'],
    requestId: string,
    operationId?: string,
  ): RemoteControlLocalRequest<K> {
    return {
      protocol: RemoteControlConst.protocol,
      requestId,
      operation,
      ...(operationId === undefined ? {} : { operationId }),
      body,
    } as RemoteControlLocalRequest<K>
  }

  /** The catalog the call is checked against, from a target that offers it. */
  private async catalog(
    client: AppClientCliClientPort,
    descriptor: RemoteControlDescriptor,
    request: RemoteControlRequest<'system.operations'>,
  ): Promise<RemoteControlStepResult<readonly RemoteControlCatalogEntryDto[]>> {
    if (!RemoteControlCapabilities.of(descriptor).includes('system.operations'))
      return { ok: false, error: { code: 'unavailable', detail: 'system.operations is not exposed by this AppClientUI; update AppJamatV3' } }
    const response = await client.execute(request)
    if (!response.ok) return { ok: false, error: response.error }
    return { ok: true, value: (response.value as { operations: readonly RemoteControlCatalogEntryDto[] }).operations }
  }

  private static answerIds(request: { requestId: string; operation: string; operationId?: string }): {
    protocol: typeof RemoteControlConst.protocol
    requestId: string
    operation: string
    operationId: string | null
  } {
    return {
      protocol: RemoteControlConst.protocol,
      requestId: request.requestId,
      operation: request.operation,
      operationId: request.operationId ?? null,
    }
  }

  private finishFailure(
    plan: AppClientCliPlan | null,
    error: RemoteControlError,
  ): number {
    if (plan?.kind === 'call' || plan?.kind === 'operation') {
      const ids = plan.kind === 'call'
        ? { requestId: plan.requestId, operation: plan.operation, operationId: plan.operationId }
        : AppClientCli.answerIds(plan.request)
      this.write({ protocol: RemoteControlConst.protocol, ...ids, ok: false, error })
      return AppClientCli.exitCode(error.code)
    }
    const request = plan?.kind === 'request' || plan?.kind === 'local' ? plan.request : null
    this.write({
      protocol: RemoteControlConst.protocol,
      requestId: plan?.kind === 'commit' ? plan.requestId : request?.requestId ?? null,
      operation: plan?.kind === 'commit' ? 'tabs.openCommit' : request?.operation ?? null,
      operationId: plan?.kind === 'commit' ? plan.operationId : request?.operationId ?? null,
      ok: false,
      error,
    })
    return AppClientCli.exitCode(error.code)
  }

  private write(value: unknown): void {
    this.deps.write(JSON.stringify(value))
  }

  /**
   * The stable exit codes the reference promises. A `Record` keyed by the error type, so a code
   * added to the protocol stops this file from compiling until somebody decides what it exits with.
   */
  /**
   * The optional operations this CLI refuses BEFORE the round trip, so a Jamat that predates one
   * answers with a sentence naming it rather than a 404 the caller has to interpret. The wrapper is
   * a junction into the repository while the Jamat it talks to may be an installed older build, so
   * the two disagreeing is the ordinary case rather than the strange one.
   */
  private static readonly capabilityGatedConst: readonly RemoteControlOperation[] = [
    'system.operations',
    'system.calls',
    'system.events',
    'sessions.transcript',
    'tabs.cancelCommit',
    'sessions.color',
    'sessions.automation',
    'sessions.group',
    'sessions.note',
    'sessions.setNote',
    'terminal.deliver',
    'sessions.remove',
    'sessions.worktree',
    'sessions.discardWorktree',
    'sessions.retrySetup',
    'sessions.cleanupWorktree',
    'sessions.finishWorktree',
    'sessions.updateMain',
    'sessions.worktreeResults',
    'sessions.notifies',
    'sessions.children',
    'sessions.parent',
    'sessions.acknowledgeWorktreeResult',
    'sessions.proposeCommit',
    'sessions.sync',
    'sessions.conflicts',
    'sessions.resolveConflict',
    'sessions.resolveConflicts',
    'sessions.solveWithAgent',
    'sessions.reportWaitHelper',
    'sessions.backToWork',
    'files.list',
  ]

  private static readonly deliverMarginMillisecondsConst = 5_000

  /** Discovery plus the request of `accounts pick`; a normal call takes about 1.1 s. */
  private static readonly pickDeadlineMsConst = 6_000

  /** The broker reason of a discovery failure; a `Record`, so a new error code must be given one. */
  private static readonly pickReasonsConst: Record<RemoteControlErrorCode, AccountBrokerCliReason> = {
    'invalid-request': 'error',
    'not-found': 'error',
    conflict: 'instance-conflict',
    timeout: 'timeout',
    unavailable: 'jamat-unavailable',
    'protocol-mismatch': 'error',
    forbidden: 'error',
    'operation-failed': 'error',
  }

  /** How long `commit cancel` reads a review it cancelled before it reports that the window did not close. */
  private static readonly cancelCloseWaitMsConst = 10_000

  private static readonly exitCodesConst: Record<RemoteControlErrorCode, number> = {
    'invalid-request': 2,
    'not-found': 3,
    conflict: 4,
    timeout: 5,
    unavailable: 6,
    'protocol-mismatch': 7,
    forbidden: 7,
    'operation-failed': 7,
  }

  private static exitCode(code: RemoteControlErrorCode | null): number {
    return code === null ? 0 : AppClientCli.exitCodesConst[code]
  }
}
