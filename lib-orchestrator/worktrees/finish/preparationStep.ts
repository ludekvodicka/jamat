import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { AtomicJsonFile } from '../../shared/atomicJsonFile'
import { PathCompare } from '../../shared/pathCompare'
import { ProductGroup } from '../../shared/productGroup'
import { SetupInputs } from '../../projectSetup/setupInputs'
import { WorktreeConfig } from '../../projectSetup/worktreeConfig'
import { SvnAssemblyReader, type SvnAssembly } from '../../svn/svnAssembly'
import { SvnCommitGate } from '../../svn/svnCommitGate'
import type { SvnGroupMembers } from '../../svn/svn.types'
import type { FinishDriverDeps } from './finishDriver.types'
import type { FinishState } from './finishState'
import { WorktreeWords } from '../view/worktreeWords'
import { WorktreePublication } from '../worktreePublication'
import { WorktreeUpdate } from '../worktreeUpdate'
import { ReviewCandidates } from './reviewCandidates'
import { SetupOutputs } from './setupOutputs'
import { SvnRevisionLabels } from './svnRevisionLabels'

const manifestSchema = z.object({ format: z.literal(1), content: z.string(), metadata: z.string(), incoming: z.array(z.string()),
  nodes: z.array(z.object({ path: z.string(), content: z.string(), metadata: z.string(), copied: z.literal(true).optional() })) })

/**
 * What a staleness check reads (D1): `assembly` the whole tree, with repository freshness when asked;
 * `declarations` only the known incoming paths, the manifest and the declared checks, which the
 * commit's own assembly read does not prove.
 */
export type StaleScope = 'assembly' | 'declarations'

export class PreparationStep {
  /** The line an environment wait names when the worktree's checks differ from the main copy's. */
  static readonly checksChangedConst = '.worktree.json (checks changed)'

  private readonly deps: Pick<FinishDriverDeps, 'svn' | 'records' | 'results' | 'now' | 'commands' | 'checks' | 'steps' | 'resolutions'>
  private readonly state: Pick<FinishState, 'write' | 'wait'>

  constructor(deps: PreparationStep['deps'], state: PreparationStep['state']) { this.deps = deps; this.state = state }

  private static readonly holdPollMsConst = 50
  private static readonly holdLimitMsConst = 120_000

  private static async waitHoldFile(): Promise<void> {
    const holdPath = process.env.JAMAT_V3_HOLD_PREPARATION_FILE
    if (holdPath === undefined || holdPath.length === 0) return
    const deadline = Date.now() + PreparationStep.holdLimitMsConst
    while (existsSync(holdPath) && Date.now() < deadline)
      await new Promise((resolvePromise) => setTimeout(resolvePromise, PreparationStep.holdPollMsConst))
  }

