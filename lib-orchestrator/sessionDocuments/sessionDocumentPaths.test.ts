import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { SessionDocumentPaths } from './sessionDocumentPaths'

describe('lib-orchestrator/sessionDocuments/sessionDocumentPaths', () => {
  it('places .aidocs folders, archived ones and docs folders', () => {
    expect(SessionDocumentPaths.placeOf('Q:/p/.aidocs/plans/2026-12-09-x.md')).toEqual({ area: 'aidocs', folder: 'plans', completed: false })
    expect(SessionDocumentPaths.placeOf('Q:\\p\\.aidocs\\completed\\plans\\a.md')).toEqual({ area: 'aidocs', folder: 'plans', completed: true })
    expect(SessionDocumentPaths.placeOf('/p/.aidocs/mockups/a.mdext')).toEqual({ area: 'aidocs', folder: 'mockups', completed: false })
    expect(SessionDocumentPaths.placeOf('/p/.aidocs/notes.md')).toEqual({ area: 'aidocs', folder: '.aidocs', completed: false })
    expect(SessionDocumentPaths.placeOf('/p/docs/architecture/a.md')).toEqual({ area: 'docs', folder: 'docs/architecture', completed: false })
    expect(SessionDocumentPaths.placeOf('/p/docs/a.md')).toEqual({ area: 'docs', folder: 'docs', completed: false })
  })

  it('takes no temp output, screenshots, other extensions or dependency docs', () => {
    expect(SessionDocumentPaths.placeOf('/p/.tmp/2026-12-09-x/log.md')).toBeNull()
    expect(SessionDocumentPaths.placeOf('/p/.aidocs/temp/2026-12-09-x/log.md')).toBeNull()
    expect(SessionDocumentPaths.placeOf('/p/.aidocs/screenshots/a.md')).toBeNull()
    expect(SessionDocumentPaths.placeOf('/p/.aidocs/todolist.jsonl')).toBeNull()
    expect(SessionDocumentPaths.placeOf('/p/docs/a.ts')).toBeNull()
    expect(SessionDocumentPaths.placeOf('/p/node_modules/x/docs/a.md')).toBeNull()
    expect(SessionDocumentPaths.placeOf('/p/mydocs/a.md')).toBeNull()
  })

  it('finds document names in prompts and shell commands, without globs or option prefixes', () => {
    expect(SessionDocumentPaths.namesIn('/pp:work .aidocs/plans/2026-12-09-x.md U3')).toEqual(['.aidocs/plans/2026-12-09-x.md'])
    expect(SessionDocumentPaths.namesIn('svn move .aidocs/plans/a.md .aidocs/completed/plans/a.md'))
      .toEqual(['.aidocs/plans/a.md', '.aidocs/completed/plans/a.md'])
    expect(SessionDocumentPaths.namesIn('cat "Q:\\p\\docs\\architecture\\a.md" --plan=.aidocs/plans/b.md'))
      .toEqual(['Q:\\p\\docs\\architecture\\a.md', '.aidocs/plans/b.md'])
    expect(SessionDocumentPaths.namesIn('see `.aidocs/research/r.md:12` and (docs/x.mdext)')).toEqual(['.aidocs/research/r.md', 'docs/x.mdext'])
    expect(SessionDocumentPaths.namesIn('grep -l x .aidocs/plans/*.md')).toEqual([])
  })

  it('reads names against the session directory and Git Bash drive paths as drives', () => {
    expect(SessionDocumentPaths.absoluteOf('.aidocs/plans/a.md', resolve('/work/p'))).toBe(resolve('/work/p/.aidocs/plans/a.md'))
    expect(SessionDocumentPaths.absoluteOf('/d/Work/p/docs/a.md', 'C:/x', 'win32')).toBe(resolve('D:/Work/p/docs/a.md'))
    expect(SessionDocumentPaths.absoluteOf('~/notes/docs/a.md', '/work')).toBeNull()
    expect(SessionDocumentPaths.absoluteOf('https://host/docs/a.md', '/work')).toBeNull()
  })

  it('names the archived place of an .aidocs document', () => {
    expect(SessionDocumentPaths.archivedOf(resolve('/p/.aidocs/plans/sub/a.md'))).toBe(resolve('/p/.aidocs/completed/plans/sub/a.md'))
    expect(SessionDocumentPaths.archivedOf(resolve('/p/.aidocs/completed/plans/a.md'))).toBeNull()
    expect(SessionDocumentPaths.archivedOf(resolve('/p/docs/a.md'))).toBeNull()
  })

  it('labels a document relative to the first root that holds it', () => {
    const project = resolve('/work/p')
    expect(SessionDocumentPaths.labelOf(resolve('/work/p/.aidocs/plans/a.md'), [project])).toBe('.aidocs/plans/a.md')
    expect(SessionDocumentPaths.labelOf(resolve('/other/docs/a.md'), [project])).toBe(resolve('/other/docs/a.md').replace(/\\/g, '/'))
  })
})
