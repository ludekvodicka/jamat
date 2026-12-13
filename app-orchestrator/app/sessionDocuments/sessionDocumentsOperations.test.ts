import { beforeEach, describe, expect, it } from 'vitest'

import { FileViewer } from '../../../lib-orchestrator/fileViewer/fileViewer'
import type { SessionDocumentsContext } from '../../../lib-orchestrator/sessionDocuments/sessionDocumentsReader'
import type { SessionDocument, SessionDocumentsReading } from '../../../lib-orchestrator/sessionDocuments/sessionDocumentsApi.types'
import type { SessionInfo } from '../../../lib-orchestrator/sessionManager/sessionManagerApi.types'
import { RegistryBench } from '../remoteControl/fixtures/registryBench'
import { SessionDocumentsOperations, type SessionDocumentsOperationsDeps } from './sessionDocumentsOperations'

describe('app-orchestrator/app/sessionDocuments/sessionDocumentsOperations', () => {
  const planConst: SessionDocument = {
    path: 'C:/work/p/.aidocs/plans/a.md', label: '.aidocs/plans/a.md', area: 'aidocs', folder: 'plans', completed: false,
    writtenAt: 2, referencedAt: null,
  }
  const ideaConst: SessionDocument = { ...planConst, path: 'C:/work/p/.aidocs/ideas/b.md', label: '.aidocs/ideas/b.md', folder: 'ideas' }
  const readingConst: SessionDocumentsReading = {
    kind: 'ok',
    documents: { plan: { document: planConst, source: 'written' }, written: [planConst, ideaConst], referenced: [] },
  }
  let reads: SessionDocumentsContext[]
  let opened: string[]
  let released: string[]
  let bench: RegistryBench

  function deps(): SessionDocumentsOperationsDeps {
    const info = { sessionId: 'agent-1', source: { kind: 'plan', path: 'C:/work/p/.aidocs/plans/facet.md', label: 'T2', caller: null } } as unknown as SessionInfo
    return {
      reader: { read: async (context) => { reads.push(context); return readingConst } },
      sessions: {
        transcriptContext: async (sessionId: string) => sessionId === 'agent-1'
          ? { ok: true as const, value: { agentId: 'claude' as const, cwd: 'C:/transcripts', nativeSessionId: 'n1', launchModel: null, startedAt: 1 } }
          : { ok: false as const, code: 'unknown-session' as const, detail: `Session ${sessionId} does not exist` },
        workingContext: async () => ({ ok: true as const, value: { sessionId: 'agent-1', cwd: 'C:/work/p/wt', agent: null, worktree: null } }),
        catalogProject: async () => ({ ok: true as const, value: 'C:/work/p' }),
        snapshot: () => ({ sessions: [info] }) as never,
      },
      viewer: {
        openDetected: async (_owner: string, sessionId: string, _cwd: string | null, path: string) => {
          opened.push(path)
          return { ok: true as const, value: { documentId: 'd1', documentKey: 'k', source: { kind: 'detected' as const, sessionId, path }, path, name: 'a.md', size: 1, contentVersion: null, kind: { kind: 'text' as const }, modes: [] } }
        },
        release: (_owner: string, documentId: string) => { released.push(documentId) },
      },
      detector: { markOpened: () => {} },
    }
  }

  beforeEach(() => {
    bench = new RegistryBench()
    reads = []
    opened = []
    released = []
    new SessionDocumentsOperations(deps()).register(bench.registry)
  })

  it('reads the transcript of the session where it works, with its project and its facet plan', async () => {
    expect(await bench.call('sessions.documents', { sessionId: 'agent-1' })).toEqual({ ok: true, value: readingConst })
    expect(reads).toEqual([{
      agentId: 'claude', nativeSessionId: 'n1', transcriptCwd: 'C:/transcripts', cwd: 'C:/work/p/wt',
      projectRoot: 'C:/work/p', sessionPlan: 'C:/work/p/.aidocs/plans/facet.md',
    }])
  })

  it('answers none for an unknown session and reads nothing', async () => {
    expect(await bench.call('sessions.documents', { sessionId: 'nobody' }))
      .toEqual({ ok: true, value: { kind: 'none', reason: 'Session nobody does not exist' } })
    expect(reads).toEqual([])
  })

  it('opens a listed document under the key the plan button uses for a plan, and releases the grant', async () => {
    const answer = await bench.call('sessions.openDocument', { sessionId: 'agent-1', path: planConst.path })
    expect(answer).toEqual({ ok: true, value: {
      source: { kind: 'detected', sessionId: 'agent-1', path: planConst.path },
      documentKey: FileViewer.panelKeyOf('plan', planConst.path),
      title: 'a.md',
    } })
    expect(released).toEqual(['d1'])
    await bench.call('sessions.openDocument', { sessionId: 'agent-1', path: ideaConst.path })
    expect(opened).toEqual([planConst.path, ideaConst.path])
  })

  it('refuses a path the session list does not hold', async () => {
    const answer = await bench.call('sessions.openDocument', { sessionId: 'agent-1', path: 'C:/work/p/src/secret.ts' })
    expect(answer).toMatchObject({ ok: false, error: { code: 'not-found' } })
    expect(opened).toEqual([])
  })
})