  async begin(sessionId: string): Promise<boolean> {
    const record = this.deps.records.get(sessionId)!, state = record.worktreeLifecycle!
    const root = state.execution!.root
    const recovered = await this.deps.resolutions.recoverLocked(root, this.deps.results.savedDirectoryOf(state.actionId!), state.actionId!,
      state.syncConflictSet?.entries.flatMap((entry) => entry.state === 'settled' || entry.occurrenceId === undefined ? [] : [entry.occurrenceId]))
    if (!recovered.ok) { await this.state.wait(sessionId, 'locked', recovered.detail); return false }
    const declared = await this.deps.checks.declaredAfter(record, undefined)
    if (!declared.ok) {
      if (!declared.result.ok && declared.result.code === 'setup-not-acknowledged' && declared.result.setup !== undefined) {
        const setup = declared.result.setup
        const reason = `The project's Finish checks changed: ${setup.commands.join('; ')}`
        await this.state.write(sessionId, (current) => ({
          ...current,
          phase: 'waiting',
          step: 'checking',
          pendingSetupAgreement: setup,
          wait: { kind: 'review', reason, at: this.deps.now() },
        }))
        return false
      }
      throw new Error(declared.result.ok ? 'Checks unavailable' : declared.result.detail)
    }
    await this.state.write(sessionId, (current) => ({
      ...current,
      pendingSetupAgreement: undefined,
      ...current.rebase === undefined ? { approvedAt: undefined, review: undefined } : {},
      checks: undefined,
      execution: { ...current.execution!, pinnedExternal: undefined, checks: declared.steps.map((step) => ({ ...step, scriptId: 'checks' as const })), checkCursor: 0 },
    }))
    // Depth-empty adds let SVN enumerate each next level using its own ignore and autoprop rules.
    let candidates = 0
    for (let depth = 0; ; depth++) {
      if (depth >= 256) {
        await this.invalidate(sessionId, 'Refused: directory tree exceeds 256 directory levels')
        return false
      }
      const roots = await this.deps.svn.reviewRoots(root)
      if (!roots.ok) throw new Error(roots.detail)
      let added = 0
      candidates = 0
      const setupOutputs = await SetupOutputs.of(this.deps.svn, root, record, roots.value.flatMap((mount) => mount.changed))
      for (const mount of roots.value) {
        const changed = mount.changed.filter((row) => !setupOutputs.has(row.path))
        candidates += changed.length
        if (changed.length === 0) continue
        if (mount.pinned) {
          const mountName = mount.own || mount.path
          await this.state.write(sessionId, (current) => ({
            ...current,
            execution: current.execution === undefined ? undefined : {
              ...current.execution,
              pinnedExternal: {
                mount: mountName,
                ...mount.pinRevision === undefined ? {} : { pinRevision: mount.pinRevision },
                paths: changed.map((row) => row.path),
              },
            },
          }), false)
          await this.state.wait(sessionId, 'pinned-external', WorktreeWords.pinnedExternalReason(mountName, mount.pinRevision))
          return false
        }
        const prepared = await this.deps.svn.prepareCommit(mount.path, changed.map((row) => resolve(root, row.path)), async (paths) => {
          await this.state.write(sessionId, (current) => ({ ...current, preparationIntent: { root: mount.path, paths, at: this.deps.now() },
            preparationAdds: [...current.preparationAdds?.filter((row) => row.root !== mount.path) ?? [],
              { root: mount.path, paths: [...new Set([...current.preparationAdds?.find((row) => row.root === mount.path)?.paths ?? [], ...paths])] }] }))
        }, true)
        if (!prepared.ok && prepared.code === 'refused' && SvnCommitGate.isGateRefusal(prepared.detail)) { await this.invalidate(sessionId, WorktreeWords.refusedOf(prepared.detail)); return false }
        if (!prepared.ok) throw new Error(prepared.detail)
        added += prepared.value.added.length
        await this.state.write(sessionId, (current) => ({ ...current, preparationIntent: undefined }))
      }
      if (added === 0) break
    }
    await this.deps.commands.accept(root)
    await this.recordOutsideFinish(sessionId)
    // The assembly, the environment and the checks prove only what a Finish publishes. With nothing to
    // publish the review approves its empty selection, and the disposition proves the worktree clean;
    // a change that appears before the review brings the Finish back here (Mirabia: 76 s, 2026-10-30).
    if (candidates === 0) {
      const dropped = ReviewCandidates.droppedDecisionsOf(state.syncConflictSet, [])
      if (dropped.length > 0 || state.corrective === true) {
        const current = this.deps.records.get(sessionId)!.worktreeLifecycle!
        const assembly = await this.read(sessionId)
        const manifest = await this.save(sessionId, assembly)
        await this.state.write(sessionId, (latest) => ({
          ...latest,
          phase: 'finishing',
          step: 'reviewing',
          wait: undefined,
          checks: undefined,
          preparation: {
            format: 1,
            manifest,
            content: assembly.content,
            metadata: assembly.metadata,
            commands: SvnAssemblyReader.hash(current.execution!.checks),
            environment: declared.environment,
            checks: 'none',
            checkedAt: this.deps.now(),
            attempt: state.execution?.preparationRound ?? 0,
          },
          facts: { ...latest.facts, worker: { ...latest.facts.worker, ready: undefined } },
        }))
        return true
      }
      await this.state.write(sessionId, (latest) => ({ ...latest, phase: 'finishing', step: 'reviewing', wait: undefined, preparation: undefined,
        checks: undefined, rebase: undefined, approvedAt: undefined, facts: { ...latest.facts, worker: { ...latest.facts.worker, ready: undefined } } }))
      return true
    }
    await this.state.write(sessionId, (latest) => ({ ...latest, execution: { ...latest.execution!, preparingFiles: candidates } }))
    await PreparationStep.waitHoldFile()
    const assembly = await this.read(sessionId)
    // Checks run on the bytes this read proves, so it must hold still. Without checks the approval
    // reads the assembly again before publication, which is the only proof it needs (D15).
    if (declared.steps.length > 0) {
      const second = await this.read(sessionId)
      if (assembly.content !== second.content || assembly.metadata !== second.metadata) {
        const before = new Map(assembly.nodes.map((node) => [node.path, node]))
        const after = new Map(second.nodes.map((node) => [node.path, node]))
        const changedPaths = [...new Set([...before.keys(), ...after.keys()])]
          .filter((path) => before.get(path)?.content !== after.get(path)?.content || before.get(path)?.metadata !== after.get(path)?.metadata)
        const named = changedPaths.length > 0
          ? `${changedPaths.slice(0, 10).join(', ')}${changedPaths.length > 10 ? ', …' : ''}`
          : 'the worktree'
        await this.invalidate(sessionId, `Refused: ${named} changed during the read; pause edits and prepare again`)
        return false
      }
    }
    const current = this.deps.records.get(sessionId)!.worktreeLifecycle!
    const inputs = SetupInputs.of(assembly.nodes)
    const checksPolicy = await this.checksPolicy(sessionId)
    const environment = current.environment
    const previous = environment ?? record.worktree?.setupBaseline
    // A pending environment holds the inputs as this wait read them, so against it nothing differs: a second
    // preparation of the same wait keeps the inputs it named and adds what changed since (AiAssistant #11, 2026-12-14).
    const named = environment?.pending ? environment.paths.filter((path) => path !== PreparationStep.checksChangedConst) : []
    const changed = [...new Set([...named, ...SetupInputs.changed(inputs, previous?.inputHashes)])].sort((a, b) => a.localeCompare(b))
    const checksPolicyChanged = checksPolicy !== undefined && (environment?.pending === true || environment?.checksPolicy !== checksPolicy)
    const commandsChanged = declared.environment !== previous?.commands
    const inputsChanged = (inputs.paths.length > 0 || previous?.inputs !== undefined) && previous?.inputs !== inputs.digest
    const install = declared.install
    if (checksPolicyChanged || commandsChanged || (install !== undefined && (environment?.pending === true || inputsChanged))) {
      // The agreed install answers changed dependency inputs by itself, once per sync; changed checks stay the person's.
      if (!checksPolicyChanged && install !== undefined && current.execution!.refresh === undefined) {
        await this.state.write(sessionId, (latest) => ({ ...latest, preparation: undefined, wait: undefined,
          environment: latest.environment?.pending ? undefined : latest.environment,
          execution: { ...latest.execution!, refresh: { steps: [install], cursor: 0, paths: changed } } }))
        return true
      }
      await this.state.write(sessionId, (latest) => ({ ...latest, preparation: undefined, rebase: undefined, approvedAt: undefined,
        environment: { inputs: inputs.digest, commands: declared.environment, checksPolicy, inputHashes: inputs.hashes, at: this.deps.now(), source: 'person', pending: true,
          paths: [...changed, ...checksPolicy === undefined ? [] : [PreparationStep.checksChangedConst]] } }))
      await this.state.wait(sessionId, 'review', checksPolicyChanged
        ? 'Checks changed in the worktree. New checks were not executed: Finish uses the main working copy configuration. Inspect the changes and explicitly confirm this validation policy before continuing.'
        : install === undefined ? 'Setup commands changed and this project has no install Jamat can run automatically. Bring the worktree environment up to date, then confirm it before checks.'
        : 'Dependency inputs changed again after the install ran in this sync. Bring the worktree environment up to date, then confirm it before checks, or press Read inputs again to run the install once more.')
      return false
    }
    const unverifiedInputs = install === undefined && declared.steps.length === 0 && inputsChanged && changed.length > 0 ? changed : undefined
    const path = await this.save(sessionId, assembly)
    await this.state.write(sessionId, (latest) => ({
      ...latest,
      ...latest.environment?.pending ? { environment: undefined } : {},
      preparation: { format: 1, manifest: path,
        content: assembly.content, metadata: assembly.metadata, commands: SvnAssemblyReader.hash(current.execution!.checks), environment: declared.environment,
        checks: 'pending', attempt: state.execution?.preparationRound ?? 0,
        ...unverifiedInputs === undefined ? {} : { unverifiedInputs } },
    }))
    return true
  }

