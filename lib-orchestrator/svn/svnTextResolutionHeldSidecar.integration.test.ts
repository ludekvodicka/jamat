import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { SvnConflictResolutions } from './svnConflictResolutions'
import { WindowsFileHolder } from '../shared/fixtures/windowsFileHolder'
import { SvnTestRepository } from './fixtures/svnTestRepository'
import { SvnTextResolutionFixture } from './fixtures/svnTextResolutionFixture'

const skipped = SvnTextResolutionFixture.skippedConst

describe.skipIf(skipped !== null)(SvnTestRepository.titled('real SVN text recovery on Windows', skipped), () => {
  afterAll(() => SvnTestRepository.removeAll())

  it('says in words that a held sidecar stopped the resolve and left the working copy locked, also on a retry, and settles once it is closed (UA1-J06-1)', async () => {
    const fixture = await SvnTextResolutionFixture.conflicted('native-held-sidecar', { 'a.txt': { base: 'base\n', local: 'local\n', incoming: 'incoming\n' } })
    const resolutions = new SvnConflictResolutions({ svn: fixture.svn, markersIn: async () => [], now: Date.now })
    const savedDir = join(fixture.root, 'saved')
    const resumed = { ...SvnTextResolutionFixture.input(fixture.wc, savedDir, 'a.txt', 'keep-mine'), journal: { option: 'keep-mine' as const, done: 1 } }
    const release = await WindowsFileHolder.hold(join(fixture.wc, 'a.txt.r2'))
    let interrupted, retried
    try {
      interrupted = await resolutions.apply(SvnTextResolutionFixture.input(fixture.wc, savedDir, 'a.txt', 'keep-mine'))
      retried = await resolutions.apply(resumed)
    } finally { await release() }
    expect(interrupted).toEqual({ ok: false, code: 'locked', detail: 'a.txt.r2 is open in another program, so SVN could not finish settling a.txt and the working copy stays locked. '
      + 'Close that program, then choose the option again or press Check conflicts; Jamat finishes its own SVN step first.' })
    expect(retried).toEqual({ ok: false, code: 'locked', detail: `a.txt.r2 is open in another program, so Jamat could not finish its own interrupted SVN step and the working copy ${fixture.wc} `
      + 'stays locked. Close that program, then choose the option again or press Check conflicts. Your working files were left as they are.' })
    expect(await readFile(join(fixture.wc, 'a.txt'), 'utf8')).toBe('local\n')
    expect(await resolutions.apply(resumed)).toEqual({ ok: true, value: undefined })
    expect(await readFile(join(fixture.wc, 'a.txt'), 'utf8')).toBe('local\n')
    const status = await fixture.run(fixture.wc, ['status', '--xml'])
    expect(status).not.toContain('item="conflicted"')
    expect(status).not.toContain('wc-locked="true"')
  }, 150_000)
})
