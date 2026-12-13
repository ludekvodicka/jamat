import { z } from 'zod'

import type { AppOperationMap } from '../../../lib-orchestrator/clientApi/appOperationMap'
import { FileViewer } from '../../../lib-orchestrator/fileViewer/fileViewer'
import type { RemoteControlStepResult } from '../../../lib-orchestrator/remoteControl/remoteControlApi.types'
import type { RemoteControlRegistry } from '../../../lib-orchestrator/remoteControl/remoteControlRegistry'
import { RemoteControlZod } from '../../../lib-orchestrator/remoteControl/remoteControlSchemas'
import { SessionDocumentPaths } from '../../../lib-orchestrator/sessionDocuments/sessionDocumentPaths'
import type { SessionDocumentsReader } from '../../../lib-orchestrator/sessionDocuments/sessionDocumentsReader'
import type { SessionDocumentOpened, SessionDocumentsReading } from '../../../lib-orchestrator/sessionDocuments/sessionDocumentsApi.types'
import type { SessionManager } from '../../../lib-orchestrator/sessionManager/sessionManager'
import { SessionTreeHierarchy } from '../../../lib-orchestrator/sessionManager/sessionTreeHierarchy'
import { PathCompare } from '../../../lib-orchestrator/shared/pathCompare'
import type { TerminalDetector } from '../../../lib-orchestrator/terminalDetector/terminalDetector'
import { AgentSessionContext } from '../shared/agentSessionContext'

export interface SessionDocumentsOperationsDeps {
  reader: Pick<SessionDocumentsReader, 'read'>
  sessions: Pick<SessionManager, 'transcriptContext' | 'workingContext' | 'catalogProject' | 'snapshot'>
  viewer: Pick<FileViewer, 'openDetected' | 'release'>
  detector: Pick<TerminalDetector, 'markOpened'>
}

/**
 * `sessions.documents`: the current plan and the `.aidocs/` and `docs/` documents of one session,
 * read from its transcripts (the session toolbar's Documents menu).
 * `sessions.openDocument`: resolves one document of that list for FileViewer. A path the session's
 * list does not hold is refused, so the operation opens no other file.
 */
export class SessionDocumentsOperations {
  private static readonly ownerIdConst = 'session-documents-open'

  private readonly reader: SessionDocumentsOperationsDeps['reader']
  private readonly sessions: SessionDocumentsOperationsDeps['sessions']
  private readonly viewer: SessionDocumentsOperationsDeps['viewer']
  private readonly detector: SessionDocumentsOperationsDeps['detector']

  constructor(deps: SessionDocumentsOperationsDeps) {
    this.reader = deps.reader
    this.sessions = deps.sessions
    this.viewer = deps.viewer
    this.detector = deps.detector
  }

  register(registry: Pick<RemoteControlRegistry, 'registrar'>): void {
    const op = registry.registrar<AppOperationMap>()
    op('sessions.documents', {
      kind: 'read',
      description: "The current plan and the .aidocs and docs documents a session wrote, read or was told about, from the session's own transcripts.",
      input: z.strictObject({ sessionId: RemoteControlZod.text(128) }),
      run: async (body) => ({ ok: true, value: await this.documents(body.sessionId) }),
    })
    op('sessions.openDocument', {
      kind: 'write',
      description: "Open one document of a session's document list in FileViewer.",
      input: z.strictObject({ sessionId: RemoteControlZod.text(128), path: RemoteControlZod.text(4_096) }),
      run: async (body) => this.open(body.sessionId, body.path),
    })
  }

  private async documents(sessionId: string): Promise<SessionDocumentsReading> {
    const context = await AgentSessionContext.of(this.sessions, sessionId)
    if (!context.ok) return { kind: 'none', reason: context.reason }
    const working = await this.sessions.workingContext(sessionId)
    const catalog = await this.sessions.catalogProject(sessionId)
    const info = this.sessions.snapshot().sessions.find((session) => session.sessionId === sessionId)
    return this.reader.read({
      agentId: context.value.agentId,
      nativeSessionId: context.value.nativeSessionId,
      transcriptCwd: context.value.cwd,
      cwd: working.ok ? working.value.cwd : context.value.cwd,
      projectRoot: catalog.ok ? catalog.value : null,
      sessionPlan: info === undefined ? null : SessionTreeHierarchy.planOf(info)?.path ?? null,
    })
  }

  private async open(sessionId: string, path: string): Promise<RemoteControlStepResult<SessionDocumentOpened>> {
    const reading = await this.documents(sessionId)
    if (reading.kind !== 'ok') return { ok: false, error: { code: 'not-found', detail: reading.reason } }
    const { plan, written, referenced } = reading.documents
    const wanted = PathCompare.comparable(path)
    const document = [...plan === null ? [] : [plan.document], ...written, ...referenced]
      .find((candidate) => PathCompare.comparable(candidate.path) === wanted)
    if (document === undefined)
      return { ok: false, error: { code: 'not-found', detail: `${path} is not a document of this session` } }
    const opened = await this.viewer.openDetected(SessionDocumentsOperations.ownerIdConst, sessionId, null, document.path)
    if (!opened.ok) return { ok: false, error: { code: 'operation-failed', detail: opened.detail } }
    try {
      this.detector.markOpened(opened.value.path, 'file')
      return {
        ok: true,
        value: {
          source: opened.value.source,
          // The plan button keys its file the same way, so both open one split item.
          documentKey: FileViewer.panelKeyOf(document.folder === SessionDocumentPaths.planFolderConst ? 'plan' : 'document', opened.value.path),
          title: opened.value.name,
        },
      }
    }
    finally {
      this.viewer.release(SessionDocumentsOperations.ownerIdConst, opened.value.documentId)
    }
  }
}
