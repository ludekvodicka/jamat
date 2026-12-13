import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect } from 'vitest'
import { SvnInvoker } from '../svnInvoker'
import { SvnTestRepository } from './svnTestRepository'

export class SvnTextResolutionFixture {
  static readonly skippedConst = process.platform === 'win32'
    ? SvnTestRepository.missing
    : 'Windows only: it holds files open through PowerShell and reads Windows sharing refusals'

  /** A repository and a working copy whose update left each file conflicted: base, then local in `wc`, incoming committed from `main`. */
  static async conflicted(name: string, files: Record<string, { base: string | Buffer; local: string | Buffer; incoming: string | Buffer; mime?: string }>) {
    const root = await SvnTestRepository.root(name), svn = new SvnInvoker()
    const run = async (cwd: string, args: string[]) => {
      const result = await svn.run(cwd, args)
      expect(result.code, result.stderr).toBe(0)
      return result.stdout
    }
    const repo = join(root, 'repo'), main = join(root, 'main'), wc = join(root, 'wc'), message = join(root, 'message.txt')
    await SvnTestRepository.create(repo)
    await writeFile(message, `[Fixture] Native ${name}`)
    await run(root, ['checkout', pathToFileURL(repo).href, main])
    for (const [path, file] of Object.entries(files)) {
      await writeFile(join(main, path), file.base)
      await run(main, ['add', path])
      if (file.mime !== undefined) await run(main, ['propset', 'svn:mime-type', file.mime, path])
    }
    await run(main, ['commit', '--file', message])
    await run(root, ['checkout', pathToFileURL(repo).href, wc])
    for (const [path, file] of Object.entries(files)) {
      await writeFile(join(wc, path), file.local)
      await writeFile(join(main, path), file.incoming)
    }
    await run(main, ['commit', '--file', message])
    await run(wc, ['update', '--accept', 'postpone'])
    return { root, repo, main, wc, svn, run, message }
  }

  static input(root: string, savedDir: string, path: string, option: 'take-incoming' | 'keep-mine') {
    return { root, savedDir, path, kind: 'text' as const, option, journal: null, onStep: async () => {} }
  }
}
