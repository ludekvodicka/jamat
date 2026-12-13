import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { SvnInvoker } from './svnInvoker'
import { SvnTextResolution } from './svnTextResolution'
import { SvnConflictResolutions } from './svnConflictResolutions'
import { WindowsFileHolder } from '../shared/fixtures/windowsFileHolder'
import { SvnTestRepository } from './fixtures/svnTestRepository'
import { SvnTextResolutionFixture } from './fixtures/svnTextResolutionFixture'

const skipped = SvnTextResolutionFixture.skippedConst

describe.skipIf(skipped !== null)(SvnTestRepository.titled('real SVN text recovery on Windows', skipped), () => {
  afterAll(() => SvnTestRepository.removeAll())

  it('calls recoverLocked on a real interrupted working queue and refuses an unknown installation queue', async () => {
    const root = await SvnTestRepository.root('native-k8-unit'), svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]) => {
      const result = await svn.run(cwd, args)
      expect(result.code, result.stderr).toBe(0)
      return result.stdout
    }
    const repo = join(root, 'repo'), main = join(root, 'main')
    await SvnTestRepository.create(repo)
    const url = pathToFileURL(repo).href, message = join(root, 'message.txt')
    await writeFile(message, '[Fixture] Native recoverLocked regression')
    await run(root, ['checkout', url, main])
    await writeFile(join(main, 'a.txt'), 'base\n')
    await run(main, ['add', 'a.txt'])
    await run(main, ['commit', '--file', message])
    for (const name of ['owned', 'unknown']) {
      const wc = join(root, name)
      await run(root, ['checkout', url, wc])
      await writeFile(join(wc, 'a.txt'), 'local\n')
    }
    await writeFile(join(main, 'a.txt'), 'incoming\n')
    await run(main, ['commit', '--file', message])
    for (const name of ['owned', 'unknown'] as const) {
      const wc = join(root, name), savedDir = join(root, 'saved', name)
      await mkdir(savedDir, { recursive: true })
      await run(wc, ['update', '--accept', 'postpone'])
      expect(await readFile(join(wc, 'a.txt'), 'utf8')).toContain('<<<<<<<')
      const text = new SvnTextResolution(svn)
      if (name === 'owned') await text.choose(SvnTextResolutionFixture.input(wc, savedDir, 'a.txt', 'keep-mine'), 'mine')
      const release = await WindowsFileHolder.hold(join(wc, name === 'owned' ? 'a.txt.mine' : 'a.txt'))
      try {
        if (name === 'owned') expect((await text.resolve(wc, 'a.txt')).ok).toBe(false)
        else expect((await svn.run(wc, ['resolve', '--accept', 'mine-full', 'a.txt'])).code).not.toBe(0)
      } finally { await release() }
      expect(await run(wc, ['status', '--xml'])).toContain('wc-locked="true"')
      await writeFile(join(wc, 'a.txt'), 'manual merge after interruption\n')
      const resolutions = new SvnConflictResolutions({ svn, markersIn: async () => [], now: Date.now })
      const recovered = await resolutions.recoverLocked(wc, savedDir)
      expect(recovered.ok).toBe(name === 'owned')
      expect(await readFile(join(wc, 'a.txt'), 'utf8')).toBe('manual merge after interruption\n')
      expect((await run(wc, ['status', '--xml'])).includes('wc-locked="true"')).toBe(name === 'unknown')
      if (name === 'unknown') {
        const copies = (await readdir(savedDir)).filter((entry) => entry.startsWith('locked-'))
        expect(copies).toHaveLength(1)
        expect(!recovered.ok && recovered.detail).toContain(join(savedDir, copies[0]))
        expect(!recovered.ok && recovered.detail).toContain('a.txt')
        expect(await readFile(join(savedDir, copies[0], 'a.txt'), 'utf8')).toBe('manual merge after interruption\n')
        expect((await readdir(join(savedDir, copies[0]))).sort()).toEqual(expect.arrayContaining(['a.txt', 'a.txt.mine']))
      }
    }
  }, 150_000)
})
