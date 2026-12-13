import type { FileViewerDocumentSource } from '../fileViewer/fileViewerApi.types'

/** `.aidocs/` (AI workflow documents) or `docs/` (durable project documents). */
export type SessionDocumentArea = 'aidocs' | 'docs'

/** One document a session wrote or referenced, as it is on disk now. */
export interface SessionDocument {
  /** Absolute, as on disk now: a document moved to `.aidocs/completed/` is found there. */
  path: string
  /** Relative to the session's project (or its directory), with forward slashes; absolute outside both. */
  label: string
  area: SessionDocumentArea
  /** The `.aidocs` subfolder (`plans`, `research`, `ideas`, ...), `.aidocs` for a file at its root, or `docs`, `docs/architecture`, ... */
  folder: string
  /** The document lies under `.aidocs/completed/`. */
  completed: boolean
  /** The last time a tool of the session wrote it, or null. */
  writtenAt: number | null
  /** The last time the session read it, or a prompt or a shell command named it, or null. */
  referencedAt: number | null
}

/**
 * Where the current plan comes from: the session's own plan or ticket facet, the plan the session
 * wrote last, or the plan it read or was told about last.
 */
export type SessionDocumentPlanSource = 'session' | 'written' | 'referenced'

export interface SessionDocuments {
  plan: { document: SessionDocument; source: SessionDocumentPlanSource } | null
  /** Documents a tool of the session (or a sub-agent) wrote, the most recent first. */
  written: SessionDocument[]
  /** `.aidocs` documents the session only read or was told about, the most recent first. */
  referenced: SessionDocument[]
}

export type SessionDocumentsReading =
  | { kind: 'ok'; documents: SessionDocuments }
  | { kind: 'none'; reason: string }

/** What opens one document of the list in FileViewer. */
export interface SessionDocumentOpened {
  source: FileViewerDocumentSource
  documentKey: string
  title: string
}
