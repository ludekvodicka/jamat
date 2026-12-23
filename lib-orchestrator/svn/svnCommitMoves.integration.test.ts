import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'

import { SvnCommitManager } from './svnCommitManager'
import { SvnInvoker } from './svnInvoker'
import { SvnTestRepository } from './fixtures/svnTestRepository'

describe.skipIf(SvnTestRepository.missing !== null)(SvnTestRepository.titled('real SVN commit of a moved directory', SvnTestRepository.missing), () => {
  afterAll(() => SvnTestRepository.removeAll())

  async function moved(name: string) {
    const root = await SvnTestRepository.root(name), svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]): Promise<string> => {
      const result = await svn.run(cwd, args)
      expect(result.code, result.stderr).toBe(0)
      return result.stdout
    }
    const repo = join(root, 'repo'), wc = join(root, 'wc')
    await SvnTestRepository.create(repo)
    await run(root, ['checkout', pathToFileURL(repo).href, wc])
    await mkdir(join(wc, 'docs', 'completed', 'plans'), { recursive: true })
    await writeFile(join(wc, 'docs', 'completed', 'plans', 'a.md'), 'a\n')
    await writeFile(join(wc, 'docs', 'completed', 'plans', 'b.md'), 'b\n')
    await run(wc, ['add', 'docs'])
    await run(wc, ['commit', '-m', 'base'])
    await mkdir(join(wc, '.aidocs'))
    await run(wc, ['add', '.aidocs'])
    await run(wc, ['move', 'docs/completed', '.aidocs/completed'])
    await writeFile(join(wc, '.aidocs', 'completed', 'plans', 'a.md'), 'a edited\n')
    return { wc, run }
  }

  // Mirabia 2026-12-21: the review named the edited file, took the moved directory in as its new
  // parent, never listed the source, and every commit stopped on the missing side of the move.
  it('commits a moved directory whose source the selection does not name', async () => {
    const { wc, run } = await moved('dir-move')
    const manager = new SvnCommitManager(new SvnInvoker())
    const message = join(wc, '..', 'message.txt')
    await writeFile(message, 'move\n')
    const result = await manager.commit(wc, [
      { absolutePath: join(wc, '.aidocs'), nodeKind: 'directory', status: 'added' },
      { absolutePath: join(wc, '.aidocs', 'completed'), nodeKind: 'directory', status: 'added' },
      { absolutePath: join(wc, '.aidocs', 'completed', 'plans', 'a.md'), nodeKind: 'file', status: 'modified' },
    ], message)
    expect(result).toMatchObject({ ok: true, value: { revision: '2' } })
    expect(result.ok && result.value.committedPaths).toContain(join(wc, 'docs', 'completed'))
    expect((await run(wc, ['status', '--', '.'])).trim()).toBe('')
    const log = await run(wc, ['log', '--xml', '--verbose', '-r', '2', '--', pathToFileURL(join(wc, '..', 'repo')).href])
    expect(log).toContain('copyfrom-path="/docs/completed"')
    expect(log).toMatch(/action="D"[^>]*>\/docs\/completed</)
    expect(await readFile(join(wc, '.aidocs', 'completed', 'plans', 'b.md'), 'utf8')).toBe('b\n')
  }, 150_000)

  it('still names a missing destination when only the moved-away source is selected', async () => {
    const { wc } = await moved('source-only')
    const prepared = await new SvnCommitManager(new SvnInvoker()).prepare(wc, [
      { absolutePath: join(wc, 'docs', 'completed'), nodeKind: 'directory', status: 'deleted' },
    ])
    expect(prepared).toMatchObject({ ok: false, code: 'refused', detail: expect.stringContaining('select .aidocs/completed as well') })
  }, 150_000)
})