  async confirmEnvironment(sessionId: string): Promise<boolean> {
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
    if (state.environment?.pending !== true) return false
    const inputs = SetupInputs.of((await this.read(sessionId)).nodes)
    const checksPolicy = await this.checksPolicy(sessionId)
    const declared = await this.deps.checks.declaredAfter(this.deps.records.get(sessionId)!, undefined)
    if (!declared.ok || inputs.digest !== state.environment.inputs || declared.environment !== state.environment.commands || checksPolicy !== state.environment.checksPolicy) return false
    await this.state.write(sessionId, (latest) => ({ ...latest, phase: 'finishing', step: 'checking', wait: undefined, preparation: undefined,
      environment: { inputs: inputs.digest, commands: declared.environment, checksPolicy, paths: inputs.paths, inputHashes: inputs.hashes, at: this.deps.now(), source: 'person' } }))
    return true
  }

  /** The install ran again: the inputs as it left them are the environment the checks run in. */
  async refreshed(sessionId: string): Promise<void> {
    const inputs = SetupInputs.of((await this.read(sessionId)).nodes)
    const declared = await this.deps.checks.declaredAfter(this.deps.records.get(sessionId)!, undefined)
    if (!declared.ok) throw new Error(declared.result.ok ? 'Checks unavailable' : declared.result.detail)
    await this.state.write(sessionId, (latest) => ({ ...latest, preparation: undefined,
      environment: { inputs: inputs.digest, commands: declared.environment, paths: inputs.paths, inputHashes: inputs.hashes, at: this.deps.now(), source: 'setup' },
      execution: { ...latest.execution!, refresh: { ...latest.execution!.refresh!, endedAt: this.deps.now() } } }))
  }

