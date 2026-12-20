import { stat } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'

import { SvnWcDb } from '../svn/svnWcDb'
import { SvnWcStamp } from '../svn/svnWcStamp'

export interface SvnGroupMembers {
  /** Direct child directories present in SVN BASE (`op_depth = 0`, `normal`) or mounted externals. */
  committed: ReadonlySet<string>
  /** Direct child directories added locally in SVN (`op_depth > 0`, absent from BASE). */
  addedOnly: ReadonlySet<string>
}

/** The path answers this member gives, in one place so the detectors cannot drift apart on them. */
export class SetupPaths {
  /** A directory carrying a manifest's name is not a manifest, so the file test is what decides. */
  static async isFile(path: string): Promise<boolean> {
    try { return (await stat(path)).isFile() }
    catch { return false }
  }

  /**
   * Repository-relative and forward-slashed, `''` for the root itself: `node:path` joins either
   * separator on win32, and one spelling keeps a stored step comparable to the one that produced it.
   *
   * **Null when the path is not inside the repository at all**, which is the invariant `SetupStep.cwd`
   * claims and this is where it is claimed. A bare `relative()` answers `../..` for a project that
   * sits outside the repository its worktree was cut from, and a step carrying that would be joined
   * onto the worktree and run in somebody's real checkout. The lifecycle checks the same thing again
   * on its way to the Host, and that check is a cheap assertion rather than the guard.
   */
  static relativeOf(repositoryRoot: string, path: string): string | null {
    const answer = relative(repositoryRoot, path).replace(/\\/g, '/')
    if (answer === '..' || answer.startsWith('../') || isAbsolute(answer)) return null
    return answer
  }

  /**
   * Classifies direct child directories of an SVN product group against `.svn/wc.db` so an
   * unpublished `svn add`ed main-copy member is omitted from worktree setup (WS-CRT-07 / #41).
   * Returns null outside an SVN working copy, when `groupRoot` itself is not in BASE, or on DB read error.
   */
  static async svnGroupMembersOf(groupRoot: string, candidates: readonly string[]): Promise<SvnGroupMembers | null> {
    const wcRoot = await SvnWcStamp.rootOf(groupRoot)
    if (wcRoot === null) return null
    const groupRel = SetupPaths.relativeOf(wcRoot, groupRoot)
    if (groupRel === null) return null
    const read = SvnWcDb.read(wcRoot, (db) => {
      if (groupRel !== '') {
        const groupNodes = db.nodes(groupRel)
        const groupInBase = groupNodes.some((node) => node.opDepth === 0 && node.presence === 'normal')
        if (!groupInBase && !db.external(groupRel)) return null
      }
      const committed = new Set<string>()
      const addedOnly = new Set<string>()
      for (const name of candidates) {
        const rel = groupRel === '' ? name : `${groupRel}/${name}`
        const nodes = db.nodes(rel)
        if (nodes.some((node) => node.opDepth === 0 && node.presence === 'normal') || db.external(rel))
          committed.add(name)
        else if (nodes.some((node) => node.opDepth > 0 && node.presence === 'normal'))
          addedOnly.add(name)
      }
      return { committed, addedOnly }
    })
    return read.ok ? read.value : null
  }
}
