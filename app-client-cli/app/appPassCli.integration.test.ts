import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

describe('offline pass CLI entry', () => {
  it('stores without a controller and rejects unsafe passes and invalid event flags before discovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'offline-pass-'))
    const id = randomUUID()
    const directory = join(root, 'orchestrator', randomUUID(), 'development', 'snapins', 'test', 'passes', id)
    const brief = { schema: 1, attemptId: id, kind: 'test', mode: 'wc', projectDirectory: root,
      priorAttemptId: null, work: { kind: 'fixture' } }
    const run = async (...args: string[]) => {
      try {
        const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'start.ts', 'snapins', 'pass', ...args], {
          cwd: resolve('.'), env: { ...process.env, JAMAT_V3_LOCAL_STATE_DIR: root, JAMAT_V3_CONFIG_DIR: join(root, 'missing-config') },
        })
        return { code: 0, value: JSON.parse(result.stdout) }
      } catch (error) {
        const result = error as { code: number; stdout: string }
        return { code: result.code, value: JSON.parse(result.stdout) }
      }
    }
    try {
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'brief.json'), JSON.stringify(brief))
      const note = join(root, 'note.md')
      await writeFile(note, 'hello')
      expect(await run('event', '--pass', directory, '--kind', 'note', '--note-file', note))
        .toEqual({ code: 0, value: { ok: true, value: { stored: 1, delivered: false } } })
      expect(await readdir(join(directory, 'inbox'))).toEqual(['000001.json'])
      expect((await run('brief', '--pass', directory)).value).toEqual({ ok: true, value: brief })
      expect((await run('event', '--pass', directory, '--kind', 'done', '--outcome', 'ready')).code).toBe(2)
      await writeFile(note, 'x'.repeat(70 * 1024))
      expect((await run('event', '--pass', directory, '--kind', 'done', '--outcome', 'ready', '--detail-file', note)).code).toBe(2)
      expect((await run('event', '--pass', directory, '--kind', 'working', '--kind', 'working')).code).toBe(2)
      expect((await run('event', '--pass', root, '--kind', 'working')).code).toBe(3)
      await writeFile(join(directory, 'brief.json'), JSON.stringify({ ...brief, attemptId: randomUUID() }))
      expect((await run('event', '--pass', directory, '--kind', 'working')).code).toBe(3)
      const outside = join(root, 'outside')
      const redirected = join(directory, '..', randomUUID())
      await mkdir(outside)
      await symlink(outside, redirected, 'junction')
      expect((await run('event', '--pass', redirected, '--kind', 'working')).code).toBe(3)
      expect(await readdir(outside)).toEqual([])
      expect(await readdir(join(directory, 'inbox'))).toEqual(['000001.json'])
    } finally { await rm(root, { recursive: true, force: true }) }
  }, 30_000)
})
