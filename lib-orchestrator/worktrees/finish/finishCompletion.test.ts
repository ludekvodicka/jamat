import { describe, expect, it } from 'vitest'

import { FinishCompletion } from './finishCompletion'

const revision = (repository: string, value: number, label: 'receipt' | 'base-proof' | 'inferred' = 'receipt') => ({ repository, revision: value, label })

describe('FinishCompletion.spentOf', () => {
  it('names each reviewed root once with the revisions its own repository received', () => {
    const action = { root: 'C:/wt', roots: [
      { path: 'C:/wt', bounds: { repository: 'http://svn/apps' } },
      { path: 'C:/wt/shared', bounds: { repository: 'http://svn/shared' } },
      { path: 'C:/wt/docs' },
    ] }
    expect(FinishCompletion.spentOf(action, [revision('http://svn/apps', 1235), revision('http://svn/shared', 77),
      revision('http://svn/apps', 1235, 'base-proof')])).toEqual([
      { scopeRoot: 'C:/wt', revisions: ['1235'] },
      { scopeRoot: 'C:/wt/shared', revisions: ['77'] },
      { scopeRoot: 'C:/wt/docs', revisions: [] },
    ])
  })

  it('gives the worktree root every revision when the action has no roots', () => {
    expect(FinishCompletion.spentOf({ root: 'C:/wt' }, [revision('http://svn/apps', 9), revision('http://svn/other', 10)]))
      .toEqual([{ scopeRoot: 'C:/wt', revisions: ['9', '10'] }])
  })
})
