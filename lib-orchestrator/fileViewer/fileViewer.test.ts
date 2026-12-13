import { chmod, mkdtemp, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, parse, relative, sep } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { FileViewerGrantStore } from './access/fileViewerGrantStore'
import { FileViewer } from './fileViewer'
import { FileContentReader } from './content/fileContentReader'
import { FileViewerLimits } from './fileViewerLimits'
import type { FileViewerDocumentSource } from './fileViewerApi.types'

describe('fileViewer/fileViewer', () => {
  const roots: string[] = []

  async function root(): Promise<string> {
    const path = await mkdtemp(join(tmpdir(), 'jamat-file-viewer-'))
    roots.push(path)
    return path
  }

  afterEach(async () => {
    vi.restoreAllMocks()
    await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
  })

  it('does not reload a successful toggle when an earlier freshness poll finishes late', async () => {
    const { viewer, document, request } = await taskDocument()
    let finish!: (value: Awaited<ReturnType<FileContentReader['version']>>) => void
    const read = vi.spyOn(FileContentReader.prototype, 'version')
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const poll = viewer.version('owner', document.documentId)
    const toggle = await viewer.toggleTask('owner', request)
    expect(toggle.ok).toBe(true)
    if (!toggle.ok) throw new Error(toggle.detail)
    finish({ kind: 'version', contentVersion: toggle.value.contentVersion })
    expect(await poll).toEqual({ ok: true, kind: 'unchanged' })
    expect(read).toHaveBeenCalledTimes(2)
  })

  async function taskDocument(source = '\uFEFF---\r\njamat: interactive\r\n---\r\n# Žluťoučký\r\n- [ ] Ověřit\r\n') {
    const cwd = await root(), path = join(cwd, 'tasks.md'), viewer = new FileViewer()
    await writeFile(path, source)
    const opened = await viewer.openWorkspace('owner', 'session', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    return { cwd, path, viewer, document: opened.value,
      request: { documentId: opened.value.documentId, line: 5, checked: true, contentVersion: opened.value.contentVersion! } }
  }

  it('toggles exactly one byte with BOM and CRLF, preserving identity and refreshing only its grant', async () => {
    const { cwd, path, viewer, document, request } = await taskDocument()
    const other = await viewer.openWorkspace('owner', 'session', cwd, path)
    if (!other.ok) throw new Error(other.detail)
    const before = await readFile(path), metadata = await stat(path)
    const result = await viewer.toggleTask('owner', request)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.detail)
    const after = await readFile(path), actual = await stat(path)
    expect(after.length).toBe(before.length)
    expect([...after].filter((byte, index) => byte !== before[index])).toEqual([120])
    expect(after.toString()).toBe(before.toString().replace('[ ]', '[x]'))
    expect([actual.ino, actual.mode]).toEqual([metadata.ino, metadata.mode])
    expect(await viewer.text('owner', document.documentId)).toMatchObject({ ok: true,
      kind: 'text', contentVersion: result.value.contentVersion, text: after.toString().replace(/^\uFEFF/, '') })
    expect(await viewer.version('owner', document.documentId)).toEqual({ ok: true, kind: 'unchanged' })
    expect(await viewer.text('owner', other.value.documentId)).toMatchObject({ ok: false, code: 'document-changed' })
  })

  it('refuses a version from before an external edit without writing', async () => {
    const { path, viewer, request } = await taskDocument()
    const edited = '---\njamat: interactive\n---\n# Changed\n- [ ] Other\n'
    await writeFile(path, edited)
    expect(await viewer.toggleTask('owner', request)).toMatchObject({ ok: false, code: 'document-changed' })
    expect(await readFile(path, 'utf8')).toBe(edited)
  })

  it('refuses other owners, invalid lines and an already requested state', async () => {
    const { path, viewer, request } = await taskDocument()
    const before = await readFile(path)
    expect(await viewer.toggleTask('foreign', request)).toMatchObject({ ok: false, code: 'invalid-document' })
    for (const override of [{ line: 4 }, { line: 1.5 }, { line: 0 }, { checked: false }])
      expect(await viewer.toggleTask('owner', { ...request, ...override })).toMatchObject({ ok: false, code: 'not-a-task' })
    expect(await readFile(path)).toEqual(before)
  })

  it('rechecks the opt-in on disk and refuses a deleted file', async () => {
    const { path, viewer, request } = await taskDocument('# Plain\n\n\n\n- [ ] Task\n')
    const before = await readFile(path)
    expect(await viewer.toggleTask('owner', request)).toMatchObject({ ok: false, code: 'not-interactive' })
    expect(await readFile(path)).toEqual(before)
    await rm(path)
    expect(await viewer.toggleTask('owner', request)).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('serializes concurrent viewers so only one accepts the old version', async () => {
    const { cwd, path, viewer, request } = await taskDocument()
    const other = await viewer.openWorkspace('other-owner', 'session', cwd, path)
    if (!other.ok) throw new Error(other.detail)
    const results = await Promise.all([viewer.toggleTask('owner', request),
      viewer.toggleTask('other-owner', { ...request, documentId: other.value.documentId })])
    expect(results[0]?.ok).toBe(true)
    expect(results[1]).toMatchObject({ ok: false, code: 'document-changed' })
  })

  it('refuses a task in code and a document above the full-text limit', async () => {
    const { path, viewer, request } = await taskDocument('---\njamat: interactive\n---\n```\n- [ ] code\n```')
    const before = await readFile(path)
    expect(await viewer.toggleTask('owner', request)).toMatchObject({ ok: false, code: 'not-a-task' })
    expect(await readFile(path)).toEqual(before)
    const large = await taskDocument('---\njamat: interactive\n---\n# Header\n- [ ] Task\n' + 'a'.repeat(FileViewerLimits.fullTextBytes))
    expect(await large.viewer.toggleTask('owner', large.request)).toMatchObject({ ok: false, code: 'invalid-document' })
  })

  it('opens and reads a workspace text document through its token', async () => {
    const cwd = await root()
    const path = join(cwd, 'main.ts')
    await writeFile(path, 'export const answer = 42\n')
    const viewer = new FileViewer()

    const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, path, true)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(opened.value.kind).toStrictEqual({ kind: 'code', language: 'typescript' })
    expect(opened.value.modes).toStrictEqual(['rendered', 'raw', 'diff', 'hex'])
    const content = await viewer.text('window-one', opened.value.documentId)
    expect(content).toEqual(expect.objectContaining({ ok: true, kind: 'text', text: 'export const answer = 42\n' }))
    expect(await viewer.text('window-two', opened.value.documentId)).toEqual(expect.objectContaining({ ok: false, code: 'wrong-owner' }))
  })

  it.each(['html', 'htm', 'HTMLX'])('opens and reads an 18 MB %s report in rendered mode', async (extension) => {
    const cwd = await root()
    const path = join(cwd, `report.${extension}`)
    const source = '<!doctype html><h1>Report</h1>' + ' '.repeat(18_367_676)
    await writeFile(path, source)
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('owner', 'session', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.kind).toEqual({ kind: 'html' })
    expect(opened.value.modes).toEqual(['rendered', 'raw', 'hex'])
    const result = await viewer.text('owner', opened.value.documentId)
    expect(result.ok && result.kind === 'text' && result.text === source).toBe(true)
    expect(await viewer.text('other-owner', opened.value.documentId)).toMatchObject({ ok: false, code: 'wrong-owner' })
  })

  it('keeps the smaller text limit for a non-HTML document', async () => {
    const cwd = await root(), path = join(cwd, 'report.txt'), viewer = new FileViewer()
    await writeFile(path, 'a'.repeat(FileViewerLimits.fullTextBytes + 1))
    const opened = await viewer.openWorkspace('owner', 'session', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.modes).toEqual(['hex'])
    expect(await viewer.text('owner', opened.value.documentId)).toMatchObject({ ok: true, kind: 'too-large', limit: FileViewerLimits.fullTextBytes })
  })

  it('derives shared references only from the producing viewer grant and keeps an accepted proof through release', async () => {
    const cwd = await root(), path = join(cwd, 'shared.txt'), viewer = new FileViewer()
    await writeFile(path, 'source bytes')
    const opened = await viewer.openWorkspace('owner', 'session', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    expect((await viewer.document('foreign', opened.value.documentId)).ok).toBe(false)
    const pending = viewer.document('owner', opened.value.documentId)
    viewer.release('owner', opened.value.documentId)
    expect(await pending).toEqual(opened)
    expect((await viewer.document('owner', opened.value.documentId)).ok).toBe(false)
  })

  it('answers what changed under an open document without reading it again', async () => {
    const cwd = await root()
    const path = join(cwd, 'notes.md')
    await writeFile(path, '# One\n')
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, path)
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    expect(await viewer.version('window-one', opened.value.documentId)).toStrictEqual({ ok: true, kind: 'unchanged' })
    expect(await viewer.version('window-two', opened.value.documentId)).toEqual(expect.objectContaining({ ok: false, code: 'wrong-owner' }))

    await writeFile(path, '# One\n\n# Two\n')
    const changed = await viewer.version('window-one', opened.value.documentId)
    expect(changed).toEqual(expect.objectContaining({ ok: true, kind: 'changed' }))
    // The version is what the reopen will hold, so a caller can tell one change from the next.
    if (changed.ok && changed.kind === 'changed')
      expect(changed.contentVersion).not.toBe(opened.value.contentVersion)

    await rm(path)
    expect(await viewer.version('window-one', opened.value.documentId)).toStrictEqual({ ok: true, kind: 'missing' })
  })

  it('calls a document that was opened while its file was absent unchanged', async () => {
    const cwd = await root()
    const viewer = new FileViewer()
    const opened = await viewer.openChanged('window-one', {
      sessionId: 'session-one',
      cwd,
      path: join(cwd, 'deleted.ts'),
      nodeKind: 'file',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(opened.value.contentVersion).toBe(null)

    // A file that was never there is not a file that has just gone: reporting `missing` here would
    // put "the file is gone" on screen for every deleted entry a change list opens.
    expect(await viewer.version('window-one', opened.value.documentId)).toStrictEqual({ ok: true, kind: 'unchanged' })

    await writeFile(join(cwd, 'deleted.ts'), 'export const back = true\n')
    expect(await viewer.version('window-one', opened.value.documentId)).toEqual(expect.objectContaining({ ok: true, kind: 'changed' }))
  })

  it('refuses a workspace path outside the trusted root', async () => {
    const cwd = await root()
    const outside = await root()
    const path = join(outside, 'secret.txt')
    await writeFile(path, 'secret')
    const answer = await new FileViewer().openWorkspace('window-one', 'session-one', cwd, path)
    expect(answer).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
  })

  it('uses the V1 markdown fallback only when an extensionless target is absent', async () => {
    const cwd = await root()
    await writeFile(join(cwd, 'guide.md'), '# Guide\n')
    const answer = await new FileViewer().openWorkspace(
      'window-one',
      'session-one',
      cwd,
      join(cwd, 'guide'),
    )
    expect(answer.ok).toBe(true)
    if (answer.ok) expect(basename(answer.value.path)).toBe('guide.md')
  })

  it('revalidates containment when a granted path is replaced by a link', async () => {
    const cwd = await root()
    const outside = await root()
    const folder = join(cwd, 'folder')
    await mkdir(folder)
    await writeFile(join(folder, 'file.txt'), 'inside')
    await writeFile(join(outside, 'file.txt'), 'outside')
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace(
      'window-one',
      'session-one',
      cwd,
      join(folder, 'file.txt'),
    )
    if (!opened.ok) throw new Error(opened.detail)
    await rename(folder, join(cwd, 'original-folder'))
    await symlink(outside, folder, process.platform === 'win32' ? 'junction' : 'dir')

    expect(await viewer.text('window-one', opened.value.documentId)).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
  })

  /**
   * The same swap, against every OTHER read that hands bytes back.
   *
   * The revalidation is the whole of this subsystem's correctness - a granted path that is replaced
   * by a link after the grant was minted must stop answering - and it was pinned for `text` alone.
   * Deleting it from `chunk`, from `mediaResource` and from `resourceAccess` left every suite in the
   * repository green, and `resourceAccess` is the LAST check before the protocol streams bytes to
   * the renderer.
   */
  it('revalidates containment on every read that hands bytes back', async () => {
    const cwd = await root()
    const outside = await root()
    const folder = join(cwd, 'folder')
    await mkdir(folder)
    await writeFile(join(folder, 'payload.bin'), Buffer.alloc(64, 7))
    await writeFile(join(folder, 'pixel.png'), Buffer.from([137, 80, 78, 71]))
    await writeFile(join(outside, 'payload.bin'), Buffer.alloc(64, 9))
    await writeFile(join(outside, 'pixel.png'), Buffer.from([137, 80, 78, 71]))
    const viewer = new FileViewer()
    const binary = await viewer.openWorkspace(
      'window-one', 'session-one', cwd, join(folder, 'payload.bin'))
    const media = await viewer.openWorkspace(
      'window-one', 'session-one', cwd, join(folder, 'pixel.png'))
    if (!binary.ok) throw new Error(binary.detail)
    if (!media.ok) throw new Error(media.detail)
    // Minted while the path was still honest, which is exactly the resource that must stop working.
    const resource = await viewer.mediaResource('window-one', media.value.documentId)
    if (!resource.ok) throw new Error(resource.detail)

    await rename(folder, join(cwd, 'original-folder'))
    await symlink(outside, folder, process.platform === 'win32' ? 'junction' : 'dir')

    expect(await viewer.chunk('window-one', binary.value.documentId, 0)).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
    expect(await viewer.mediaResource('window-one', media.value.documentId)).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
    expect(await viewer.resourceAccess(resource.value.resourceId)).toBe(null)
    expect(await viewer.imageDragPath('window-one', media.value.documentId)).toBe(null)
  })

  it('hands image paths only to the owning window while its grant remains valid', async () => {
    const cwd = await root()
    const viewer = new FileViewer()
    for (const name of ['pixel.png', 'drawing.svg']) {
      const path = join(cwd, name)
      await writeFile(path, name.endsWith('.svg') ? '<svg xmlns="http://www.w3.org/2000/svg"/>' : 'image')
      const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, path)
      if (!opened.ok) throw new Error(opened.detail)
      const id = opened.value.documentId
      expect(await viewer.imageDragPath('window-one', id)).toBe(await realpath(path))
      expect(await viewer.imageDragPath('window-two', id)).toBe(null)
      expect(await viewer.imageDragPath('window-one', path)).toBe(null)
      viewer.release('window-one', id)
      expect(await viewer.imageDragPath('window-one', id)).toBe(null)
    }
    await writeFile(join(cwd, 'notes.txt'), 'notes')
    const text = await viewer.openWorkspace('window-one', 'session-one', cwd, 'notes.txt')
    if (!text.ok) throw new Error(text.detail)
    expect(await viewer.imageDragPath('window-one', text.value.documentId)).toBe(null)
  })

  it('refuses dragging an image changed or deleted since it was opened', async () => {
    const cwd = await root()
    const path = join(cwd, 'pixel.png')
    await writeFile(path, 'image')
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    await writeFile(path, 'changed image')
    expect(await viewer.imageDragPath('window-one', opened.value.documentId)).toBe(null)
    await rm(path)
    expect(await viewer.imageDragPath('window-one', opened.value.documentId)).toBe(null)
  })

  /**
   * The external grant is the widest one this subsystem hands out - a directory outside the
   * workspace, justified by one anchor file a session actually changed - so what keeps it bounded is
   * the containment check on the anchor's own parent. It had no test at all: deleting it let any
   * absolute path restore as an external document.
   */
  it('refuses to restore an external document outside its anchor directory', async () => {
    const cwd = await root()
    const outside = await root()
    const anchor = join(cwd, 'changed.txt')
    await writeFile(anchor, 'changed')
    await writeFile(join(cwd, 'sibling.txt'), 'sibling')
    await writeFile(join(outside, 'secret.txt'), 'secret')
    const viewer = new FileViewer()
    const access = {
      sessionId: 'session-one',
      cwd,
      path: anchor,
      nodeKind: 'file' as const,
    }

    const sibling = await viewer.restoreExternal('window-one', access, join(cwd, 'sibling.txt'), false)
    expect(sibling.ok).toBe(true)

    const refused = await viewer.restoreExternal(
      'window-one', access, join(outside, 'secret.txt'), false)
    expect(refused).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))

    const notAFile = await viewer.restoreExternal(
      'window-one',
      { ...access, nodeKind: 'directory' as const },
      join(cwd, 'sibling.txt'),
      false,
    )
    expect(notAFile).toEqual(expect.objectContaining({ ok: false, code: 'not-file' }))
  })

  /**
   * The same swap as the test above, against the OTHER half of the surface. Every navigation here
   * resolves the real path before it checks containment, except that walking up used to check the
   * lexical parent and then list the resolved one - so renaming a parent out of the way and putting
   * a junction in its place (no administrator rights needed on Windows) handed back the names, sizes
   * and times of a directory outside the grant root. Reproduced against this class before the fix.
   */
  it('refuses to walk up into a parent that has been replaced by a link', async () => {
    const cwd = await root()
    const outside = await root()
    await writeFile(join(outside, 'secret.txt'), 'secret')
    const folder = join(cwd, 'folder')
    const sub = join(folder, 'sub')
    await mkdir(sub, { recursive: true })
    await writeFile(join(sub, 'file.txt'), 'inside')
    const viewer = new FileViewer()
    // The grant the File tools explorer gets: a document, then the directory it sits in.
    const document = await viewer.openWorkspace('window-one', 'session-one', cwd, join(sub, 'file.txt'))
    if (!document.ok) throw new Error(document.detail)
    const opened = await viewer.directoryForDocument('window-one', document.value.documentId)
    if (!opened.ok) throw new Error(opened.detail)

    await rename(folder, join(cwd, 'moved'))
    await symlink(outside, folder, process.platform === 'win32' ? 'junction' : 'dir')

    const up = await viewer.parentDirectory('window-one', opened.value.directoryId)

    expect(up).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
  })

  /**
   * The gate whose whole sentence is "only relative local resources are allowed". Asking about the
   * still-encoded string let `%2F…` past it, and the two refusals downstream do not answer alike -
   * `outside-root` for a path that exists, `not-found` for one that does not - so a rendered markdown
   * document was an existence oracle for any absolute path on the drive.
   */
  it('refuses an absolute resource reference however it is spelled', async () => {
    const cwd = await root()
    const outside = await root()
    const present = join(outside, 'known.txt')
    await writeFile(present, 'known')
    const document = join(cwd, 'notes.md')
    await writeFile(document, '# notes\n')
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, document)
    if (!opened.ok) throw new Error(opened.detail)

    const encoded = present.split(sep).map(encodeURIComponent).join('%2F')
    const absent = join(outside, 'absent.txt').split(sep).map(encodeURIComponent).join('%2F')

    const forPresent = await viewer.relativeResource('window-one', opened.value.documentId, encoded)
    const forAbsent = await viewer.relativeResource('window-one', opened.value.documentId, absent)

    expect(forPresent).toEqual(expect.objectContaining({ ok: false, code: 'invalid-reference' }))
    // The two answers must not differ: telling them apart is what makes the surface an oracle.
    expect(forAbsent).toStrictEqual(forPresent)
  })

  describe('relativeText', () => {
    const drawing = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><g data-node="a"><rect width="4" height="4"/></g></svg>'

    async function diagramDocument() {
      const cwd = await root()
      await mkdir(join(cwd, 'notes.diagrams'))
      await writeFile(join(cwd, 'notes.diagrams', '01-project.svg'), drawing)
      await writeFile(join(cwd, 'notes.md'), '# notes\n')
      const viewer = new FileViewer()
      const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, join(cwd, 'notes.md'))
      if (!opened.ok) throw new Error(opened.detail)
      return { cwd, viewer, documentId: opened.value.documentId }
    }

    it('returns the text of an SVG file the document names relatively', async () => {
      const { viewer, documentId } = await diagramDocument()
      expect(await viewer.relativeText('window-one', documentId, 'notes.diagrams/01-project.svg')).toStrictEqual({ ok: true, value: { text: drawing } })
      expect(await viewer.relativeText('window-one', documentId, 'notes.diagrams/01%2Dproject.svg')).toStrictEqual({ ok: true, value: { text: drawing } })
    })

    it('refuses an absolute reference, also an encoded one', async () => {
      const { cwd, viewer, documentId } = await diagramDocument()
      const absolute = join(cwd, 'notes.diagrams', '01-project.svg')
      expect(await viewer.relativeText('window-one', documentId, absolute)).toEqual(expect.objectContaining({ ok: false, code: 'invalid-reference' }))
      expect(await viewer.relativeText('window-one', documentId, absolute.split(sep).map(encodeURIComponent).join('%2F'))).toEqual(expect.objectContaining({ ok: false, code: 'invalid-reference' }))
      expect(await viewer.relativeText('window-one', documentId, 'file:///C:/drawing.svg')).toEqual(expect.objectContaining({ ok: false, code: 'invalid-reference' }))
    })

    it('refuses a file outside the document grant root', async () => {
      const { cwd, viewer, documentId } = await diagramDocument()
      const outside = await root()
      await writeFile(join(outside, 'foreign.svg'), drawing)
      const reference = relative(cwd, join(outside, 'foreign.svg')).split(sep).join('/')
      expect(await viewer.relativeText('window-one', documentId, reference)).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
    })

    it('refuses a file that is not of kind svg', async () => {
      const { cwd, viewer, documentId } = await diagramDocument()
      await writeFile(join(cwd, 'notes.diagrams', 'pixel.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      await writeFile(join(cwd, 'notes.diagrams', 'model.dot'), 'digraph { a -> b }')
      expect(await viewer.relativeText('window-one', documentId, 'notes.diagrams/pixel.png')).toEqual(expect.objectContaining({ ok: false, code: 'not-file' }))
      expect(await viewer.relativeText('window-one', documentId, 'notes.diagrams/model.dot')).toEqual(expect.objectContaining({ ok: false, code: 'not-file' }))
      expect(await viewer.relativeText('window-one', documentId, 'notes.diagrams')).toEqual(expect.objectContaining({ ok: false, code: 'not-file' }))
    })

    it('refuses a drawing over the SVG fence ceiling and names a missing one', async () => {
      const { cwd, viewer, documentId } = await diagramDocument()
      const padding = FileViewerLimits.svgSourceCharacters - drawing.length + 1
      await writeFile(join(cwd, 'notes.diagrams', 'large.svg'), drawing.replace('</svg>', `<!--${'x'.repeat(padding - 7)}--></svg>`))
      await writeFile(join(cwd, 'notes.diagrams', 'wide.svg'), drawing.replace('</svg>', `<!--${'ž'.repeat(padding - 7)}--></svg>`))
      expect(await viewer.relativeText('window-one', documentId, 'notes.diagrams/large.svg')).toEqual(expect.objectContaining({ ok: false, code: 'too-large' }))
      expect(await viewer.relativeText('window-one', documentId, 'notes.diagrams/wide.svg')).toEqual(expect.objectContaining({ ok: false, code: 'too-large' }))
      expect(await viewer.relativeText('window-one', documentId, 'notes.diagrams/absent.svg')).toEqual(expect.objectContaining({ ok: false, code: 'not-found' }))
    })

    it('answers only the owner of the document grant', async () => {
      const { viewer, documentId } = await diagramDocument()
      expect((await viewer.relativeText('window-two', documentId, 'notes.diagrams/01-project.svg')).ok).toBe(false)
    })
  })

  /*
   * The text kinds were whatever was left after excluding image, video and hex, so a kind added
   * later - a pdf, an archive - would have been read as UTF-8 and handed over as text.
   */
  it('refuses to read a document that is not one of the text kinds', async () => {
    const cwd = await root()
    const path = join(cwd, 'payload.bin')
    await writeFile(path, Buffer.alloc(32, 7))
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.kind.kind).toBe('hex')

    expect(await viewer.text('window-one', opened.value.documentId)).toEqual(expect.objectContaining({ ok: false, code: 'not-text' }))
  })

  /*
   * The three doors carried one errno table three times, and `not-file` was recognised by matching
   * the reader's prose - so rewording that sentence would have turned every "you opened a directory"
   * into `invalid-source`, with nothing failing anywhere.
   */
  it('says which refusal it is for a directory, a missing path and a missing directory', async () => {
    const cwd = await root()
    await mkdir(join(cwd, 'folder'))
    const viewer = new FileViewer()

    expect(await viewer.openWorkspace('window-one', 'session-one', cwd, join(cwd, 'folder'))).toEqual(expect.objectContaining({ ok: false, code: 'not-file' }))
    expect(await viewer.openWorkspace('window-one', 'session-one', cwd, join(cwd, 'gone.ts'))).toEqual(expect.objectContaining({ ok: false, code: 'not-found', detail: 'The file does not exist' }))
    expect(await viewer.rootDirectory('window-one', 'session-one', join(cwd, 'gone'))).toEqual(expect.objectContaining({ ok: false, code: 'not-found', detail: 'The directory does not exist' }))
  })

  it('pages binary content in fixed chunks', async () => {
    const cwd = await root()
    const path = join(cwd, 'payload.bin')
    await writeFile(path, Buffer.alloc(70 * 1024, 7))
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)

    const first = await viewer.chunk('window-one', opened.value.documentId, 0)
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.value.length).toBe(64 * 1024)
    expect(first.value.eof).toBe(false)
    const second = await viewer.chunk('window-one', opened.value.documentId, first.value.length)
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.value.eof).toBe(true)
  })

  it('lists directories and opens a file entry without accepting a new path', async () => {
    const cwd = await root()
    await mkdir(join(cwd, 'source'))
    await writeFile(join(cwd, 'source', 'main.cpp'), 'int main() {}\n')
    await writeFile(join(cwd, 'README.md'), '# Readme\n')
    const viewer = new FileViewer()

    const listing = await viewer.rootDirectory('window-one', 'session-one', cwd)
    if (!listing.ok) throw new Error(listing.detail)
    expect(listing.value.entries.map((entry) => entry.name)).toStrictEqual(['source', 'README.md'])
    const source = listing.value.entries[0]
    const nested = await viewer.directoryEntry('window-one', listing.value.directoryId, source.entryId)
    if (!nested.ok) throw new Error(nested.detail)
    const opened = await viewer.openFileEntry(
      'window-one',
      nested.value.directoryId,
      nested.value.entries[0].entryId,
    )
    expect(opened.ok).toBe(true)
    if (opened.ok) expect(opened.value.kind).toStrictEqual({ kind: 'code', language: 'cpp' })
  })

  it('keeps the sidebar root at cwd and gives Project Folder the containing filesystem root', async () => {
    const cwd = await root()
    const viewer = new FileViewer()

    const sidebar = await viewer.rootDirectory('window-one', 'session-one', cwd)
    const project = await viewer.projectDirectory('window-one', 'session-one', cwd)
    const canonicalCwd = await realpath(cwd)

    if (!sidebar.ok) throw new Error(sidebar.detail)
    if (!project.ok) throw new Error(project.detail)
    expect(sidebar.value.rootPath).toBe(sidebar.value.path)
    expect(sidebar.value.canGoParent).toBe(false)
    expect(project.value.rootPath).toBe(parse(canonicalCwd).root)
    expect(project.value.path).toBe(canonicalCwd)
    expect(project.value.relativePath).toBe(relative(parse(canonicalCwd).root, canonicalCwd).replace(/\\/g, '/'))
    expect(project.value.canGoParent).toBe(true)
  })

  it('opens a file reached above cwd with a restorable filesystem source', async () => {
    const sandbox = await root()
    const cwd = join(sandbox, 'project')
    const sibling = join(sandbox, 'shared')
    await mkdir(cwd)
    await mkdir(sibling)
    await writeFile(join(sibling, 'shared.md'), '# Shared\n')
    const viewer = new FileViewer()

    const project = await viewer.projectDirectory('window-one', 'session-one', cwd)
    if (!project.ok) throw new Error(project.detail)
    const parent = await viewer.parentDirectory('window-one', project.value.directoryId)
    if (!parent.ok) throw new Error(parent.detail)
    const shared = parent.value.entries.find((entry) => entry.name === 'shared')
    if (!shared) throw new Error('The sibling directory is missing')
    const directory = await viewer.directoryEntry('window-one', parent.value.directoryId, shared.entryId)
    if (!directory.ok) throw new Error(directory.detail)
    const opened = await viewer.openFileEntry(
      'window-one',
      directory.value.directoryId,
      directory.value.entries[0].entryId,
    )
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.source).toStrictEqual({
      kind: 'filesystem',
      sessionId: 'session-one',
      path: await realpath(join(sibling, 'shared.md')),
    })

    const restored = await viewer.openFilesystem(
      'window-one',
      'session-one',
      cwd,
      opened.value.path,
      true,
    )
    if (!restored.ok) throw new Error(restored.detail)
    expect(restored.value.source.kind).toBe('filesystem')
    expect(restored.value.modes).toStrictEqual(['rendered', 'raw', 'diff', 'hex'])
  })

  it('rejects relative and cross-volume filesystem restore paths', async () => {
    const cwd = await root()
    const viewer = new FileViewer()

    expect(await viewer.openFilesystem('window-one', 'session-one', cwd, 'relative.md')).toEqual(expect.objectContaining({ ok: false, code: 'invalid-source' }))
    if (process.platform === 'win32') {
      const currentDrive = parse(cwd).root.slice(0, 1).toUpperCase()
      const otherDrive = currentDrive === 'C' ? 'D' : 'C'
      expect(await viewer.openFilesystem(
        'window-one',
        'session-one',
        cwd,
        `${otherDrive}:\\outside.md`,
      )).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
    }
  })

  it('grants an external changed file and limits its explorer to the parent', async () => {
    const cwd = await root()
    const external = await root()
    const path = join(external, 'outside.md')
    await writeFile(path, '# Outside\n')
    const viewer = new FileViewer()
    const opened = await viewer.openChanged('window-one', {
      sessionId: 'session-one',
      cwd,
      path,
      nodeKind: 'file',
    })
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.source.kind).toBe('external')
    const listing = await viewer.directoryForDocument('window-one', opened.value.documentId)
    if (!listing.ok) throw new Error(listing.detail)
    expect(listing.value.canGoParent).toBe(false)
  })

  it('opens a saved script log granted to its parent folder alone, without a diff mode', async () => {
    const logs = await root()
    const folder = join(logs, 'parent-one')
    const other = join(logs, 'parent-two')
    await mkdir(folder)
    await mkdir(other)
    await writeFile(join(folder, 'run-one.log'), 'Setup alpha\npnpm install\n')
    await writeFile(join(other, 'pixel.png'), Buffer.from([137, 80, 78, 71]))
    const viewer = new FileViewer()

    const opened = await viewer.openScriptLog('window-one', 'parent-one', 'run-one', join(folder, 'run-one.log'))
    if (!opened.ok) throw new Error(opened.detail)
    const realLog = await realpath(join(folder, 'run-one.log'))
    expect(opened.value.source).toStrictEqual({ kind: 'scriptLog', sessionId: 'parent-one', runId: 'run-one', path: realLog })
    expect(opened.value.modes).not.toContain('diff')
    expect(await viewer.text('window-one', opened.value.documentId)).toEqual(expect.objectContaining({ ok: true, kind: 'text', text: 'Setup alpha\npnpm install\n' }))
    expect(await viewer.relativeResource('window-one', opened.value.documentId, '../parent-two/pixel.png')).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
    // A file opened out of the folder would carry this run's id, so there is no folder to browse.
    expect(await viewer.directoryForDocument('window-one', opened.value.documentId)).toEqual(expect.objectContaining({ ok: false, code: 'not-directory' }))
    expect(await viewer.openScriptLog('window-one', 'parent-one', 'run-gone', join(folder, 'run-gone.log'))).toEqual(expect.objectContaining({ ok: false, code: 'not-found' }))
  })

  it('opens a detected path inside cwd as a workspace source', async () => {
    const cwd = await root()
    const path = join(cwd, 'notes.md')
    await writeFile(path, '# Notes\n')

    const opened = await new FileViewer().openDetected('window-one', 'session-one', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.source).toStrictEqual({
      kind: 'workspace',
      sessionId: 'session-one',
      path: await realpath(path),
    })
  })

  it('resolves a relative detected path against the session cwd', async () => {
    const cwd = await root()
    expect(await realpath(cwd)).not.toBe(await realpath(process.cwd()))
    const reports = join(cwd, 'reports')
    const path = join(reports, 'report.md')
    await mkdir(reports)
    await writeFile(path, '# Report\n')

    const opened = await new FileViewer().openDetected(
      'window-one',
      'session-one',
      cwd,
      'reports/report.md',
    )
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.source).toStrictEqual({
      kind: 'workspace',
      sessionId: 'session-one',
      path: await realpath(path),
    })
  })

  it('opens a detected path on the session drive outside cwd as a filesystem source', async () => {
    const sandbox = await root()
    const cwd = join(sandbox, 'project')
    const sibling = join(sandbox, 'shared')
    await mkdir(cwd)
    await mkdir(sibling)
    const path = join(sibling, 'shared.md')
    await writeFile(path, '# Shared\n')

    const opened = await new FileViewer().openDetected('window-one', 'session-one', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.source).toStrictEqual({
      kind: 'filesystem',
      sessionId: 'session-one',
      path: await realpath(path),
    })
  })

  it('falls back to a detected source rooted at the target filesystem root', async () => {
    const target = await root()
    const path = join(target, 'report.md')
    await writeFile(path, '# Report\n')
    const viewer = new FileViewer()

    const opened = await viewer.openDetected('window-one', 'session-one', null, path)
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.source).toStrictEqual({
      kind: 'detected',
      sessionId: 'session-one',
      path: await realpath(path),
    })
    const listing = await viewer.directoryForDocument('window-one', opened.value.documentId)
    if (!listing.ok) throw new Error(listing.detail)
    expect(listing.value.rootPath).toBe(parse(await realpath(path)).root)
  })

  /*
   * One live cwd and every leg of the cascade: the narrowest source that can prove itself again
   * wins, and only a target the session's own filesystem root cannot reach becomes `detected`.
   */
  it('walks the detected cascade from workspace through filesystem to detected', async () => {
    const sandbox = await realpath(await root())
    const cwd = join(sandbox, 'project')
    const sibling = join(sandbox, 'shared')
    await mkdir(cwd)
    await mkdir(sibling)
    await writeFile(join(cwd, 'inside.md'), '# Inside\n')
    await writeFile(join(sibling, 'beside.md'), '# Beside\n')
    const viewer = new FileViewer()

    const inside = await viewer.openDetected('window-one', 'session-one', cwd, join(cwd, 'inside.md'))
    const beside = await viewer.openDetected('window-one', 'session-one', cwd, join(sibling, 'beside.md'))
    if (!inside.ok) throw new Error(inside.detail)
    if (!beside.ok) throw new Error(beside.detail)
    expect(inside.value.source.kind).toBe('workspace')
    expect(beside.value.source.kind).toBe('filesystem')

    // The third leg needs a second filesystem root; where the repository and the temp directory
    // share one, the two above are the whole cascade this machine can show.
    if (parse(process.cwd()).root.toLowerCase() !== parse(sandbox).root.toLowerCase()) {
      const crossing = join(sandbox, 'crossing')
      await symlink(process.cwd(), crossing, process.platform === 'win32' ? 'junction' : 'dir')
      const far = await viewer.openDetected(
        'window-one',
        'session-one',
        cwd,
        join(crossing, 'package.json'),
      )
      if (!far.ok) throw new Error(far.detail)
      expect(far.value.source).toStrictEqual({
        kind: 'detected',
        sessionId: 'session-one',
        path: await realpath(join(process.cwd(), 'package.json')),
      })
    }
  })

  it('keys a panel by session and canonical path, however that path is spelled', async () => {
    const directory = join(parse(process.cwd()).root, 'work', 'reports')
    const key = FileViewer.panelKeyOf('session-one', directory)

    expect(FileViewer.panelKeyOf('session-one', directory)).toBe(key)
    expect(FileViewer.panelKeyOf('session-one', join(directory, 'nested'))).not.toBe(key)
    expect(FileViewer.panelKeyOf('session-two', directory)).not.toBe(key)
    expect(FileViewer.panelKeyOf('session-one', `${directory}${sep}`)).toBe(key)
    if (process.platform === 'win32') {
      expect(FileViewer.panelKeyOf('session-one', directory.replace(/\\/g, '/'))).toBe(key)
      expect(FileViewer.panelKeyOf('session-one', directory.toUpperCase())).toBe(key)
    }
  })

  it('revalidates a detected grant when its path is replaced by a link', async () => {
    const cwd = await root()
    const outside = await root()
    const folder = join(cwd, 'folder')
    await mkdir(folder)
    await writeFile(join(folder, 'file.txt'), 'inside')
    await writeFile(join(outside, 'file.txt'), 'outside')
    const viewer = new FileViewer()
    const opened = await viewer.openDetected(
      'window-one',
      'session-one',
      cwd,
      join(folder, 'file.txt'),
    )
    if (!opened.ok) throw new Error(opened.detail)
    await rename(folder, join(cwd, 'original-folder'))
    await symlink(outside, folder, process.platform === 'win32' ? 'junction' : 'dir')

    expect(await viewer.text('window-one', opened.value.documentId)).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
  })

  it('roots a detected directory at the target filesystem root and stops navigation there', async () => {
    const target = await realpath(await root())
    const viewer = new FileViewer()
    const filesystemRoot = parse(target).root

    const listing = await viewer.directoryAt('window-one', 'session-one', target, filesystemRoot)
    if (!listing.ok) throw new Error(listing.detail)
    expect(listing.value.rootPath).toBe(filesystemRoot)
    expect(listing.value.canGoParent).toBe(true)

    const atRoot = await viewer.directoryAt(
      'window-one',
      'session-one',
      filesystemRoot,
      filesystemRoot,
    )
    if (!atRoot.ok) throw new Error(atRoot.detail)
    expect(atRoot.value.canGoParent).toBe(false)
    expect(await viewer.parentDirectory('window-one', atRoot.value.directoryId)).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
  })

  /*
   * The grant root is derived from where the target really lives, so the caller's proof has to have
   * been taken there too: a lexical proof against the session's drive passes while a junction hands
   * the grant to another one.
   */
  it('refuses a detected directory the caller proved as another root or as a link', async () => {
    const target = await realpath(await root())
    const elsewhere = await realpath(await root())
    const link = join(elsewhere, 'link')
    await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    const viewer = new FileViewer()

    expect(await viewer.directoryAt('window-one', 'session-one', target, target)).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
    expect(await viewer.directoryAt('window-one', 'session-one', link, parse(target).root)).toEqual(expect.objectContaining({ ok: false, code: 'outside-root' }))
  })

  it('places a detected source outside the workspace and still throws on an unknown kind', async () => {
    const cwd = await root()
    await writeFile(join(cwd, 'main.ts'), 'export const answer = 42\n')
    const grants = new FileViewerGrantStore()
    const viewer = new FileViewer({ grants })

    const target = await realpath(cwd)
    const listing = await viewer.directoryAt('window-one', 'session-one', target, parse(target).root)
    if (!listing.ok) throw new Error(listing.detail)
    const entry = listing.value.entries[0]
    const opened = await viewer.openFileEntry('window-one', listing.value.directoryId, entry.entryId)
    if (!opened.ok) throw new Error(opened.detail)
    expect(opened.value.source.kind).toBe('detected')

    const unknown = grants.putDirectory({
      ownerId: 'window-one',
      rootPath: listing.value.rootPath,
      path: listing.value.path,
      source: { kind: 'invented' } as unknown as FileViewerDocumentSource,
    })
    grants.setDirectoryEntries(unknown, new Map([
      [entry.entryId, { public: entry, path: entry.path, targetKind: 'file' as const }],
    ]))
    const refused = await viewer.openFileEntry('window-one', unknown, entry.entryId)
    expect(refused).toEqual(expect.objectContaining({ ok: false, code: 'invalid-source' }))
    if (!refused.ok) expect(refused.detail).toContain('Unknown file viewer source')
  })

  it('issues a stream resource only for the owning window', async () => {
    const cwd = await root()
    const path = join(cwd, 'pixel.png')
    await writeFile(path, Buffer.from([137, 80, 78, 71]))
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)
    expect(await viewer.mediaResource('window-two', opened.value.documentId)).toEqual(expect.objectContaining({ ok: false, code: 'wrong-owner' }))
    const resource = await viewer.mediaResource('window-one', opened.value.documentId)
    expect(resource.ok).toBe(true)
    if (resource.ok)
      expect(basename((await viewer.resourceAccess(resource.value.resourceId))!.path)).toBe('pixel.png')
  })

  it('grants a relative raster image of a document until its owner is revoked', async () => {
    const cwd = await root()
    await mkdir(join(cwd, 'assets'))
    await writeFile(join(cwd, 'assets', 'pixel.png'), Buffer.from([137, 80, 78, 71]))
    await writeFile(join(cwd, 'README.md'), '# Readme\n\n![pixel](assets/pixel.png)\n')
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('window-one', 'session-one', cwd, 'README.md')
    if (!opened.ok) throw new Error(opened.detail)

    const linked = await viewer.relativeResource('window-one', opened.value.documentId, 'assets/pixel.png')
    if (!linked.ok) throw new Error(linked.detail)
    expect(linked.value.mimeType).toBe('image/png')
    expect((await viewer.resourceAccess(linked.value.resourceId))?.path).toBe(await realpath(join(cwd, 'assets', 'pixel.png')))

    viewer.revokeOwner('window-one')

    expect(await viewer.text('window-one', opened.value.documentId)).toEqual(expect.objectContaining({ ok: false }))
    expect(await viewer.resourceAccess(linked.value.resourceId)).toBe(null)
  })

  it('saves CRLF with BOM preserving identity and refreshes only its own grant version and size', async () => {
    const cwd = await root()
    const path = join(cwd, 'notes.md')
    await writeFile(path, '\uFEFFline 1\r\nline 2\r\nline 3\r\n')
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('owner-a', 'session-1', cwd, path)
    const other = await viewer.openWorkspace('owner-b', 'session-1', cwd, path)
    if (!opened.ok || !other.ok) throw new Error('open failed')

    const beforeStat = await stat(path)
    const saved = await viewer.save('owner-a', {
      documentId: opened.value.documentId,
      baseVersion: opened.value.contentVersion!,
      text: 'line 1\nEDITED\nline 3\n',
    })
    expect(saved.ok).toBe(true)
    if (!saved.ok) throw new Error(saved.detail)

    const disk = await readFile(path)
    const afterStat = await stat(path)
    expect(disk).toEqual(Buffer.from('\uFEFFline 1\r\nEDITED\r\nline 3\r\n', 'utf8'))
    expect(saved.value.size).toBe(disk.length)
    expect(afterStat.ino).toBe(beforeStat.ino)
    expect(await viewer.version('owner-a', opened.value.documentId)).toEqual({ ok: true, kind: 'unchanged' })
    expect(await viewer.version('owner-b', other.value.documentId)).toEqual({
      ok: true,
      kind: 'changed',
      contentVersion: saved.value.contentVersion,
    })
    expect(await viewer.text('owner-a', opened.value.documentId)).toMatchObject({
      ok: true,
      kind: 'text',
      contentVersion: saved.value.contentVersion,
      text: 'line 1\r\nEDITED\r\nline 3\r\n',
    })
  })

  it('detects external conflict, allows overwrite with currentVersion, and treats identical retry as saved', async () => {
    const cwd = await root()
    const path = join(cwd, 'doc.txt')
    await writeFile(path, 'alpha\nbeta\n')
    const viewer = new FileViewer()
    const opened = await viewer.openWorkspace('owner', 'session-1', cwd, path)
    if (!opened.ok) throw new Error(opened.detail)

    const first = await viewer.save('owner', {
      documentId: opened.value.documentId,
      baseVersion: opened.value.contentVersion!,
      text: 'alpha\nBETA\n',
    })
    if (!first.ok) throw new Error(first.detail)

    // Idempotent repeat of the exact same request after a successful write
    const repeat = await viewer.save('owner', {
      documentId: opened.value.documentId,
      baseVersion: opened.value.contentVersion!,
      text: 'alpha\nBETA\n',
    })
    expect(repeat).toEqual({ ok: true, value: first.value })

    // Foreign write on disk
    await writeFile(path, 'alpha\nEXTERNAL\n')
    const conflict = await viewer.save('owner', {
      documentId: opened.value.documentId,
      baseVersion: first.value.contentVersion,
      text: 'alpha\nMINE\n',
    })
    expect(conflict.ok).toBe(false)
    if (conflict.ok || conflict.code !== 'conflict') throw new Error('expected conflict')
    expect(await readFile(path, 'utf8')).toBe('alpha\nEXTERNAL\n')

    // Overwrite using currentVersion from conflict (V1: must not loop against stale grant version)
    const overwrite = await viewer.save('owner', {
      documentId: opened.value.documentId,
      baseVersion: conflict.currentVersion,
      text: 'alpha\nMINE\n',
    })
    expect(overwrite.ok).toBe(true)
    expect(await readFile(path, 'utf8')).toBe('alpha\nMINE\n')
  })

  it('invalidates a task toggle whose version predates a save', async () => {
    const { viewer, document, request } = await taskDocument()
    const saved = await viewer.save('owner', {
      documentId: document.documentId,
      baseVersion: document.contentVersion!,
      text: '---\njamat: interactive\n---\n# Updated\n- [ ] Ověřit\n',
    })
    expect(saved.ok).toBe(true)
    expect(await viewer.toggleTask('owner', request)).toMatchObject({ ok: false, code: 'document-changed' })
  })

  it('handles empty files, 0-byte writes, and refuses non-editable, over-limit, invalid UTF-8, deleted, read-only, swapped symlink, and wrong owner', async () => {
    const cwd = await root()
    const emptyPath = join(cwd, 'empty.txt')
    await writeFile(emptyPath, '')
    const viewer = new FileViewer()
    const emptyDoc = await viewer.openWorkspace('owner', 'session-1', cwd, emptyPath)
    if (!emptyDoc.ok) throw new Error(emptyDoc.detail)
    const filled = await viewer.save('owner', {
      documentId: emptyDoc.value.documentId,
      baseVersion: emptyDoc.value.contentVersion!,
      text: 'hello\n',
    })
    expect(filled.ok).toBe(true)
    if (!filled.ok) throw new Error(filled.detail)
    const truncated = await viewer.save('owner', {
      documentId: emptyDoc.value.documentId,
      baseVersion: filled.value.contentVersion,
      text: '',
    })
    expect(truncated).toMatchObject({ ok: true, value: { size: 0 } })
    expect((await readFile(emptyPath)).length).toBe(0)

    // Wrong owner
    expect(await viewer.save('foreign', {
      documentId: emptyDoc.value.documentId,
      baseVersion: '0:0',
      text: 'nope',
    })).toMatchObject({ ok: false, code: 'wrong-owner' })

    // Image is not editable
    const imagePath = join(cwd, 'pixel.png')
    await writeFile(imagePath, Buffer.from([137, 80, 78, 71]))
    const imageDoc = await viewer.openWorkspace('owner', 'session-1', cwd, imagePath)
    if (!imageDoc.ok) throw new Error(imageDoc.detail)
    expect(await viewer.save('owner', {
      documentId: imageDoc.value.documentId,
      baseVersion: imageDoc.value.contentVersion!,
      text: 'x',
    })).toMatchObject({ ok: false, code: 'not-editable' })

    // Script log is not editable
    const logPath = join(cwd, 'run.log')
    await writeFile(logPath, 'ok\n')
    const logDoc = await viewer.openScriptLog('owner', 'session-1', 'run-1', logPath)
    if (!logDoc.ok) throw new Error(logDoc.detail)
    expect(await viewer.save('owner', {
      documentId: logDoc.value.documentId,
      baseVersion: logDoc.value.contentVersion!,
      text: 'changed',
    })).toMatchObject({ ok: false, code: 'not-editable' })

    // Over-limit text fails without changing disk
    const smallPath = join(cwd, 'small.txt')
    await writeFile(smallPath, 'ok\n')
    const smallDoc = await viewer.openWorkspace('owner', 'session-1', cwd, smallPath)
    if (!smallDoc.ok) throw new Error(smallDoc.detail)
    expect(await viewer.save('owner', {
      documentId: smallDoc.value.documentId,
      baseVersion: smallDoc.value.contentVersion!,
      text: 'a'.repeat(FileViewerLimits.fullTextBytes + 1),
    })).toMatchObject({ ok: false, code: 'too-large' })
    expect(await readFile(smallPath, 'utf8')).toBe('ok\n')

    // File turned invalid UTF-8 on disk after open
    const badUtf8Path = join(cwd, 'later-bad.txt')
    await writeFile(badUtf8Path, 'valid\n')
    const badDoc = await viewer.openWorkspace('owner', 'session-1', cwd, badUtf8Path)
    if (!badDoc.ok) throw new Error(badDoc.detail)
    await writeFile(badUtf8Path, Buffer.from([0xFF, 0xFE, 0x00]))
    expect(await viewer.save('owner', {
      documentId: badDoc.value.documentId,
      baseVersion: badDoc.value.contentVersion!,
      text: 'replace',
    })).toMatchObject({ ok: false, code: 'not-editable' })

    // Deleted file returns not-found and creates nothing
    const gonePath = join(cwd, 'gone.txt')
    await writeFile(gonePath, 'bye\n')
    const goneDoc = await viewer.openWorkspace('owner', 'session-1', cwd, gonePath)
    if (!goneDoc.ok) throw new Error(goneDoc.detail)
    await rm(gonePath)
    expect(await viewer.save('owner', {
      documentId: goneDoc.value.documentId,
      baseVersion: goneDoc.value.contentVersion!,
      text: 'revive',
    })).toMatchObject({ ok: false, code: 'not-found' })
    await expect(stat(gonePath)).rejects.toThrow()

    // Read-only file returns read-only and leaves bytes intact
    const roPath = join(cwd, 'readonly.txt')
    await writeFile(roPath, 'locked\n')
    const roDoc = await viewer.openWorkspace('owner', 'session-1', cwd, roPath)
    if (!roDoc.ok) throw new Error(roDoc.detail)
    await chmod(roPath, 0o444)
    try {
      expect(await viewer.save('owner', {
        documentId: roDoc.value.documentId,
        baseVersion: roDoc.value.contentVersion!,
        text: 'unlocked\n',
      })).toMatchObject({ ok: false, code: 'read-only' })
      expect(await readFile(roPath, 'utf8')).toBe('locked\n')
    }
    finally { await chmod(roPath, 0o666) }

    // Symlink/junction swapped outside grant root after open
    const outside = await root()
    await writeFile(join(outside, 'secret.txt'), 'outside\n')
    const folder = join(cwd, 'sub')
    await mkdir(folder)
    const insidePath = join(folder, 'secret.txt')
    await writeFile(insidePath, 'inside\n')
    const swappedDoc = await viewer.openWorkspace('owner', 'session-1', cwd, insidePath)
    if (!swappedDoc.ok) throw new Error(swappedDoc.detail)
    await rename(folder, join(cwd, 'sub-moved'))
    await symlink(outside, folder, process.platform === 'win32' ? 'junction' : 'dir')
    expect(await viewer.save('owner', {
      documentId: swappedDoc.value.documentId,
      baseVersion: swappedDoc.value.contentVersion!,
      text: 'pwned\n',
    })).toMatchObject({ ok: false, code: 'invalid-document' })
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('outside\n')
  })
})