  /** The install failed: write the `install-failed` wait with install name and first error line; `Retry` reruns only the install (D28). */
  async refreshFailed(sessionId: string, stepName: string, reason: string, logPath: string | null, firstLine?: string | null): Promise<void> {
    const line = firstLine?.trim() || reason.trim()
    const message = `Install ${stepName} failed: ${line}${logPath === null ? '' : `. Log: ${logPath}`}`
    await this.state.write(sessionId, (latest) => ({
      ...latest,
      preparation: undefined,
      execution: {
        ...latest.execution!,
        runId: undefined,
        verdict: undefined,
        limit: undefined,
        ...logPath === null ? {} : { checkLogPath: logPath },
      },
    }))
    await this.state.wait(sessionId, 'install-failed', message)
  }

  /**
   * Revokes approval when the prepared assembly is no longer current, reading repository freshness when `scope` is `'assembly'`.
   * A refused incoming change stays known until an update takes it: Recheck reads no freshness.
   */
  async refuseStale(sessionId: string, scope: StaleScope): Promise<string | null> {
    const known = this.deps.records.get(sessionId)!.worktreeLifecycle!.knownIncoming
    const problem = known === undefined ? await this.inspect(sessionId, true, scope) : { kind: 'incoming' as const, reason: PreparationStep.incomingReason(known.paths), paths: known.paths }
    if (problem === null) return null
    await this.invalidate(sessionId, problem.reason, problem.kind === 'incoming' ? problem.paths : [])
    return problem.reason
  }

  private static incomingReason(paths: readonly string[]): string {
    return `Repository changes require a new preparation and confirmation: ${paths.join(', ')}`
  }

  private async checksPolicy(sessionId: string): Promise<string | undefined> {
    const record = this.deps.records.get(sessionId)!
    if (record.worktree === undefined) return undefined
    const read = async (root: string) => {
      const loaded = await WorktreeConfig.load(root)
      const section = WorktreeConfig.sectionOf(loaded, 'scripts', (value) => ({ ok: true, value }))
      if (!section.ok) throw new Error(section.problem)
      return section.value
    }
    const main = await read(record.worktree.repositoryRoot), tree = await read(record.worktree.worktreePath)
    return SvnAssemblyReader.hash(main) === SvnAssemblyReader.hash(tree) ? undefined : SvnAssemblyReader.hash([main, tree])
  }

