import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { ImmutableFileLease } from '../shared/immutableFileLease'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { RemoteControlInstanceRegistry } from '../remoteControl/remoteControlInstanceRegistry'
import type { CommandRunner } from '../shared/commandInvoker.types'
import { PathCompare } from '../shared/pathCompare'
import { ErrnoCode } from '../shared/errnoCode'
import { FlushedFile } from '../shared/flushedFile'
import type { SvnStepKind } from './worktreeState'

export interface WorktreeLeaseFile {
  instanceId: string
  pid: number
  processBirth?: string
  purpose: SvnStepKind | 'finish' | 'removal'
  takenAt: number
  token: string
}

export class WorktreeLeaseHeld extends Error {}

export class WorktreeLease {
  static readonly waitTimeoutMsConst = 15_000
  /** A live foreign holder within this age counts as an ordinary holder with no OS birth probe (WS-RCV-08, #63). */
  static readonly ordinaryHoldMsConst = 60_000
  private static currentBirth: Promise<string | undefined> | undefined
  private readonly instanceId: string
  private readonly registry: typeof RemoteControlInstanceRegistry.readComplete
  private readonly alive: (pid: number) => boolean
  private readonly svnProcesses: () => Promise<number[]>
  private readonly now: () => number
  private readonly writers = new AsyncLocalStorage<Map<string, { unproved: boolean; spawned(pid: number): void }>>()
  private readonly scope = new AsyncLocalStorage<ReadonlyMap<string, string>>()
  private readonly activeScopes = new Set<string>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly activeWriters = new Map<string, { root: string; cwd: string }>()

