import { existsSync } from 'node:fs'
import { chmod, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { CommandRunner } from '../shared/commandInvoker.types'
import { SvnTextResolution } from './svnTextResolution'
import { SvnConflictResolutions } from './svnConflictResolutions'
import { WindowsFileHolder } from '../shared/fixtures/windowsFileHolder'
import { SvnTestRepository } from './fixtures/svnTestRepository'
import { SvnTextResolutionFixture } from './fixtures/svnTextResolutionFixture'

const skipped = SvnTextResolutionFixture.skippedConst

describe.skipIf(skipped !== null)(SvnTestRepository.titled('real SVN text recovery on Windows', skipped), () => {
  afterAll(() => SvnTestRepository.removeAll())

  it('settles a binary conflict, which has no .mine sidecar, with either side', async () => {
    const binary = (text: string) => Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(text)])
    const fixture = await SvnTextResolutionFixture.conflicted('native-binary', {
      'b.bin': { base: binary('base'), local: binary('local b'), incoming: binary('incoming b'), mime: 'application/octet-stream' },
      'c.bin': { base: binary('base'), local: binary('local c'), incoming: binary('incoming c'), mime: 'application/octet-stream' },
    })
    expect(existsSync(join(fixture.wc, 'b.bin.mine'))).toBe(false)
    const resolutions = new SvnConflictResolutions({ svn: fixture.svn, markersIn: async () => [], now: Date.now })
    expect(await resolutions.apply(SvnTextResolutionFixture.input(fixture.wc, join(fixture.root, 'saved', 'b'), 'b.bin', 'take-incoming'))).toEqual({ ok: true, value: undefined })
    expect(await resolutions.apply(SvnTextResolutionFixture.input(fixture.wc, join(fixture.root, 'saved', 'c'), 'c.bin', 'keep-mine'))).toEqual({ ok: true, value: undefined })
    expect(await readFile(join(fixture.wc, 'b.bin'))).toEqual(binary('incoming b'))
    expect(await readFile(join(fixture.wc, 'c.bin'))).toEqual(binary('local c'))
    expect(await fixture.run(fixture.wc, ['status', '--xml'])).not.toContain('item="conflicted"')
  }, 150_000)

  it('keeps the saved sides of each path apart in one saved folder, installs a side over a missing working file and names a read-only one', async () => {
    const fixture = await SvnTextResolutionFixture.conflicted('native-sides', {
      'a.txt': { base: 'base\n', local: 'local a\n', incoming: 'incoming a\n' },
      'b.txt': { base: 'base\n', local: 'local b\n', incoming: 'incoming b\n' },
      'r.txt': { base: 'base\n', local: 'local r\n', incoming: 'incoming r\n' },
    })
    const text = new SvnTextResolution(fixture.svn), savedDir = join(fixture.root, 'saved')
    await rm(join(fixture.wc, 'b.txt'))
    for (const path of ['a.txt', 'b.txt']) await text.choose(SvnTextResolutionFixture.input(fixture.wc, savedDir, path, 'take-incoming'), 'theirs')
    expect(await readFile(join(fixture.wc, 'a.txt'), 'utf8')).toBe('incoming a\n')
    expect(await readFile(join(fixture.wc, 'b.txt'), 'utf8')).toBe('incoming b\n')
    await chmod(join(fixture.wc, 'r.txt'), 0o444)
    await expect(text.choose(SvnTextResolutionFixture.input(fixture.wc, savedDir, 'r.txt', 'take-incoming'), 'theirs')).rejects.toThrow(/^r\.txt is read-only/)
    expect((await readdir(fixture.wc)).filter((entry) => entry.includes('.jamat-'))).toEqual([])
  }, 150_000)

  it('names a working file held open for reading as open in another program when Windows refuses to replace it, and installs the side once it is closed (UA1-J06-4)', async () => {
    const fixture = await SvnTextResolutionFixture.conflicted('native-held-read', { 'a.txt': { base: 'base\n', local: 'local\n', incoming: 'incoming\n' } })
    const resolutions = new SvnConflictResolutions({ svn: fixture.svn, markersIn: async () => [], now: Date.now })
    const savedDir = join(fixture.root, 'saved')
    const before = await readFile(join(fixture.wc, 'a.txt'))
    const release = await WindowsFileHolder.hold(join(fixture.wc, 'a.txt'))
    let refused
    try { refused = await resolutions.apply(SvnTextResolutionFixture.input(fixture.wc, savedDir, 'a.txt', 'take-incoming')) } finally { await release() }
    expect(refused).toEqual({ ok: false, code: 'locked', detail: 'a.txt is open in another program; close it and choose the option again' })
    expect(await readFile(join(fixture.wc, 'a.txt'))).toEqual(before)
    expect(await resolutions.apply({ ...SvnTextResolutionFixture.input(fixture.wc, savedDir, 'a.txt', 'take-incoming'), journal: { option: 'take-incoming', done: 1 } })).toEqual({ ok: true, value: undefined })
    expect(await readFile(join(fixture.wc, 'a.txt'), 'utf8')).toBe('incoming\n')
  }, 150_000)

  it('never fingerprints the lock of a live foreign SVN operation that took the working copy just before resolve', async () => {
    const fixture = await SvnTextResolutionFixture.conflicted('native-live', { 'a.txt': { base: 'base\n', local: 'local\n', incoming: 'incoming\n' } })
    await writeFile(join(fixture.repo, 'hooks', 'pre-commit.bat'), '@echo off\r\nping -n 9 127.0.0.1 >nul\r\nexit 0\r\n')
    await writeFile(join(fixture.wc, 'o.txt'), 'foreign commit\n')
    await fixture.run(fixture.wc, ['add', 'o.txt'])
    let foreign: Promise<{ code: number | null }> | null = null
    const locked = async () => (await fixture.svn.run(fixture.wc, ['status', '--xml', '--depth', 'empty'])).stdout.includes('wc-locked="true"')
    const racing: CommandRunner = { run: async (cwd, args, options) => {
      if (args[0] === 'resolve' && foreign === null) {
        foreign = fixture.svn.run(fixture.wc, ['commit', '--file', fixture.message, '--', 'o.txt'])
        for (let attempt = 0; attempt < 100 && !await locked(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100))
        expect(await locked()).toBe(true)
      }
      return fixture.svn.run(cwd, args, options)
    } }
    const text = new SvnTextResolution(racing), savedDir = join(fixture.root, 'saved')
    await text.choose(SvnTextResolutionFixture.input(fixture.wc, savedDir, 'a.txt', 'take-incoming'), 'theirs')
    expect((await text.resolve(fixture.wc, 'a.txt')).ok).toBe(false)
    expect(JSON.parse(await readFile(join(fixture.wc, '.svn', 'jamat-text-resolution.json'), 'utf8'))).toEqual({ version: 1, database: null })
    const resolutions = new SvnConflictResolutions({ svn: fixture.svn, markersIn: async () => [], now: Date.now })
    expect(await resolutions.recoverLocked(fixture.wc, savedDir)).toMatchObject({ ok: false, code: 'locked' })
    expect(await locked()).toBe(true)
    expect((await foreign!).code).toBe(0)
  }, 150_000)
})
