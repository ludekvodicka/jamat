import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { OpenedPathsStore } from './register/openedPathsStore'

import { TerminalDetector, type TerminalDetectorDeps } from './terminalDetector'
import { TerminalDetectorLimits } from './terminalDetectorLimits'
import type { TerminalMenuCapture } from './terminalDetectorApi.types'

describe('lib-orchestrator/terminalDetector/terminalDetector', () => {
  const created: string[] = []
  let clock = 1_000

  afterEach(() => {
    for (const directory of created.splice(0))
      rmSync(directory, { recursive: true, force: true })
    clock = 1_000
  })

  function workspace(files: readonly string[]): string {
    const root = mkdtempSync(join(tmpdir(), 'jamat-v3-terminal-detector-'))
    created.push(root)
    for (const file of files) {
      const full = join(root, file)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, 'x', 'utf8')
    }
    return root
  }

  function detector(cwd: string | null, overrides: Partial<TerminalDetectorDeps> = {}): TerminalDetector {
    return new TerminalDetector({
      workingContext: (sessionId) => Promise.resolve(cwd === null
        ? { ok: false, code: 'unknown-session', detail: `Session ${sessionId} does not exist` }
        : { ok: true, value: { sessionId, cwd, agent: null, worktree: null } }),
      changedPaths: () => Promise.resolve([]),
      ...overrides,
    }, () => clock)
  }

  function capture(
    token: string | null,
    selection: string | null = null,
    fallbackToken: string | null = null,
  ): TerminalMenuCapture {
    return { token, selection, contextText: token ?? '', fallbackToken }
  }

  it('turns a path under the cursor into a file detection whose id resolves back', async () => {
    const root = workspace(['src/report.md'])
    const target = join(root, 'src', 'report.md')
    const subject = detector(root)

    const result = await subject.detect('s1', capture('src/report.md'))

    expect(result.detections).toHaveLength(1)
    const detection = result.detections[0]
    expect(detection.kind).toBe('file')
    expect('endLine' in detection).toBe(false)
    expect(subject.pathOf(result.requestId, detection.detectionId)).toStrictEqual({ sessionId: 's1', path: target, kind: 'file', line: null, opensExternally: false })
  })

  it('includes endLine on a file detection when the token names a line range', async () => {
    const root = workspace(['instructions/writing-rules.md'])
    const target = join(root, 'instructions', 'writing-rules.md')
    const subject = detector(root)

    const result = await subject.detect('s1', capture(`${target.replace(/\\/g, '/')}:68-74`))

    expect(result.detections).toHaveLength(1)
    const detection = result.detections[0]
    if (detection.kind !== 'file') throw new Error('expected a file detection')
    expect(detection).toEqual(expect.objectContaining({ path: target, line: 68, endLine: 74 }))
    expect(subject.pathOf(result.requestId, detection.detectionId)).toStrictEqual({ sessionId: 's1', path: target, kind: 'file', line: 68, opensExternally: false })
  })

  /**
   * The menu draws one opening row per file and the channel that acts on it asks this same question
   * again, so both readings are taken here: a row that offers the desktop over a file the detector
   * would then refuse is a dead row, and the two answers coming apart is the only way to get one.
   */
  it('says a pdf opens outside, in the detection and in the hit behind it', async () => {
    const root = workspace(['docs/report.pdf', 'docs/report.md'])
    const subject = detector(root)

    const result = await subject.detect('s1', capture('docs/report.pdf'))
    const detection = result.detections[0]

    if (detection.kind !== 'file') throw new Error('expected a file detection')
    expect(detection.opensExternally).toBe(true)
    expect(subject.pathOf(result.requestId, detection.detectionId)?.opensExternally).toBe(true)

    const plain = await subject.detect('s1', capture('docs/report.md'))
    const other = plain.detections[0]
    if (other.kind !== 'file') throw new Error('expected a file detection')
    expect(other.opensExternally).toBe(false)
    expect(subject.pathOf(plain.requestId, other.detectionId)?.opensExternally).toBe(false)
  })

  /** The extension is read however it was printed: a shell prints what the filesystem holds. */
  it('answers for a listed child too, and reads the extension in any case', async () => {
    const root = workspace(['docs/a.md', 'docs/manual.PDF'])
    const subject = detector(root)

    const result = await subject.detect('s1', capture(join(root, 'docs')))
    const detection = result.detections[0]

    if (detection.kind !== 'directory') throw new Error('expected a directory detection')
    expect(detection.children.map((child) => [child.name, child.opensExternally])).toStrictEqual([['a.md', false], ['manual.PDF', true]])
  })

  /** A directory named `notes.pdf` is still a directory, and the desktop is not how one opens. */
  it('never offers the desktop for a directory', async () => {
    const root = workspace(['notes.pdf/a.md'])
    const subject = detector(root)

    const result = await subject.detect('s1', capture(join(root, 'notes.pdf')))
    const detection = result.detections[0]

    expect(detection.kind).toBe('directory')
    expect(subject.pathOf(result.requestId, detection.detectionId)?.opensExternally).toBe(false)
  })

  it('reads a detected directory and gives every child its own id', async () => {
    const root = workspace(['src/a.md', 'src/b.md', 'src/nested/c.md'])
    const subject = detector(root)

    const result = await subject.detect('s1', capture(join(root, 'src')))
    const detection = result.detections[0]

    expect(detection.kind).toBe('directory')
    if (detection.kind !== 'directory') throw new Error('expected a directory detection')
    expect(detection.children.map((child) => child.name)).toStrictEqual(['a.md', 'b.md'])
    expect(detection.childrenTruncated).toBe(false)
    expect(subject.pathOf(result.requestId, detection.children[0].detectionId)).toEqual(expect.objectContaining({ path: join(root, 'src', 'a.md'), kind: 'file' }))
  })

  it('caps the children it lists and says it did', async () => {
    const names = Array.from({ length: TerminalDetectorLimits.directoryChildrenMax + 3 },
      (_, index) => `src/f${index}.md`)
    const root = workspace(names)
    const subject = detector(root)

    const detection = (await subject.detect('s1', capture(join(root, 'src')))).detections[0]

    if (detection.kind !== 'directory') throw new Error('expected a directory detection')
    expect(detection.children).toHaveLength(TerminalDetectorLimits.directoryChildrenMax)
    expect(detection.childrenTruncated).toBe(true)
  })

  it('takes the selection as a second token and does not repeat the same one', async () => {
    const root = workspace(['a.md', 'b.md'])
    const subject = detector(root)

    const both = await subject.detect('s1', capture('a.md', 'b.md'))
    const same = await subject.detect('s1', capture('a.md', 'a.md'))

    expect(both.detections).toHaveLength(2)
    expect(same.detections).toHaveLength(1)
  })

  /*
   * The scan guesses how a source wrapped a path over two rows and hands both readings over: the
   * stitched one and the single-row run it came from. The disk settles it, so a guess that glued
   * two unrelated rows together costs a `stat` instead of the path that was under the pointer.
   */
  it('falls back to the single-row run when the stitched token names nothing', async () => {
    const root = workspace(['src/report.md'])
    const subject = detector(root)

    const result = await subject.detect('s1', capture('src/report.mdsrc/other.md', null, 'src/report.md'))

    expect(result.detections.map((detection) => detection.kind)).toStrictEqual(['file'])
    const found = result.detections[0]
    expect(found.kind === 'file' ? found.path : null).toBe(join(root, 'src', 'report.md'))
  })

  it('carries a :line:col reference into the detection and the hit behind it', async () => {
    const root = workspace(['src/report.md'])
    const subject = detector(root)

    const result = await subject.detect('s1', capture(`${join(root, 'src', 'report.md')}:42:7`))

    expect(result.detections).toHaveLength(1)
    const detection = result.detections[0]
    if (detection.kind !== 'file') throw new Error('expected a file detection')
    expect([detection.path, detection.line, detection.column]).toStrictEqual([join(root, 'src', 'report.md'), 42, 7])
    expect(subject.pathOf(result.requestId, detection.detectionId)?.line).toBe(42)
  })

  it('offers a URL from the surrounding text beside the path detections', async () => {
    const root = workspace(['a.md'])
    const subject = detector(root)

    const result = await subject.detect('s1', {
      token: 'a.md',
      selection: null,
      fallbackToken: null,
      contextText: 'wrote a.md, see https://example.com/why for the reason',
    })

    expect(result.detections.map((detection) => detection.kind)).toStrictEqual(['file', 'url'])
    const url = result.detections[1]
    if (url.kind !== 'url') throw new Error('expected a url detection')
    expect(subject.pathOf(result.requestId, url.detectionId)).toEqual(expect.objectContaining({ path: 'https://example.com/why', kind: 'url' }))
  })

  it('detects nothing at all when the session is unknown and the token is relative', async () => {
    const subject = detector(null)

    expect((await subject.detect('gone', capture('src/report.md'))).detections).toStrictEqual([])
  })

  it('asks the change log with the session working context', async () => {
    const root = workspace(['far/report.md'])
    let seen: unknown = null
    const subject = detector(root, {
      changedPaths: (context) => {
        seen = context
        return Promise.resolve([{ path: join(root, 'far', 'report.md'), nodeKind: 'file' as const }])
      },
    })

    const result = await subject.detect('s1', capture('cut\\report.md'))

    expect(seen).toStrictEqual({ sessionId: 's1', cwd: root, agent: null })
    expect(result.detections[0].kind).toBe('file')
  })

  it('forgets a request once its time is up', async () => {
    const root = workspace(['a.md'])
    const subject = detector(root)

    const result = await subject.detect('s1', capture('a.md'))
    clock += TerminalDetectorLimits.requestTtlMilliseconds + 1

    expect(subject.pathOf(result.requestId, result.detections[0].detectionId)).toBe(null)
  })

  it('refuses an id that belongs to another request, and an unknown one', async () => {
    const root = workspace(['a.md', 'b.md'])
    const subject = detector(root)

    const first = await subject.detect('s1', capture('a.md'))
    const second = await subject.detect('s1', capture('b.md'))

    expect(subject.pathOf(first.requestId, second.detections[0].detectionId)).toBe(null)
    expect(subject.pathOf(first.requestId, 'made-up')).toBe(null)
    expect(subject.pathOf('made-up', first.detections[0].detectionId)).toBe(null)
  })

  it('drops the oldest request once too many are open', async () => {
    const root = workspace(['a.md'])
    const subject = detector(root)

    const first = await subject.detect('s1', capture('a.md'))
    for (let index = 0; index < TerminalDetectorLimits.requestsMax; index++)
      await subject.detect('s1', capture('a.md'))

    expect(subject.pathOf(first.requestId, first.detections[0].detectionId)).toBe(null)
  })

  describe('register of proven opens', () => {
    it('remembers an exact path', () => {
      const subject = detector(null)
      subject.markOpened('Q:\\Proj\\src\\a.ts', 'file')

      expect(subject.wasOpened('Q:\\Proj\\src\\a.ts')).toBe(true)
      expect(subject.wasOpened('Q:\\Proj\\src\\b.ts')).toBe(false)
    })

    it('covers a file inside a directory that was opened', () => {
      const subject = detector(null)
      subject.markOpened('Q:\\Proj\\src', 'directory')

      expect(subject.wasOpened('Q:\\Proj\\src\\deep\\a.ts')).toBe(true)
      expect(subject.wasOpened('Q:\\Proj\\other\\a.ts')).toBe(false)
    })

    it('does not let an opened file cover its siblings', () => {
      const subject = detector(null)
      subject.markOpened('Q:\\Proj\\src\\a.ts', 'file')

      expect(subject.wasOpened('Q:\\Proj\\src\\a.ts\\nested.ts')).toBe(false)
    })

    it('forgets the least recently opened path once it is full', () => {
      const subject = detector(null)
      subject.markOpened('Q:\\Proj\\first.ts', 'file')
      for (let index = 0; index < TerminalDetectorLimits.openedPathsMax; index++)
        subject.markOpened(`Q:\\Proj\\f${index}.ts`, 'file')

      expect(subject.wasOpened('Q:\\Proj\\first.ts')).toBe(false)
    })

    it('forgets a path nothing asked for within the time limit', () => {
      const subject = detector(null)
      subject.markOpened('Q:\\Proj\\a.ts', 'file')

      clock += TerminalDetectorLimits.openedPathTtlMilliseconds - 1
      expect(subject.wasOpened('Q:\\Proj\\a.ts')).toBe(true)
      clock += TerminalDetectorLimits.openedPathTtlMilliseconds - 1
      expect(subject.wasOpened('Q:\\Proj\\a.ts')).toBe(true)
      clock += TerminalDetectorLimits.openedPathTtlMilliseconds
      expect(subject.wasOpened('Q:\\Proj\\a.ts')).toBe(false)
    })

    it('carries a proven open into the next process through its register', async () => {
      const file = join(workspace([]), 'terminal-opened-paths.json')
      const first = detector(null, { register: OpenedPathsStore.load(file, () => undefined) })
      first.markOpened('E:\\Reports\\a.md', 'file')
      first.markOpened('E:\\Logs', 'directory')

      // Wait by reading only: a detector's wasOpened writes its proof back, and a poller that loaded the
      // first write would overwrite the second with it.
      await vi.waitFor(() => expect(OpenedPathsStore.load(file, () => undefined).entries()).toHaveLength(2))
      const next = detector(null, { register: OpenedPathsStore.load(file, () => undefined) })
      expect(next.wasOpened('E:\\Reports\\a.md')).toBe(true)
      expect(next.wasOpened('E:\\Logs\\today.log')).toBe(true)
      expect(next.wasOpened('E:\\Reports\\b.md')).toBe(false)
    })

    it('drops a stored open that expired while no process was running', async () => {
      const file = join(workspace([]), 'terminal-opened-paths.json')
      detector(null, { register: OpenedPathsStore.load(file, () => undefined) })
        .markOpened('E:\\Reports\\a.md', 'file')
      await vi.waitFor(() => expect(OpenedPathsStore.load(file, () => undefined).entries()).toHaveLength(1))

      clock += TerminalDetectorLimits.openedPathTtlMilliseconds
      const next = detector(null, { register: OpenedPathsStore.load(file, () => undefined) })
      expect(next.wasOpened('E:\\Reports\\a.md')).toBe(false)
    })
  })
})