  private async inspect(sessionId: string, freshness: boolean, scope: StaleScope): Promise<{ kind: 'manifest' | 'declarations' | 'changed'; reason: string }
    | { kind: 'incoming'; reason: string; paths: string[] } | null> {
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
    // A refused or interrupted preparation waits in review with its own reason; repeating it names what to fix.
    if (state.preparation === undefined) return { kind: 'manifest', reason: state.wait?.kind === 'review' ? state.wait.reason
      : 'This Finish has no verified assembly; prepare and test it before approving publication' }
    const previous = await this.saved(sessionId)
    if (previous === null) return { kind: 'manifest', reason: 'The preparation manifest is missing or invalid; prepare and test the worktree again' }
    const declared = await this.deps.checks.declaredAfter(this.deps.records.get(sessionId)!, undefined)
    if (!declared.ok) return { kind: 'declarations', reason: declared.result.ok ? 'Checks are unavailable' : declared.result.detail }
    const commands = declared.steps.map((step) => ({ ...step, scriptId: 'checks' as const }))
    if (SvnAssemblyReader.hash(commands) !== state.preparation.commands || declared.environment !== state.preparation.environment)
      return { kind: 'declarations', reason: 'Declared checks or setup commands changed; prepare and test the worktree again' }
    switch (scope) {
      case 'declarations': return null
      case 'assembly': break
      default: throw new Error(`Unknown stale scope: ${JSON.stringify(scope satisfies never)}`)
    }
    const assembly = await this.read(sessionId, freshness)
    if (assembly.content !== previous.content || assembly.metadata !== previous.metadata) {
      const before = new Map(previous.nodes.map((node) => [node.path, node]))
      const after = new Map(assembly.nodes.map((node) => [node.path, node]))
      const paths = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path)?.content !== after.get(path)?.content
        || before.get(path)?.metadata !== after.get(path)?.metadata)
      return { kind: 'changed', reason: `The application or an external changed after preparation; run preparation and checks again. Changed (${paths.length}): ${paths.slice(0, 20).join(', ')}${paths.length > 20 ? ', …' : ''}` }
    }
    const published = state.review === undefined ? null : Object.keys(state.review.hashes)
    if (assembly.incoming.length > 0 && PreparationStep.incomingMatters(assembly.incoming, published, declared.steps.length > 0, PreparationStep.membersOf(state.execution!.root)))
      return { kind: 'incoming', reason: PreparationStep.incomingReason(assembly.incoming), paths: assembly.incoming }
    return null
  }

  /**
   * D6: whether incoming paths make the prepared assembly stale. One that equals, holds or lies
   * below a publication candidate always does (I1), and so does any while the candidates are not
   * known. Without declared checks no other path does: the main-copy UPDATE takes it. With checks,
   * a path outside `.aidocs/` and `docs/` of the owner and of each member project does.
   */
  static incomingMatters(incoming: readonly string[], published: readonly string[] | null, hasChecks: boolean, members: SvnGroupMembers): boolean {
    if (published === null) return true
    // The worktree root is named `.` and holds every path; a property change there can remap a mount.
    const overlaps = (left: string, right: string): boolean => left === '.' || right === '.' || left === right
      || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
    if (incoming.some((path) => published.some((candidate) => overlaps(path, candidate)))) return true
    if (!hasChecks) return false
    return incoming.some((path) => !PreparationStep.documentation(path, members))
  }

  /** How a path names its project: a product group root holds member projects, each its first segment. */
  static membersOf(root: string): SvnGroupMembers {
    return existsSync(join(root, ProductGroup.markerConst)) ? 'first-segment' : 'whole'
  }

  private static documentation(path: string, members: SvnGroupMembers): boolean {
    const [first, second] = path.split('/')
    const documents = (segment: string | undefined): boolean => segment === '.aidocs' || segment === 'docs'
    switch (members) {
      case 'whole': return documents(first)
      case 'first-segment': return documents(first) || documents(second)
      default: throw new Error(`Unknown group members: ${JSON.stringify(members satisfies never)}`)
    }
  }

  async checked(sessionId: string, overridden = false): Promise<boolean> {
    const problem = await this.inspect(sessionId, false, 'assembly')
    if (problem !== null) {
      const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
      if (!overridden && problem.kind === 'changed' && (state.preparation?.attempt ?? 0) < 2)
        await this.state.write(sessionId, (latest) => ({ ...latest, preparation: undefined, approvedAt: undefined, checks: undefined,
          execution: { ...latest.execution!, preparationRound: (state.preparation?.attempt ?? 0) + 1,
            checkCursor: 0, checkBefore: undefined, runId: undefined, verdict: undefined } }))
      else await this.invalidate(sessionId, problem.reason)
      return false
    }
    await this.state.write(sessionId, (state) => ({ ...state, preparation: { ...state.preparation!, checkedAt: this.deps.now(),
      checks: overridden ? 'overridden' : state.execution!.checks.length === 0 ? 'none' : 'passed' } }))
    return true
  }

  /** No check ran on the prepared assembly, so nothing reads it again before the approval does (D15). */
  async withoutChecks(sessionId: string): Promise<void> {
    await this.state.write(sessionId, (state) => ({ ...state, preparation: { ...state.preparation!, checkedAt: this.deps.now(), checks: 'none' } }))
  }

  async invalidate(sessionId: string, reason: string, incoming: readonly string[] = []): Promise<void> {
    await this.state.write(sessionId, (state) => ({ ...state, approvedAt: undefined, rebase: undefined, checks: undefined,
      ...incoming.length === 0 ? {} : { knownIncoming: { paths: [...incoming], at: this.deps.now() } },
      preparation: state.preparation === undefined ? undefined : { ...state.preparation, checks: 'pending', checkedAt: undefined },
      phase: 'waiting', step: 'reviewing', wait: { kind: 'review', reason, at: this.deps.now() },
      review: state.review === undefined ? undefined : { ...state.review, version: state.version + 1 },
      execution: state.execution === undefined ? undefined : { ...state.execution, runId: undefined, verdict: undefined } }))
  }

  async advanceReceipt(sessionId: string, root: string, paths: readonly string[], deletions: readonly string[] = []): Promise<boolean> {
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
    const previous = await this.saved(sessionId)
    if (previous === null) { await this.invalidate(sessionId, 'Published revision retained; prepare the remaining worktree before further publication'); return false }
    const next = await this.read(sessionId)
    const old = new Map(previous.nodes.map((node) => [node.path, node]))
    const current = new Map(next.nodes.map((node) => [node.path, node]))
    const changed = [...new Set([...old.keys(), ...current.keys()])].filter((path) => old.get(path)?.metadata !== current.get(path)?.metadata)
    const expected = paths.map((path) => resolve(root, path))
    const deleted = deletions.map((path) => resolve(root, path)).filter((path) => PathCompare.comparable(path) !== PathCompare.comparable(root))
    const oldByComparable = new Map(previous.nodes.filter((node) => !node.path.startsWith('@mount/'))
      .map((node) => [PathCompare.comparable(resolve(state.execution!.root, node.path)), node]))
    const copied = expected.filter((path) => PathCompare.comparable(path) !== PathCompare.comparable(root)
      && oldByComparable.get(PathCompare.comparable(path))?.copied === true)
    const mounts = previous.nodes.flatMap((node) => node.path.startsWith('@mount/') ? [resolve(state.execution!.root, node.path.slice(7))] : [])
    const allowed = changed.every((path) => {
      if (path.startsWith('@mount/')) return PathCompare.comparable(resolve(state.execution!.root, path.slice(7))) === PathCompare.comparable(root)
      const absolute = resolve(state.execution!.root, path)
      if (expected.some((selection) => PathCompare.comparable(selection) === PathCompare.comparable(absolute))) return true
      const underRoot = (ancestors: readonly string[]): boolean => ancestors.some((ancestor) => PathCompare.isInside(ancestor, absolute)
        && !mounts.some((mount) => PathCompare.comparable(mount) !== PathCompare.comparable(root)
          && PathCompare.isInside(ancestor, mount) && PathCompare.isInside(mount, absolute)))
      // Committing a scheduled directory deletion also removes its deleted descendants from the working copy.
      if (old.get(path)?.content === '' && !current.has(path) && underRoot(deleted)) return true
      // Committing a copied/moved directory recursively publishes its untouched copied descendants even under `--depth empty`.
      return old.get(path)?.copied === true && current.has(path) && current.get(path)?.copied !== true
        && old.get(path)?.content === current.get(path)?.content && underRoot(copied)
    })
    if (previous.content !== next.content || !allowed) {
      await this.invalidate(sessionId, 'Published revision retained, but the assembly changed during publication; prepare the remaining repositories again')
      return false
    }
    const manifest = await this.save(sessionId, next)
    await this.state.write(sessionId, (latest) => ({ ...latest, preparation: { ...latest.preparation!, manifest, metadata: next.metadata } }))
    return true
  }

  private async recordOutsideFinish(sessionId: string): Promise<void> {
    if (this.deps.svn.logEntriesSince === undefined) return
    const record = this.deps.records.get(sessionId)
    const state = record?.worktreeLifecycle
    const root = state?.execution?.root
    const baseMatch = /^r(\d+)$/.exec(record?.worktree?.baseCommit ?? '')
    if (record === null || record === undefined || state === undefined || root === undefined || baseMatch === null) return
    const checkoutBase = Number(baseMatch[1])
    const logged = await this.deps.svn.logEntriesSince(root, checkoutBase)
    if (!logged.ok) return
    const receipts = WorktreePublication.retain(state).publication?.revisions ?? []
    const pulledPaths = new Set<string>()
    for (const entry of state.journal) {
      if (entry.kind !== 'update' || entry.output === undefined) continue
      const own = entry.paths?.[0] ?? '.'
      for (const path of WorktreeUpdate.updatedPathsOf(entry.output, own)) pulledPaths.add(path)
    }
    const outside = SvnRevisionLabels.outsideFinishOf(logged.value.repository, logged.value.entries, logged.value.rows, checkoutBase, receipts, pulledPaths)
    if (outside.length === 0) return
    await this.state.write(sessionId, (current) => ({
      ...current,
      execution: current.execution === undefined ? undefined : {
        ...current.execution,
        evidence: SvnRevisionLabels.merged(current.execution.evidence, outside),
      },
    }))
  }

  private async read(sessionId: string, freshness = false): Promise<SvnAssembly> {
    const root = this.deps.records.get(sessionId)!.worktreeLifecycle!.execution!.root
    try {
      const read = await this.deps.svn.assembly(root, freshness, (mount, count) => {
        this.deps.steps.at(sessionId, { kind: 'read', read: 'assembly', mount, count })
      })
      if (!read.ok) throw new Error(read.detail)
      return read.value
    } finally { this.deps.steps.clear(sessionId) }
  }

  private async save(sessionId: string, assembly: SvnAssembly): Promise<string> {
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!
    const directory = this.deps.results.savedDirectoryOf(state.actionId!)
    await AtomicJsonFile.ensureDirectoryAsync(directory)
    // Immutable manifests keep a crash between the manifest and record writes recoverable.
    const file = join(directory, `preparation-${assembly.content}-${assembly.metadata}.json`)
    await AtomicJsonFile.writeAsync(file, assembly)
    return file
  }

  private async saved(sessionId: string): Promise<SvnAssembly | null> {
    const state = this.deps.records.get(sessionId)!.worktreeLifecycle!, preparation = state.preparation
    if (preparation === undefined) return null
    const expected = join(this.deps.results.savedDirectoryOf(state.actionId!), `preparation-${preparation.content}-${preparation.metadata}.json`)
    if (PathCompare.comparable(expected) !== PathCompare.comparable(preparation.manifest)) return null
    try {
      const parsed = manifestSchema.safeParse(JSON.parse(await readFile(expected, 'utf8')))
      if (!parsed.success) return null
      const value = parsed.data
      if (value.content !== preparation.content || value.metadata !== preparation.metadata
        || SvnAssemblyReader.hash(value.nodes.filter((node) => node.content !== '').map(({ path, content }) => [path, content])) !== value.content
        || SvnAssemblyReader.hash(value.nodes.map(({ path, metadata }) => [path, metadata])) !== value.metadata) return null
      return value
    } catch { return null }
  }
}
