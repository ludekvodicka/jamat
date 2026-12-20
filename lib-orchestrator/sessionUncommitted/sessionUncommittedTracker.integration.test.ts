import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import { afterAll, describe, expect, it, vi } from 'vitest'

import type { ProviderSubagentFileRef, ProviderTranscriptRef } from '../projectManager/providerTranscriptView'
import type { SessionUncommittedCandidate } from '../sessionManager/sessionUncommittedView'
import { SvnInvoker } from '../svn/svnInvoker'
import { ClaimCache } from './claims/claimCache'
import { SessionUncommittedTracker } from './sessionUncommittedTracker'
import { SvnTestRepository } from '../svn/fixtures/svnTestRepository'

const io = vi.hoisted(() => ({ bytes: 0 }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      const read = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<{ bytesRead: number }>
      ;(handle as unknown as { read: unknown }).read = async (...readArgs: unknown[]) => {
        const result = await read(...readArgs)
        io.bytes += result.bytesRead
        return result
      }
      return handle
    },
  }
})

/** A working copy with three committed files, and a folder for the transcripts beside it. */
async function fixture(name: string) {
  const root = await SvnTestRepository.root(name), svn = new SvnInvoker()
  const run = async (cwd: string, args: string[]) => {
    const result = await svn.run(cwd, args)
    expect(result.code, result.stderr).toBe(0)
  }
  const repo = join(root, 'repo'), wc = join(root, 'wc'), transcripts = join(root, 'transcripts')
  await SvnTestRepository.create(repo)
  await run(root, ['checkout', pathToFileURL(repo).href, wc])
  for (const file of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(wc, file), `${file}\n`)
  await run(wc, ['add', 'a.txt', 'b.txt', 'c.txt'])
  await run(wc, ['commit', '-m', 'Fixture'])
  mkdirSync(transcripts)
  return { root, wc, transcripts, run }
}

/** Transcript times after the fixture's commit, whose `changed_date` would otherwise end every claim (D7). */
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString()
const prompt = (text: string) => JSON.stringify({ type: 'user', uuid: `u-${text}`, timestamp: iso(), message: { content: text } })
const edit = (id: string, path: string, offset = 0) => [
  JSON.stringify({ type: 'assistant', timestamp: iso(offset), message: { content: [
    { type: 'tool_use', id, name: 'Edit', input: { file_path: path, old_string: 'a', new_string: 'b' } }] } }),
  JSON.stringify({ type: 'user', timestamp: iso(offset), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }),
].join('\n')

/** `resolve` finds `<transcripts>/<nativeId>.jsonl`; `subagentFiles` lists what `subagents` holds for the id. */
function transcriptsOf(directory: string, subagents: Map<string, string[]> = new Map()) {
  return {
    resolve: vi.fn(async (input: { agentId: 'claude' | 'codex' | 'antigravity'; nativeSessionId: string }): Promise<ProviderTranscriptRef | null> => {
      const file = join(directory, `${input.nativeSessionId}.jsonl`)
      if (!existsSync(file)) return null
      const stats = statSync(file)
      return { agentId: input.agentId, nativeSessionId: input.nativeSessionId, file, mtimeMs: stats.mtimeMs, size: stats.size }
    }),
    subagentFiles: vi.fn(async (input: { nativeSessionId: string }): Promise<readonly ProviderSubagentFileRef[]> =>
      (subagents.get(input.nativeSessionId) ?? []).map((file, index) => {
        const stats = statSync(file)
        return { agentId: 'claude', subagentId: `s${index}`, file, mtimeMs: stats.mtimeMs, size: stats.size, metaFile: null,
          spawnKey: null, workflowId: null, thread: null }
      })),
  }
}

function candidate(sessionId: string, nativeSessionId: string, cwd: string, life: 'live' | 'ended' = 'live'): SessionUncommittedCandidate {
  return { sessionId, agentId: 'claude', nativeSessionId, cwd, transcriptCwd: cwd, life }
}

