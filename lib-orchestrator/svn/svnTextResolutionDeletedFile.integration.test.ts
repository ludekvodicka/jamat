import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { SvnTextResolution } from './svnTextResolution'
import { SvnConflictResolutions } from './svnConflictResolutions'
import { WindowsFileHolder } from '../shared/fixtures/windowsFileHolder'
import { SvnTestRepository } from './fixtures/svnTestRepository'
import { SvnTextResolutionFixture } from './fixtures/svnTextResolutionFixture'

const skipped = SvnTextResolutionFixture.skippedConst

describe.skipIf(skipped !== null)(SvnTestRepository.titled('real SVN text recovery on Windows', skipped), () => {
  afterAll(() => SvnTestRepository.removeAll())

  it('names a working file deleted under its own pending installation instead of asking to release holders', async () => {
    const fixture = await SvnTextResolutionFixture.conflicted('native-gone', { 'a.txt': { base: 'base\n', local: 'local\n', incoming: 'incoming\n' } })
    const text = new SvnTextResolution(fixture.svn), savedDir = join(fixture.root, 'saved')
    await text.choose(SvnTextResolutionFixture.input(fixture.wc, savedDir, 'a.txt', 'take-incoming'), 'theirs')
    const release = await WindowsFileHolder.hold(join(fixture.wc, 'a.txt'))
    try { expect((await text.resolve(fixture.wc, 'a.txt')).ok).toBe(false) } finally { await release() }
    await rm(join(fixture.wc, 'a.txt'))
    const resolutions = new SvnConflictResolutions({ svn: fixture.svn, markersIn: async () => [], now: Date.now })
    const refused = await resolutions.recoverLocked(fixture.wc, savedDir)
    expect(refused).toMatchObject({ ok: false, code: 'locked' })
    expect(!refused.ok && refused.detail).toMatch(/^The working file a\.txt is missing/)
    await writeFile(join(fixture.wc, 'a.txt'), 'put back by the person\n')
    expect(await resolutions.recoverLocked(fixture.wc, savedDir)).toEqual({ ok: true, value: undefined })
    expect(await readFile(join(fixture.wc, 'a.txt'), 'utf8')).toBe('put back by the person\n')
  }, 150_000)
})