  constructor(instanceId: string, registry = RemoteControlInstanceRegistry.readComplete,
    alive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true }
      catch (error) { return ErrnoCode.of(error) !== 'ESRCH' }
    }, svnProcesses = WorktreeLease.machineSvnProcesses, now: () => number = () => Date.now()) {
    this.instanceId = instanceId
    this.registry = registry
    this.alive = alive
    this.svnProcesses = svnProcesses
    this.now = now
  }

  static rootOf(path: string): string | null {
    let current = resolve(path)
    while (dirname(current) !== current) {
      if (basename(dirname(current)) === '.worktrees') return current
      current = dirname(current)
    }
    return null
  }

  static fileOf(root: string): string {
    const worktree = WorktreeLease.rootOf(root)
    return worktree === null ? join(resolve(root), '.worktrees', '.leases', 'main.json') : join(dirname(worktree), '.leases', `${basename(worktree)}.json`)
  }

  async take(root: string, purpose: WorktreeLeaseFile['purpose'], checkedWriter?: string): Promise<
    { ok: true; release(): Promise<void> } | { ok: false; heldBy: WorktreeLeaseFile }> {
    const file = WorktreeLease.fileOf(root)
    await this.assertNoWriter(file, checkedWriter)
    const processBirth = await WorktreeLease.ownBirth()
    const lease: WorktreeLeaseFile = { instanceId: this.instanceId, pid: process.pid, processBirth, purpose, takenAt: this.now(), token: randomUUID() }
    return ImmutableFileLease.take(file, lease, { read: WorktreeLease.read,
      alive: owner => this.ownerAlive(owner), beforeTakeover: () => this.assertNoWriter(file, checkedWriter) })
  }

  private async assertNoWriter(file: string, checkedWriter?: string): Promise<void> {
    try {
      const marker = await readFile(`${file}.writer`, 'utf8')
      if (checkedWriter !== undefined && marker === checkedWriter) return
      let saved: { pid?: number; processBirth?: string; instanceId?: string; takenAt?: number; children?: number[] } | undefined
      try { saved = JSON.parse(marker) } catch { /* An incomplete identity cannot authorize recovery. */ }
      if (Number.isSafeInteger(saved?.pid) && saved!.pid! > 0 && typeof saved?.instanceId === 'string'
        && !await this.ownerAlive({ pid: saved!.pid!, processBirth: saved?.processBirth, instanceId: saved.instanceId, takenAt: saved.takenAt })
        && Array.isArray(saved.children) && saved.children.length > 0
        && saved.children.every((pid) => Number.isSafeInteger(pid) && pid > 0 && !this.alive(pid))) {
        await WorktreeLease.removeFile(`${file}.writer`)
        return
      }
      throw new WorktreeLeaseHeld(`SVN writer termination is unproved. Inspect the recorded process owner and retained command log before recovery. Marker: ${file}.writer. ${marker}`)
    } catch (error) { if (ErrnoCode.of(error) !== 'ENOENT') throw error }
  }

  private liveScopeKeys(): string[] {
    const held = this.scope.getStore()
    if (held === undefined) return []
    const live: string[] = []
    for (const [key, token] of held)
      if (this.activeScopes.has(token)) live.push(key)
    return live
  }

  heldRoot(cwd: string): string | undefined {
    return this.liveScopeKeys().filter((root) => PathCompare.isInside(root, cwd)).sort((left, right) => right.length - left.length)[0]
  }

  heldRootsFor(cwd: string): string[] {
    return this.liveScopeKeys().filter((root) => PathCompare.isInside(root, cwd) || PathCompare.isInside(cwd, root)).sort()
  }

  /**
   * Work started under a held lease that must not carry it, such as the UPDATE a Finish starts as it
   * ends: the async scope would hand its every svn write the leases of a worktree already removed.
   */
  outside<T>(work: () => Promise<T>): Promise<T> {
    return this.scope.exit(() => this.writers.exit(work))
  }

  async checkAndRelease(root: string): Promise<void> {
    const file = WorktreeLease.fileOf(root), key = PathCompare.comparable(file)
    const marker = await readFile(`${file}.writer`, 'utf8').catch((error: unknown) => { if (ErrnoCode.of(error) === 'ENOENT') return null; throw error })
    if (marker === null) return
    if (this.activeWriters.has(key)) throw new WorktreeLeaseHeld('An SVN writer is still active; wait for its command to exit')
    let saved: Partial<WorktreeLeaseFile> & { children?: number[] }
    try { saved = JSON.parse(marker) } catch { throw new WorktreeLeaseHeld(`The writer marker is unreadable. Inspect ${file}.writer with a compatible client.`) }
    if (!Number.isSafeInteger(saved.pid) || typeof saved.instanceId !== 'string')
      throw new WorktreeLeaseHeld(`The writer marker has no verifiable owner. Inspect ${file}.writer with a compatible client.`)
    if (!(saved.pid === process.pid && saved.instanceId === this.instanceId)
      && await this.ownerAlive({ pid: saved.pid!, processBirth: saved.processBirth, instanceId: saved.instanceId, takenAt: saved.takenAt }))
      throw new WorktreeLeaseHeld('The writer owner is still alive; stop or reconnect that client before recovery')
    const children = Array.isArray(saved.children) && saved.children.length > 0
      && saved.children.every((pid) => Number.isSafeInteger(pid) && pid > 0) ? saved.children : null
    if (children !== null) {
      const running = children.filter((pid) => this.alive(pid))
      if (running.length > 0)
        throw new WorktreeLeaseHeld(`The interrupted SVN writer still runs (process ${running.join(', ')}); wait for it to end, then try again`)
    }
    // A marker without children lost its client between writing the marker and recording the spawn.
    // Windows can still rule out every svn process of the machine; elsewhere nothing proves the end.
    else if (process.platform === 'win32') {
      const active = await this.svnProcesses()
      if (active.length > 0)
        throw new WorktreeLeaseHeld(`SVN processes are still running (${active.join(', ')}); wait before releasing the writer marker`)
    } else throw new WorktreeLeaseHeld('Cannot prove that the old SVN writer has exited; inspect its recorded processes first')
    const lease = await this.take(root, 'cleanup', marker)
    if (!lease.ok) throw new WorktreeLeaseHeld('Another owner is using this working copy')
    try {
      if (await readFile(`${file}.writer`, 'utf8') !== marker) throw new WorktreeLeaseHeld('The writer marker changed during inspection')
      await WorktreeLease.removeFile(`${file}.writer`)
    } finally { await lease.release() }
  }

  /**
   * Whether another active SVN writer in this process overlaps `cwd` or any `lockedPaths` in a shared
   * working copy (WS-CON-05, #58).
   */
  hasLiveContention(cwd: string, lockedPaths: readonly string[] = []): boolean {
    const own = this.writers.getStore()
    for (const [key, active] of this.activeWriters) {
      if (own?.has(key)) continue
      if (PathCompare.isInside(active.cwd, cwd) || PathCompare.isInside(cwd, active.cwd)
        || PathCompare.isInside(active.root, cwd) || PathCompare.isInside(cwd, active.root)) return true
      if (lockedPaths.some((locked) => PathCompare.isInside(locked, active.cwd) || PathCompare.isInside(active.cwd, locked)
        || PathCompare.isInside(locked, active.root) || PathCompare.isInside(active.root, locked))) return true
    }
    return false
  }

  async writer<T>(root: string, work: (closed: () => void, spawned: (pid: number) => void) => Promise<T>, cwd = root): Promise<T> {
    const file = WorktreeLease.fileOf(root), key = PathCompare.comparable(file)
    const nested = this.writers.getStore()?.get(key)
    if (nested !== undefined) {
      let closed = false
      let spawned = false
      try { return await work(() => { closed = true }, (pid) => { spawned = true; nested.spawned(pid) }) }
      finally { if (spawned && !closed) nested.unproved = true }
    }
    const owner = await WorktreeLease.read(file)
    if (owner?.instanceId !== this.instanceId || owner.pid !== process.pid) throw new Error('An SVN writer requires its current lease owner')
    const marker = `${file}.writer`
    await writeFile(marker, JSON.stringify(owner), { encoding: 'utf8', flag: 'wx', flush: true })
    this.activeWriters.set(key, { root: resolve(root), cwd: resolve(cwd) })
    const children = new Set<number>()
    const proof = { unproved: false, spawned: (pid: number) => {
      children.add(pid)
      FlushedFile.writeSync(marker, JSON.stringify({ ...owner, children: [...children] }))
    } }
    let closed = false
    try { return await this.writers.run(new Map([...this.writers.getStore() ?? [], [key, proof]]), () => work(() => { closed = true }, proof.spawned)) }
    finally {
      this.activeWriters.delete(key)
      if ((closed || children.size === 0) && !proof.unproved) await WorktreeLease.removeFile(marker, owner.token)
    }
  }

  // Probes run from the OS temp directory: an inherited working directory inside a worktree kept it open after an orphaned probe outlived its caller (Jamat 098).
  private static async machineSvnProcesses(): Promise<number[]> {
    const output = await new Promise<string>((accept, reject) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -Filter \"Name='svn.exe'\" | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress"],
    // A CIM query under load has taken more than 5 s here, the same budget as the Host's descendant query.
    { windowsHide: true, timeout: 10_000, cwd: tmpdir() }, (error, stdout) => error === null ? accept(stdout) : reject(error)))
    const active: unknown = output.trim() === '' ? [] : JSON.parse(output)
    if (typeof active === 'number') return [active]
    if (!Array.isArray(active) || active.some((pid) => !Number.isSafeInteger(pid)))
      throw new WorktreeLeaseHeld(`The list of svn processes is unreadable: ${output.trim()}`)
    return active
  }

  private async ownerAlive(owner: Pick<WorktreeLeaseFile, 'pid' | 'processBirth' | 'instanceId'> & { takenAt?: number }): Promise<boolean> {
    if (owner.pid === process.pid && owner.instanceId === this.instanceId) return true
    if (!this.alive(owner.pid)) return this.registry().some((entry) => entry.instanceId === owner.instanceId)
    const ordinaryHold = owner.takenAt !== undefined && this.now() - owner.takenAt < WorktreeLease.ordinaryHoldMsConst
    // An ordinarily occupied live foreign root skips OS birth probes meant for abandoned-writer recovery (WS-RCV-08, #63).
    if (owner.pid !== process.pid && ordinaryHold) return true
    if (owner.processBirth === undefined) {
      if (ordinaryHold) return true
      throw new WorktreeLeaseHeld(`The lease held by ${owner.instanceId} (PID ${owner.pid}) has no process birth identity; inspect it before recovery`)
    }
    if (owner.pid === process.pid) {
      const birth = await WorktreeLease.ownBirth()
      return birth === undefined || birth === owner.processBirth
    }
    try {
      const birth = await WorktreeLease.birth(owner.pid)
      return birth === owner.processBirth
    } catch (error) {
      if (!this.alive(owner.pid)) return this.registry().some((entry) => entry.instanceId === owner.instanceId)
      const detail = error instanceof Error ? error.message : String(error)
      // An access-denied elevated/system process reusing an old PID cannot be this user's Jamat instance.
      if (/access is denied|permissiondenied|eacces|eperm|unauthorizedaccess/i.test(detail)
        && !this.registry().some((entry) => entry.instanceId === owner.instanceId)) return false
      throw new WorktreeLeaseHeld(`Cannot verify process birth of lease holder ${owner.instanceId} (PID ${owner.pid}): ${detail}`)
    }
  }

  private static async ownBirth(): Promise<string | undefined> {
    const pending = WorktreeLease.currentBirth ??= WorktreeLease.birth(process.pid).catch(() => undefined)
    const birth = await pending
    if (birth === undefined && WorktreeLease.currentBirth === pending) WorktreeLease.currentBirth = undefined
    return birth
  }

  private static async birth(pid: number): Promise<string> {
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
      const birth = stat.slice(stat.lastIndexOf(') ') + 2).split(/\s+/)[19]
      if (!/^\d+$/.test(birth ?? '')) throw new Error('Cannot read process birth identity')
      return birth
    }
    const windows = process.platform === 'win32'
    if (!windows && process.platform !== 'darwin') throw new Error('Process birth identity is unavailable on this platform')
    const output = await new Promise<string>((accept, reject) => execFile(windows ? 'powershell.exe' : 'ps', windows
      ? ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; (Get-Process -Id ${pid}).StartTime.ToUniversalTime().Ticks.ToString()`]
      : ['-p', String(pid), '-o', 'lstart='], { windowsHide: true, timeout: 5000, cwd: tmpdir() },
    (error, stdout) => error === null ? accept(stdout.trim()) : reject(error)))
    if (output.length === 0) throw new Error('Cannot read process birth identity')
    return output
  }

  async within<T>(root: string, purpose: WorktreeLeaseFile['purpose'], work: () => Promise<T>, wait = true,
    timeoutMs = WorktreeLease.waitTimeoutMsConst): Promise<T> {
    const key = PathCompare.comparable(WorktreeLease.rootOf(root) ?? root)
    const held = this.scope.getStore()
    const heldToken = held?.get(key)
    if (heldToken !== undefined && this.activeScopes.has(heldToken)) return work()
    if (!wait && this.queues.has(key)) throw new WorktreeLeaseHeld('Another SVN operation is still running for this root. Wait for it to finish, then retry.')
    const previous = this.queues.get(key) ?? Promise.resolve()
    let releaseQueue: () => void = () => {}
    const completed = new Promise<void>((done) => { releaseQueue = done })
    this.queues.set(key, completed)
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined
    try {
      await Promise.race([previous, new Promise<never>((_resolve, reject) => {
        timer = globalThis.setTimeout(() => reject(new WorktreeLeaseHeld('Another SVN operation is still running for this root. Wait for it to finish, then retry.')), timeoutMs)
      })])
    } catch (error) {
      void previous.finally(() => { releaseQueue(); if (this.queues.get(key) === completed) this.queues.delete(key) })
      throw error
    } finally { if (timer !== undefined) globalThis.clearTimeout(timer) }
    try {
      await this.checkAndRelease(root)
      const lease = await this.take(root, purpose)
      if (!lease.ok) throw new WorktreeLeaseHeld(`The worktree SVN lease is held by ${lease.heldBy.instanceId} (${lease.heldBy.purpose})`)
      const scopeToken = randomUUID()
      this.activeScopes.add(scopeToken)
      const nextScope = new Map<string, string>()
      if (held !== undefined)
        for (const [existingKey, existingToken] of held)
          if (this.activeScopes.has(existingToken)) nextScope.set(existingKey, existingToken)
      nextScope.set(key, scopeToken)
      try { return await this.scope.run(nextScope, work) }
      finally {
        this.activeScopes.delete(scopeToken)
        await lease.release()
      }
    } finally {
      releaseQueue()
      if (this.queues.get(key) === completed) this.queues.delete(key)
    }
  }

  /**
   * Acquires several root leases in sorted order under one shared deadline without holding idle
   * earlier roots while waiting for a busy later root (WS-CON-05, #59).
   */
  async withinAll<T>(roots: readonly string[], purpose: WorktreeLeaseFile['purpose'], work: () => Promise<T>,
    options: { timeoutMs?: number } = {}): Promise<T> {
    const timeoutMs = options.timeoutMs ?? WorktreeLease.waitTimeoutMsConst
    const unique = [...new Map(roots.map((root) => [PathCompare.comparable(WorktreeLease.rootOf(root) ?? root), root])).entries()]
      .sort(([a], [b]) => a.localeCompare(b))
    if (unique.length === 0) return work()
    if (unique.length === 1) return this.within(unique[0][1], purpose, work, true, timeoutMs)
    const held = this.scope.getStore()
    const needed = unique.filter(([key]) => {
      const token = held?.get(key)
      return token === undefined || !this.activeScopes.has(token)
    })
    if (needed.length === 0) return work()
    if (needed.length === 1) return this.within(needed[0][1], purpose, work, true, timeoutMs)
    const deadline = this.now() + timeoutMs
    const waitMessage = 'Another SVN operation is still running for one of these roots. Wait for it to finish, then retry.'
    for (;;) {
      // Check synchronously first so earlier roots are never even queued while a later root is already busy.
      const busyEntry = needed.find(([key]) => this.queues.has(key))
      if (busyEntry !== undefined) {
        const remaining = deadline - this.now()
        if (remaining <= 0) throw new WorktreeLeaseHeld(waitMessage)
        let timer: ReturnType<typeof globalThis.setTimeout> | undefined
        try {
          await Promise.race([this.queues.get(busyEntry[0])!, new Promise<never>((_resolve, reject) => {
            timer = globalThis.setTimeout(() => reject(new WorktreeLeaseHeld(waitMessage)), remaining)
          })])
        } finally { if (timer !== undefined) globalThis.clearTimeout(timer) }
        continue
      }
      const acquired: { key: string; token: string; completed: Promise<void>; releaseQueue: () => void; releaseLease?: () => Promise<void> }[] = []
      const releaseAll = async (): Promise<void> => {
        for (const item of [...acquired].reverse()) {
          this.activeScopes.delete(item.token)
          if (item.releaseLease !== undefined) await item.releaseLease()
          item.releaseQueue()
          if (this.queues.get(item.key) === item.completed) this.queues.delete(item.key)
        }
      }
      let blocker: Promise<void> | null = null
      let foreignBusy: string | null = null
      try {
        for (const [key, root] of needed) {
          const existingQueue = this.queues.get(key)
          if (existingQueue !== undefined) { blocker = existingQueue; break }
          let releaseQueue: () => void = () => {}
          const completed = new Promise<void>((done) => { releaseQueue = done })
          this.queues.set(key, completed)
          const item: (typeof acquired)[number] = { key, token: randomUUID(), completed, releaseQueue }
          acquired.push(item)
          await this.checkAndRelease(root)
          const lease = await this.take(root, purpose)
          if (!lease.ok) {
            foreignBusy = `The worktree SVN lease is held by ${lease.heldBy.instanceId} (${lease.heldBy.purpose})`
            break
          }
          item.releaseLease = lease.release
          this.activeScopes.add(item.token)
        }
      } catch (error) {
        await releaseAll()
        throw error
      }
      if (blocker === null && foreignBusy === null) {
        const nextScope = new Map<string, string>()
        if (held !== undefined)
          for (const [existingKey, existingToken] of held)
            if (this.activeScopes.has(existingToken)) nextScope.set(existingKey, existingToken)
        for (const item of acquired) nextScope.set(item.key, item.token)
        try { return await this.scope.run(nextScope, work) }
        finally { await releaseAll() }
      }
      await releaseAll()
      const remaining = deadline - this.now()
      if (remaining <= 0) throw new WorktreeLeaseHeld(foreignBusy ?? waitMessage)
      let timer: ReturnType<typeof globalThis.setTimeout> | undefined
      try {
        if (blocker !== null) {
          await Promise.race([blocker, new Promise<never>((_resolve, reject) => {
            timer = globalThis.setTimeout(() => reject(new WorktreeLeaseHeld(waitMessage)), remaining)
          })])
        } else {
          await new Promise<void>((done) => { timer = globalThis.setTimeout(done, Math.min(50, remaining)) })
        }
      } finally { if (timer !== undefined) globalThis.clearTimeout(timer) }
    }
  }

  private static async removeFile(file: string, token?: string): Promise<void> {
    await ImmutableFileLease.remove(file, WorktreeLease.read, token)
  }

  private static async read(file: string): Promise<WorktreeLeaseFile | null> {
    let text: string
    try { text = await readFile(file, 'utf8') }
    catch (error) { if (ErrnoCode.of(error) === 'ENOENT') return null; throw error }
    const value = JSON.parse(text) as Partial<WorktreeLeaseFile>
    if (typeof value.instanceId !== 'string' || !value.instanceId || !Number.isSafeInteger(value.pid) || (value.pid ?? 0) < 1
      || typeof value.token !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.token) || !Number.isFinite(value.takenAt)
      || !['checkout', 'update', 'cleanup', 'status', 'diff', 'commit', 'revert', 'resolve', 'finish', 'removal'].includes(value.purpose ?? ''))
      throw new Error('The worktree lease is invalid; takeover is refused')
    return value as WorktreeLeaseFile
  }
}

/**
 * The svn state of a worktree: its hash, and per status path its item, properties and BASE revision
 * with a digest of the rest, so a changed hash can name the paths that changed. `locked` are the
 * paths an svn command holds, or left for `svn cleanup` when it died.
 */
export interface WorktreeSvnState {
  hash: string
  entries: Record<string, string>
  locked: string[]
}

export class WorktreeFingerprint {
  static readonly infoKeyConst = '(svn info)'
  private static readonly lockConst = '@_wc-locked'

  static of(info: string, status: string): string {
    return WorktreeFingerprint.stateOf(info, status).hash
  }

  /**
   * A working-copy lock is no part of the state: a running svn command holds one, and a command that
   * died leaves it for `svn cleanup`. Recovery cleans up after its own interrupted write, which the
   * guard would otherwise refuse as a change made outside Jamat. Unlocked states hash as before.
   */
  static stateOf(info: string, status: string): WorktreeSvnState {
    const parser = new XMLParser({ ignoreAttributes: false, parseAttributeValue: false, parseTagValue: false })
    if (XMLValidator.validate(info) !== true || XMLValidator.validate(status) !== true) throw new Error('Invalid SVN fingerprint XML')
    // Lower case as written before svn ran under the on-disk casing, so a stored fingerprint still matches.
    info = info.replace(/<wcroot-abspath>([^<]*)<\/wcroot-abspath>/g, (_whole, path: string) => `<wcroot-abspath>${path.toLowerCase()}</wcroot-abspath>`)
    const facts = WorktreeFingerprint.ordered(parser.parse(info))
    const raw: unknown = parser.parse(status)
    const states = new Map<string, string[]>()
    const locked: string[] = []
    for (const { path, state } of WorktreeFingerprint.entriesOf(raw)) {
      const name = path.replace(/\\/g, '/')
      if (state[WorktreeFingerprint.lockConst] === 'true') locked.push(name)
      const ordered = WorktreeFingerprint.ordered(state) as Record<string, unknown>
      const props = String(ordered['@_props'] ?? 'none')
      const summary = `${String(ordered['@_item'] ?? 'none')}${props === 'none' || props === 'normal' ? '' : ` props ${props}`}`
        + `${ordered['@_revision'] === undefined ? '' : ` r${String(ordered['@_revision'])}`}`
      states.set(name, [...states.get(name) ?? [], `${summary} #${WorktreeFingerprint.digest(ordered)}`])
    }
    const entries: Record<string, string> = { [WorktreeFingerprint.infoKeyConst]: `#${WorktreeFingerprint.digest(facts)}` }
    for (const [name, values] of states) entries[name] = values.sort().join(' + ')
    return { hash: createHash('sha256').update(JSON.stringify([facts, WorktreeFingerprint.ordered(raw)])).digest('hex'), entries, locked }
  }

  static async read(svn: CommandRunner, root: string): Promise<string> {
    return (await WorktreeFingerprint.state(svn, root)).hash
  }

  static async state(svn: CommandRunner, root: string): Promise<WorktreeSvnState> {
    // The on-disk casing: svn finds a node of an enclosing working copy only under its recorded case,
    // and one casing keeps the fingerprint stable across callers.
    root = await realpath(resolve(root)).catch((error: unknown) => { if (ErrnoCode.of(error) === 'ENOENT') return resolve(root); throw error })
    const [info, status] = await Promise.all([
      svn.run(root, ['info', '--xml', '--depth', 'empty', '--', '.']),
      svn.run(root, ['status', '-v', '--xml', '--', '.']),
    ])
    if (info.code !== 0 || info.failure !== null || status.code !== 0 || status.failure !== null)
      throw new Error(`Cannot read SVN state: ${info.stderr} ${status.stderr}`)
    return WorktreeFingerprint.stateOf(info.stdout, status.stdout)
  }

  /** The status paths whose recorded state differs between two readings, in path order. */
  static changed(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): string[] {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]).sort()
  }

  /** `src/a.txt: normal r4 -> modified r4`, one changed path as a person reads it. */
  static describe(path: string, before: string | undefined, after: string | undefined): string {
    const shown = (value: string) => value.split(' + ').map((part) => part.replace(/ ?#[0-9a-f]+$/, '')).join(' + ')
    if (before === undefined) return `${path}: new, ${shown(after!)}`
    if (after === undefined) return `${path}: gone, was ${shown(before)}`
    return shown(before) === shown(after) ? `${path}: svn metadata changed` : `${path}: ${shown(before)} -> ${shown(after)}`
  }

  private static entriesOf(parsed: unknown): { path: string; state: Record<string, unknown> }[] {
    const list = (value: unknown): unknown[] => value === undefined ? [] : Array.isArray(value) ? value : [value]
    const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
    const status = record(record(parsed)?.status)
    if (status === null) return []
    return [...list(status.target), ...list(status.changelist)].flatMap((group) => list(record(group)?.entry)).flatMap((value) => {
      const entry = record(value)
      const state = record(entry?.['wc-status'])
      return typeof entry?.['@_path'] === 'string' && state !== null ? [{ path: entry['@_path'], state }] : []
    })
  }

  private static digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12)
  }

  private static ordered(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(WorktreeFingerprint.ordered).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== WorktreeFingerprint.lockConst)
        .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, WorktreeFingerprint.ordered(item)]))
    return value
  }
}