function trackerOf(root: string, transcripts: ReturnType<typeof transcriptsOf>) {
  const cache = new ClaimCache(join(root, 'orchestrator', 'session-claims.json'), () => Date.now())
  const tracker = new SessionUncommittedTracker({ transcripts, appData: process.env.APPDATA ?? '', cache, now: () => Date.now() })
  return { tracker, cache }
}

describe.skipIf(SvnTestRepository.missing !== null)(SvnTestRepository.titled('lib-orchestrator/sessionUncommitted/sessionUncommittedTracker', SvnTestRepository.missing), () => {
  afterAll(() => SvnTestRepository.removeAll())
  it('marks the one of two sessions in a working copy that edited a file, and clears it after a commit', async () => {
    const { root, wc, transcripts, run } = await fixture('tracker-two')
    try {
      writeFileSync(join(transcripts, 'native-1.jsonl'), `${prompt('edit')}\n${edit('e1', join(wc, 'a.txt'))}\n`)
      writeFileSync(join(transcripts, 'native-2.jsonl'), `${prompt('look')}\n`)
      writeFileSync(join(wc, 'a.txt'), 'changed\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      const candidates = [candidate('s1', 'native-1', wc), candidate('s2', 'native-2', wc)]
      expect(await tracker.scan(candidates)).toEqual({
        sessions: { s1: { files: 1, sample: ['a.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 }, s2: { files: 0, outsideAidocs: 0 } },
      })
      await run(wc, ['commit', '-m', 'Commit a'])
      expect(await tracker.scan(candidates)).toEqual({
        sessions: {},
        counts: { s1: { files: 0, outsideAidocs: 0 }, s2: { files: 0, outsideAidocs: 0 } },
      })
      expect(await tracker.claims('s1')).toEqual({ touched: [], uncertain: [], shellRuns: [] })
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('reads what the transcript added since the last scan before it answers the claims of Finish', async () => {
    const { root, wc, transcripts } = await fixture('tracker-claims')
    try {
      const file = join(transcripts, 'native-1.jsonl')
      writeFileSync(file, `${prompt('edit')}\n${edit('e1', join(wc, 'a.txt'))}\n`)
      writeFileSync(join(wc, 'a.txt'), 'changed\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      expect(await tracker.claims('s1')).toBeNull()
      expect(await tracker.scan([candidate('s1', 'native-1', wc)])).toEqual({
        sessions: { s1: { files: 1, sample: ['a.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 } },
      })
      appendFileSync(file, `${edit('e2', join(wc, 'b.txt'), 1_000)}\n`)
      writeFileSync(join(wc, 'b.txt'), 'changed\n')
      expect(await tracker.claims('s1')).toEqual({ touched: [join(wc, 'a.txt'), join(wc, 'b.txt')], uncertain: [], shellRuns: [] })
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('decides again only the sessions of the roots a limited scan names, and keeps the other entries', async () => {
    const first = await fixture('tracker-roots-a')
    const second = await fixture('tracker-roots-b')
    try {
      writeFileSync(join(first.transcripts, 'native-1.jsonl'), `${prompt('edit')}\n${edit('e1', join(first.wc, 'a.txt'))}\n`)
      writeFileSync(join(first.transcripts, 'native-2.jsonl'), `${prompt('edit')}\n${edit('e2', join(second.wc, 'b.txt'))}\n`)
      writeFileSync(join(first.wc, 'a.txt'), 'changed\n')
      writeFileSync(join(second.wc, 'b.txt'), 'changed\n')
      const { tracker, cache } = trackerOf(first.root, transcriptsOf(first.transcripts))
      const candidates = [candidate('s1', 'native-1', first.wc), candidate('s2', 'native-2', second.wc)]
      expect(await tracker.scan(candidates)).toEqual({
        sessions: { s1: { files: 1, sample: ['a.txt'] }, s2: { files: 1, sample: ['b.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 }, s2: { files: 1, outsideAidocs: 1 } },
      })
      await first.run(first.wc, ['commit', '-m', 'Commit a'])
      await second.run(second.wc, ['commit', '-m', 'Commit b'])
      // Only the second root moved as far as the caller knows: the first session keeps its mark and counts.
      expect(await tracker.scan(candidates, [second.wc])).toEqual({
        sessions: { s1: { files: 1, sample: ['a.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 }, s2: { files: 0, outsideAidocs: 0 } },
      })
      expect(await tracker.scan(candidates)).toEqual({
        sessions: {},
        counts: { s1: { files: 0, outsideAidocs: 0 }, s2: { files: 0, outsideAidocs: 0 } },
      })
      await cache.flush()
    } finally {
      await fsPromises.rm(first.root, { recursive: true, force: true })
      await fsPromises.rm(second.root, { recursive: true, force: true })
    }
  })

  it('reads nothing but stat and writes no cache on a second scan with nothing moved', async () => {
    const { root, wc, transcripts } = await fixture('tracker-still')
    try {
      writeFileSync(join(transcripts, 'native-1.jsonl'), `${prompt('edit')}\n${edit('e1', join(wc, 'a.txt'))}\n`)
      writeFileSync(join(wc, 'a.txt'), 'changed\n')
      const source = transcriptsOf(transcripts)
      const { tracker, cache } = trackerOf(root, source)
      const writes = vi.spyOn(cache, 'scheduleWrite')
      const candidates = [candidate('s1', 'native-1', wc)]
      const first = await tracker.scan(candidates)
      expect(writes).toHaveBeenCalledTimes(1)
      expect(source.subagentFiles).toHaveBeenCalledTimes(1)
      io.bytes = 0
      expect(await tracker.scan(candidates)).toEqual(first)
      expect(io.bytes).toBe(0)
      expect(writes).toHaveBeenCalledTimes(1)
      expect(source.subagentFiles).toHaveBeenCalledTimes(1)
      // The transcript file is kept, so a Codex conversation is not looked up among every rollout again.
      expect(source.resolve).toHaveBeenCalledTimes(1)
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('reads no transcript byte on the first scan of a tracker started from a cache whose cursors are at the file ends', async () => {
    const { root, wc, transcripts } = await fixture('tracker-restart')
    try {
      const agent = join(transcripts, 'agent-1.jsonl')
      writeFileSync(join(transcripts, 'native-1.jsonl'), `${prompt('edit')}\n${edit('e1', join(wc, 'a.txt'))}\n`)
      writeFileSync(agent, `${edit('sub-e1', join(wc, 'b.txt'))}\n`)
      writeFileSync(join(wc, 'a.txt'), 'changed\n')
      writeFileSync(join(wc, 'b.txt'), 'changed\n')
      const candidates = [candidate('s1', 'native-1', wc)]
      const subagents = new Map([['native-1', [agent]]])
      const before = trackerOf(root, transcriptsOf(transcripts, subagents))
      const marked = await before.tracker.scan(candidates)
      expect(marked.sessions.s1?.files).toBe(2)
      expect(marked.counts.s1).toEqual({ files: 2, outsideAidocs: 2 })
      await before.tracker.flush()

      const after = trackerOf(root, transcriptsOf(transcripts, subagents))
      io.bytes = 0
      expect(await after.tracker.scan(candidates)).toEqual(marked)
      expect(io.bytes).toBe(0)
      await after.cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('keeps reading a conversation the cache names after the record moved on to another one', async () => {
    const { root, wc, transcripts } = await fixture('tracker-cleared')
    try {
      const earlier = join(transcripts, 'native-a.jsonl')
      writeFileSync(earlier, `${prompt('first')}\n${edit('e1', join(wc, 'a.txt'))}\n`)
      writeFileSync(join(transcripts, 'native-b.jsonl'), `${prompt('after clear')}\n`)
      writeFileSync(join(wc, 'a.txt'), 'changed\n')
      writeFileSync(join(wc, 'b.txt'), 'changed\n')
      const before = trackerOf(root, transcriptsOf(transcripts))
      expect(await before.tracker.scan([candidate('s1', 'native-a', wc)])).toEqual({
        sessions: { s1: { files: 1, sample: ['a.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 } },
      })
      await before.tracker.flush()
      appendFileSync(earlier, `${edit('e2', join(wc, 'b.txt'), 3_000)}\n`)

      // The record now names only the conversation after `/clear`; the cache still knows the first.
      const after = trackerOf(root, transcriptsOf(transcripts))
      expect(await after.tracker.scan([candidate('s1', 'native-b', wc)])).toEqual({
        sessions: { s1: { files: 2, sample: ['b.txt', 'a.txt'] } },
        counts: { s1: { files: 2, outsideAidocs: 2 } },
      })
      await after.cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('marks an ended session with a dirty claim', async () => {
    const { root, wc, transcripts } = await fixture('tracker-ended')
    try {
      writeFileSync(join(transcripts, 'native-1.jsonl'), `${prompt('edit')}\n${edit('e1', join(wc, 'b.txt'))}\n`)
      writeFileSync(join(wc, 'b.txt'), 'changed\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      expect(await tracker.scan([candidate('s1', 'native-1', wc, 'ended')])).toEqual({
        sessions: { s1: { files: 1, sample: ['b.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 } },
      })
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('counts the claims of both conversations after the session rebinds to a new native id', async () => {
    const { root, wc, transcripts } = await fixture('tracker-rebind')
    try {
      writeFileSync(join(transcripts, 'native-a.jsonl'), `${prompt('first')}\n${edit('e1', join(wc, 'a.txt'))}\n`)
      writeFileSync(join(transcripts, 'native-b.jsonl'), `${prompt('second')}\n${edit('e2', join(wc, 'b.txt'), 5_000)}\n`)
      writeFileSync(join(wc, 'a.txt'), 'changed\n')
      writeFileSync(join(wc, 'b.txt'), 'changed\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      expect(await tracker.scan([candidate('s1', 'native-a', wc)])).toEqual({
        sessions: { s1: { files: 1, sample: ['a.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 } },
      })
      expect(await tracker.scan([candidate('s1', 'native-b', wc)])).toEqual({
        sessions: { s1: { files: 2, sample: ['b.txt', 'a.txt'] } },
        counts: { s1: { files: 2, outsideAidocs: 2 } },
      })
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('does not count a claimed path outside every working copy', async () => {
    const { root, wc, transcripts } = await fixture('tracker-outside')
    try {
      writeFileSync(join(transcripts, 'native-1.jsonl'),
        `${prompt('edit')}\n${edit('e1', 'D:/Temp/jamat-outside/x.txt')}\n${edit('e2', join(wc, 'c.txt'), 2_000)}\n`)
      writeFileSync(join(wc, 'c.txt'), 'changed\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      expect(await tracker.scan([candidate('s1', 'native-1', wc)])).toEqual({
        sessions: { s1: { files: 1, sample: ['c.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 } },
      })
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('takes the edit of a Claude sub-agent file that grew as a claim of the parent session', async () => {
    const { root, wc, transcripts } = await fixture('tracker-subagent')
    try {
      const parent = join(transcripts, 'native-1.jsonl'), agent = join(transcripts, 'agent-1.jsonl')
      writeFileSync(parent, `${prompt('delegate')}\n`)
      writeFileSync(agent, `${JSON.stringify({ type: 'user', isSidechain: true, timestamp: iso(), message: { content: 'Edit a' } })}\n`)
      writeFileSync(join(wc, 'a.txt'), 'changed\n')
      const source = transcriptsOf(transcripts, new Map([['native-1', [agent]]]))
      const { tracker, cache } = trackerOf(root, source)
      const candidates = [candidate('s1', 'native-1', wc)]
      expect(await tracker.scan(candidates)).toEqual({ sessions: {}, counts: { s1: { files: 0, outsideAidocs: 0 } } })
      appendFileSync(agent, `${edit('sub-e1', join(wc, 'a.txt'))}\n`)
      expect(await tracker.scan(candidates)).toEqual({
        sessions: { s1: { files: 1, sample: ['a.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 } },
      })
      expect(source.subagentFiles).toHaveBeenCalledTimes(1)
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('takes a status observation of a file a session script wrote as that session\'s claim', async () => {
    const { root, wc, transcripts, run } = await fixture('tracker-status')
    try {
      const startedAt = Date.now() - 2_000
      writeFileSync(join(transcripts, 'native-1.jsonl'), `${prompt('build')}\n${[
        JSON.stringify({ type: 'assistant', timestamp: new Date(startedAt).toISOString(), message: { content: [
          { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'node build.mjs gen/' } }] } }),
        JSON.stringify({ type: 'user', timestamp: new Date(startedAt + 10_000).toISOString(), message: { content: [
          { type: 'tool_result', tool_use_id: 'b1', content: 'ok' }] } }),
      ].join('\n')}\n`)
      await run(wc, ['mkdir', 'gen'])
      await run(wc, ['commit', '-m', 'Generated folder'])
      writeFileSync(join(wc, 'gen', 'out.ts'), 'generated\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      const candidates = [candidate('s1', 'native-1', wc)]
      // The command names only the versioned folder, which is clean: nothing to mark yet.
      expect(await tracker.scan(candidates)).toEqual({ sessions: {}, counts: { s1: { files: 0, outsideAidocs: 0 } } })
      tracker.observeStatus(wc, [{ absolutePath: join(wc, 'gen', 'out.ts'), nodeKind: 'file' }])
      expect(await tracker.scan(candidates)).toEqual({
        sessions: { s1: { files: 1, sample: ['gen/out.ts'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 } },
      })
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('ignores foreign svn:ignore edits on a directory touched by a build and settles stale cached directory shell claims', async () => {
    const { root, wc, transcripts, run } = await fixture('tracker-dir-props')
    try {
      await run(wc, ['mkdir', 'app'])
      await run(wc, ['commit', '-m', 'App directory'])
      // Foreign property edit on the versioned directory, like another task editing svn:ignore.
      await run(wc, ['propset', 'svn:ignore', 'dist\nDockerfile.dockerignore\n', 'app'])
      const appDir = join(wc, 'app')
      const startedAt = Date.now() - 2_000
      writeFileSync(join(transcripts, 'native-1.jsonl'), `${prompt('build')}\n${[
        JSON.stringify({ type: 'assistant', timestamp: new Date(startedAt).toISOString(), message: { content: [
          { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: `cd "${appDir}" && pnpm build` } }] } }),
        JSON.stringify({ type: 'user', timestamp: new Date(startedAt + 10_000).toISOString(), message: { content: [
          { type: 'tool_result', tool_use_id: 'b1', content: 'ok' }] } }),
      ].join('\n')}\n`)
      // Creating an ignored child moves `app`'s directory mtime inside the shell run window.
      mkdirSync(join(appDir, 'dist'))
      const candidates = [candidate('s1', 'native-1', wc)]
      const fresh = trackerOf(root, transcriptsOf(transcripts))
      expect(await fresh.tracker.scan(candidates)).toEqual({ sessions: {}, counts: { s1: { files: 0, outsideAidocs: 0 } } })
      expect(await fresh.tracker.claims('s1')).toEqual({ touched: [], uncertain: [], shellRuns: expect.any(Array) })
      await fresh.cache.flush()

      // A cache saved by an older build may already hold a stale `shell` claim on `app`; the scan settles it.
      const cacheFile = join(root, 'orchestrator-stale', 'session-claims.json')
      const staleCache = new ClaimCache(cacheFile, () => Date.now())
      staleCache.scheduleWrite(() => ({
        schema: ClaimCache.schemaVersionConst,
        sessions: {
          s1: {
            nativeIds: ['native-1'],
            cursors: {},
            claims: [{ path: appDir, source: 'shell', lastWriteAt: startedAt + 500, settledAt: null }],
            shellRuns: [],
            seenAt: Date.now(),
          },
        },
      }))
      await staleCache.flush()
      const reloaded = new SessionUncommittedTracker({
        transcripts: transcriptsOf(transcripts),
        appData: process.env.APPDATA ?? '',
        cache: new ClaimCache(cacheFile, () => Date.now()),
        now: () => Date.now(),
      })
      expect(await reloaded.scan(candidates)).toEqual({ sessions: {}, counts: { s1: { files: 0, outsideAidocs: 0 } } })
      expect((await reloaded.claims('s1'))?.touched).toEqual([])
      expect((await reloaded.claims('s1'))?.uncertain).toEqual([])
      await reloaded.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('ignores edits from before claimsSince on a session converted from a worktree', async () => {
    const { root, wc, transcripts } = await fixture('tracker-claims-since')
    try {
      const base = Date.now()
      const switchAt = base + 15_000
      const transcript = join(transcripts, 'native-1.jsonl')
      writeFileSync(transcript, `${prompt('work')}\n${edit('e-old', join(wc, 'a.txt'), 10_000)}\n`)
      writeFileSync(join(wc, 'a.txt'), 'changed before switch\n')
      writeFileSync(join(wc, 'b.txt'), 'changed after switch\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      const converted = { ...candidate('s1', 'native-1', wc), claimsSince: switchAt }
      expect(await tracker.scan([converted])).toEqual({ sessions: {}, counts: { s1: { files: 0, outsideAidocs: 0 } } })
      appendFileSync(transcript, `${edit('e-new', join(wc, 'b.txt'), 20_000)}\n`)
      expect(await tracker.scan([converted])).toEqual({
        sessions: { s1: { files: 1, sample: ['b.txt'] } },
        counts: { s1: { files: 1, outsideAidocs: 1 } },
      })
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('splits .aidocs/ claims from outsideAidocs, omits non-SVN sessions, and clears to zero after commit', async () => {
    const { root, wc, transcripts, run } = await fixture('tracker-aidocs')
    try {
      const outsideDir = join(root, 'plain-dir')
      mkdirSync(outsideDir)
      mkdirSync(join(wc, '.aidocs', 'plans'), { recursive: true })
      mkdirSync(join(wc, '.aidocs-other'), { recursive: true })
      mkdirSync(join(wc, 'src'), { recursive: true })
      const planFile = join(wc, '.aidocs', 'plans', 'x.md')
      const aidocsFile = join(wc, '.aidocs', 'x.md')
      const siblingFile = join(wc, '.aidocs-other', 'y.md')
      const codeFile = join(wc, 'src', 'a.ts')
      writeFileSync(planFile, '# Plan\n')
      writeFileSync(aidocsFile, '# Note\n')
      writeFileSync(siblingFile, '# Sibling\n')
      writeFileSync(codeFile, 'export const a = 1\n')

      writeFileSync(join(transcripts, 'native-plan.jsonl'), `${prompt('plan')}\n${edit('p1', planFile)}\n`)
      writeFileSync(join(transcripts, 'native-mixed.jsonl'), `${prompt('code')}\n${edit('m1', aidocsFile)}\n${edit('m2', codeFile, 1_000)}\n`)
      writeFileSync(join(transcripts, 'native-sibling.jsonl'), `${prompt('sibling')}\n${edit('s1', siblingFile)}\n`)
      writeFileSync(join(transcripts, 'native-plain.jsonl'), `${prompt('outside')}\n`)

      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      const candidates = [
        candidate('plan', 'native-plan', wc),
        candidate('mixed', 'native-mixed', wc),
        candidate('sibling', 'native-sibling', wc),
        candidate('outside', 'native-plain', outsideDir),
      ]
      const before = await tracker.scan(candidates)
      expect(before.counts).toEqual({
        plan: { files: 1, outsideAidocs: 0 },
        mixed: { files: 2, outsideAidocs: 1 },
        sibling: { files: 1, outsideAidocs: 1 },
      })
      expect(Object.hasOwn(before.counts, 'outside')).toBe(false)

      await run(wc, ['add', '.aidocs', '.aidocs-other', 'src'])
      await run(wc, ['commit', '-m', 'Commit all'])
      const after = await tracker.scan(candidates)
      expect(after.sessions).toEqual({})
      expect(after.counts).toEqual({
        plan: { files: 0, outsideAidocs: 0 },
        mixed: { files: 0, outsideAidocs: 0 },
        sibling: { files: 0, outsideAidocs: 0 },
      })
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('omits counts when undecided without a prior dirty entry, and keeps prior dirty counts on WC_LOCK', async () => {
    const { root, wc, transcripts } = await fixture('tracker-undecided')
    try {
      const fileA = join(wc, 'a.txt')
      const fileB = join(wc, 'b.txt')
      const t1 = join(transcripts, 'native-1.jsonl')
      const t2 = join(transcripts, 'native-2.jsonl')
      writeFileSync(t1, `${prompt('edit a')}\n${edit('e1', fileA)}\n`)
      writeFileSync(t2, `${prompt('idle')}\n`)
      writeFileSync(fileA, 'changed a\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      const candidates = [candidate('s1', 'native-1', wc), candidate('s2', 'native-2', wc)]

      const writer = new DatabaseSync(join(wc, '.svn', 'wc.db'))
      try {
        // Lock before first scan: s1 has an undecided open claim (omitted), s2 has no open claims (clean).
        writer.exec("INSERT INTO WC_LOCK (wc_id, local_dir_relpath, locked_levels) VALUES (1, '', -1)")
        const first = await tracker.scan(candidates)
        expect(first.sessions).toEqual({})
        expect(first.counts).toEqual({ s2: { files: 0, outsideAidocs: 0 } })

        // Unlock: both decide.
        writer.exec('DELETE FROM WC_LOCK')
        const decided = await tracker.scan(candidates)
        expect(decided.counts).toEqual({
          s1: { files: 1, outsideAidocs: 1 },
          s2: { files: 0, outsideAidocs: 0 },
        })

        // s2 edits b.txt while locked: s1 keeps its prior dirty count, s2 drops to omitted (never falsely clean).
        appendFileSync(t2, `${edit('e2', fileB, 1_000)}\n`)
        writeFileSync(fileB, 'changed b\n')
        writer.exec("INSERT INTO WC_LOCK (wc_id, local_dir_relpath, locked_levels) VALUES (1, '', -1)")
        const lockedAgain = await tracker.scan(candidates)
        expect(lockedAgain.counts).toEqual({ s1: { files: 1, outsideAidocs: 1 } })
        writer.exec('DELETE FROM WC_LOCK')
      } finally { writer.close() }
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })

  it('splits tool and shell claims in claims() and ignores sibling-subtree files observed in status (#144)', async () => {
    const { root, wc, transcripts } = await fixture('tracker-uncertain')
    try {
      const fileA = join(wc, 'a.txt')
      const fileB = join(wc, 'b.txt')
      const foreignPlan = join(wc, '.aidocs', 'plans', '2026-12-14-017e-plan.md')
      mkdirSync(join(wc, '.aidocs', 'plans'), { recursive: true })
      const now = Date.now()
      writeFileSync(fileA, 'tool edit\n')
      writeFileSync(fileB, 'shell edit\n')
      writeFileSync(foreignPlan, '# Foreign plan\n')
      const shellCmd = `sed -i s/b/B/ "${fileB.replace(/\\/g, '/')}" && echo ok > "${wc.replace(/\\/g, '/')}/.aidocs/temp/run/build.log"`
      const transcript = join(transcripts, 'native-1.jsonl')
      writeFileSync(transcript, [
        prompt('work'),
        edit('e1', fileA, 0),
        JSON.stringify({ type: 'assistant', timestamp: new Date(now - 1_000).toISOString(), message: { content: [
          { type: 'tool_use', id: 'sh1', name: 'Bash', input: { command: shellCmd } }] } }),
        JSON.stringify({ type: 'user', timestamp: new Date(now + 2_000).toISOString(), message: { content: [
          { type: 'tool_result', tool_use_id: 'sh1', content: 'UNSELECTED: .aidocs/plans/2026-12-14-017e-plan.md' }] } }),
      ].join('\n') + '\n')
      const { tracker, cache } = trackerOf(root, transcriptsOf(transcripts))
      const candidates = [candidate('s1', 'native-1', wc)]
      await tracker.scan(candidates)
      tracker.observeStatus(wc, [{ absolutePath: foreignPlan, nodeKind: 'file' }])
      const result = await tracker.claims('s1')
      expect(result?.touched).toEqual([fileA])
      expect(result?.uncertain).toEqual([fileB])
      await cache.flush()
    } finally { await fsPromises.rm(root, { recursive: true, force: true }) }
  })
})
