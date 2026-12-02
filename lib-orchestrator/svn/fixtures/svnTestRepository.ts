import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CommandInvoker } from '../../shared/commandInvoker'

/**
 * Where the real-SVN unit tests keep their repositories and working copies: below `tmpdir()`, which a
 * test run redirects to `AX_TEST_TMPDIR` (docs/architecture/test-tmpdir.md), never a fixed root of one
 * PC. They skip only where `svn` or `svnadmin` is not on PATH.
 */
export class SvnTestRepository {
  /** Why the real-SVN tests cannot run here, or null when both tools answer. */
  static readonly missing: string | null = SvnTestRepository.missingTool()

  private static readonly roots: string[] = []

  /** The suite title, with the reason appended when the suite skips, so the skip names its cause. */
  static titled(title: string, skipped: string | null): string {
    return skipped === null ? title : `${title} (skipped: ${skipped})`
  }

  /** A new directory for one fixture, removed by `removeAll`. */
  static async root(name: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), `jamat-svn-${name}-`))
    SvnTestRepository.roots.push(root)
    return root
  }

  /** An empty repository at `repo`. */
  static async create(repo: string): Promise<void> {
    const created = await new CommandInvoker().run({ command: 'svnadmin', args: ['create', repo], cwd: join(repo, '..'), env: process.env })
    if (created.code !== 0) throw new Error(`svnadmin create ${repo} failed with ${created.code}: ${created.stderr}`)
  }

  /** Every directory `root` made in this test file. */
  static async removeAll(): Promise<void> {
    for (const root of SvnTestRepository.roots.splice(0))
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }

  private static missingTool(): string | null {
    for (const tool of ['svn', 'svnadmin'])
      if (spawnSync(tool, ['--version', '--quiet'], { windowsHide: true, stdio: 'ignore' }).error !== undefined)
        return `${tool} is not on PATH`
    return null
  }
}
