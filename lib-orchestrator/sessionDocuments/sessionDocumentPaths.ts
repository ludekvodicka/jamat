import { isAbsolute, relative, resolve, sep } from 'node:path'

import { PathCompare } from '../shared/pathCompare'
import type { SessionDocumentArea } from './sessionDocumentsApi.types'

/** Where a document lies: its folder and whether it was archived to `.aidocs/completed/`. */
export interface SessionDocumentPlace {
  area: SessionDocumentArea
  folder: string
  completed: boolean
}

/**
 * The path rules of session documents: which files count as documents, which folder they belong
 * to, and how a path a transcript names (absolute, relative, Git Bash `/q/...`) becomes a file.
 * Pure: no file system access.
 */
export class SessionDocumentPaths {
  static readonly planFolderConst = 'plans'
  private static readonly extensionsConst: ReadonlySet<string> = new Set(['md', 'mdext', 'markdown', 'html'])
  /** Disposable `.aidocs` folders: logs, intermediate data and screenshots are no documents. */
  private static readonly excludedAidocsConst: ReadonlySet<string> = new Set(['temp', 'screenshots'])
  private static readonly excludedSegmentsConst: ReadonlySet<string> = new Set(['node_modules', '.git', '.svn', '.checkpoints'])
  /**
   * A document path inside free text (a prompt, a shell command): characters a path keeps, up to an
   * `.aidocs` or `docs` segment, then up to a document extension. Quotes, brackets, `=`, `*` and
   * whitespace end it, so a glob or a `--plan=` prefix is never part of the name.
   */
  private static readonly textPathPatternConst =
    /[^\s"'`<>|;&()[\]{}*?=,]*?(?:\.aidocs|docs)[\\/][^\s"'`<>|;&()[\]{}*?=,]*?\.(?:mdext|markdown|md|html)(?![A-Za-z0-9_-])/gi
  /** Cheap test before a transcript line is parsed at all. */
  private static readonly linePatternConst = /\.aidocs|docs[\\/]/i

  static mayName(line: string): boolean {
    return SessionDocumentPaths.linePatternConst.test(line)
  }

  /** Every document-like path a piece of text names, as written. */
  static namesIn(text: string): string[] {
    return [...text.matchAll(SessionDocumentPaths.textPathPatternConst)].map((match) => match[0])
  }

  /**
   * An absolute path for a name a transcript gave, read against `cwd`; null for a name that cannot
   * be one (empty, home-relative, a URL). Git Bash `/q/a` is `Q:/a` on Windows.
   */
  static absoluteOf(name: string, cwd: string, platform: NodeJS.Platform = process.platform): string | null {
    let value = name.trim()
    if (value === '' || value.startsWith('~') || /^[a-z][a-z0-9+.-]+:\/\//i.test(value)) return null
    if (platform === 'win32') {
      const bash = /^\/([A-Za-z])(?:\/|$)/.exec(value)
      if (bash !== null) value = `${bash[1]!.toUpperCase()}:/${value.slice(3)}`
    }
    return isAbsolute(value) ? resolve(value) : resolve(cwd, value)
  }

  /** The place of a document, or null for a file that is no document. */
  static placeOf(path: string): SessionDocumentPlace | null {
    const segments = path.replace(/\\/g, '/').split('/').filter((segment) => segment !== '')
    const name = segments.at(-1)
    if (name === undefined) return null
    const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
    if (!SessionDocumentPaths.extensionsConst.has(extension)) return null
    const lower = segments.map((segment) => segment.toLowerCase())
    if (lower.some((segment) => SessionDocumentPaths.excludedSegmentsConst.has(segment))) return null
    const aidocs = lower.lastIndexOf('.aidocs')
    if (aidocs >= 0) {
      const inner = segments.slice(aidocs + 1, -1)
      const completed = inner[0]?.toLowerCase() === 'completed'
      const folder = (completed ? inner[1] : inner[0]) ?? '.aidocs'
      if (SessionDocumentPaths.excludedAidocsConst.has(folder.toLowerCase())) return null
      return { area: 'aidocs', folder, completed }
    }
    const docs = lower.lastIndexOf('docs')
    if (docs < 0 || docs === segments.length - 1) return null
    const inner = segments.slice(docs + 1, -1)
    return { area: 'docs', folder: inner.length === 0 ? 'docs' : `docs/${inner[0]}`, completed: false }
  }

  /**
   * Where a document that is gone may be now: `.aidocs/<folder>/...` is archived to
   * `.aidocs/completed/<folder>/...` with the same subtree.
   */
  static archivedOf(path: string): string | null {
    const normalized = path.replace(/\\/g, '/')
    const match = /\/\.aidocs\/(?!completed\/)/i.exec(normalized)
    if (match === null) return null
    const at = match.index + match[0].length
    return resolve(`${normalized.slice(0, at)}completed/${normalized.slice(at)}`)
  }

  /** `path` relative to the first root that holds it, with forward slashes; `path` itself outside every root. */
  static labelOf(path: string, roots: readonly string[]): string {
    const root = roots.find((candidate) => PathCompare.isInside(candidate, path) && PathCompare.comparable(candidate) !== PathCompare.comparable(path))
    return (root === undefined ? path : relative(root, path)).split(sep).join('/')
  }
}
