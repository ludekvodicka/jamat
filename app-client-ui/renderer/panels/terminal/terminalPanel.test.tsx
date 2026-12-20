import type { RemoteChangesRequest, RemoteFileRequest } from "../../../../lib-orchestrator/remoteControl/remoteContentApi.types"
import { CommitOpenStore } from "../../versioning/commitOpenStore"
import { UncommittedStore } from "../../versioning/uncommittedStore"
import type { SessionUncommittedEntry } from "../../../../lib-orchestrator/sessionUncommitted/sessionUncommitted.types"
import { act, cleanup, fireEvent, render, type RenderResult, waitFor, within } from "@testing-library/react"
import type { IDockviewPanelProps } from "dockview"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type {
  FileChangesWorkingTreeSnapshot,
  FileChangesWorkingTreeSource,
} from "../../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"
import type {
  FileViewerDirectory,
  FileViewerDocument,
  FileViewerDocumentSource,
} from "../../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import type {
  SessionInfo,
  SessionsSnapshot,
  TerminalFrame,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  RemoteConnectionsSnapshot,
} from "../../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import type {
  TerminalDetection,
} from "../../../../lib-orchestrator/terminalDetector/terminalDetectorApi.types"
import type {
  SessionTranscriptReading,
} from "../../../../lib-orchestrator/sessionTranscriptReader/sessionTranscriptReaderApi.types"
import type { AppClientUiBridge, IpcResult } from "../../../shared/appClientUiIpc"
import type { DirectoryNote, DirectoryNotesImportResult } from "../../../shared/directoryNotes"
import type { SplitPinRecord } from "../../../shared/splitPinsState"
import type { TerminalSplitPinsStore } from "./split/useTerminalSplitPins"
import { AgentSettingsStore } from "../../contextCompaction/agentSettingsStore"
import { SessionCompact } from "../../contextCompaction/sessionCompact"
import { SnapshotStore } from "../../ipc/snapshotStore"
import { SessionNodeState } from "../../views/sessionsTree/sessionNodeState"
import { SessionModelStore } from "../../sessionModel/sessionModelStore"
import { SessionRefreshRegistry } from "../../shell/sessionRefreshRegistry"
import { TerminalDraftRegistry } from "../../shell/terminalDraftRegistry"
import { TerminalInputRegistry } from "../../shell/terminalInputRegistry"
import { SessionsFixtures } from "../../sessions/fixtures/sessionsFixtures"
import { PanelFileToolsRegistry } from "../../fileViewer/panelFileToolsRegistry"
import { PanelFocusRegistry } from "../../shell/panelFocusRegistry"
import { PanelHistoryRegistry } from "../../shell/panelHistoryRegistry"
import type { PanelOpenOutcome } from "../../shell/appShell.types"
import { SessionsMarksStore } from "../../sessions/sessionsMarksStore"
import { SessionDrag } from "../../sessions/sessionDrag"
import { TabDecorationsStore } from "../../widgets/tabs/tabDecorations"
import { TabDecorationsProvider } from "../../widgets/tabs/tabDecorationsContext"
import { PanelSplitParams, type PanelSplitFileItem } from "../../widgets/tabs/panelSplit"
import { TerminalHeldOutput } from "./attach/terminalHeldOutput"
import { TerminalPanel, type TerminalPanelProps } from "./terminalPanel"
import { CommandRegistry } from "../../commands/commandRegistry"
import { ControlBridgeFixture } from "../../ipc/fixtures/controlBridgeFixture"

const xtermMock = vi.hoisted(() => ({
  focuses: 0,
  /** Every byte this surface handed the parser, which is the cost a hidden panel does not pay. */
  writes: [] as string[],
  resets: 0,
  /** What xterm hands a keystroke to, so a test can type. */
  data: null as ((data: string) => void) | null,
}))

vi.mock("@xterm/xterm", () => ({
  Terminal: class
  {
    cols = 80
    rows = 24
    readonly parser = { registerOscHandler: (): void => {} }
    /** The width table the surface registers on every terminal it opens. */
    readonly unicode = { activeVersion: "6" }
    /** Enough for a right click to be scanned: jsdom lays nothing out, so the scan finds no cell. */
    readonly buffer = {
      active: { getLine: (): undefined => undefined, type: "normal" as const, viewportY: 0, length: 0 },
    }
    /** Read per wheel event by the repeat the attachment installs. */
    attachCustomKeyEventHandler(): void {}
    attachCustomWheelEventHandler(): void {}
    onData(handler: (data: string) => void): void { xtermMock.data = handler }
    onSelectionChange(): void {}
    getSelection(): string { return "" }
    clearSelection(): void {}
    loadAddon(): void {}
    open(): void {}
    reset(): void { xtermMock.resets += 1 }
    resize(): void {}
    scrollLines(): void {}
    write(data: string, complete?: () => void): void { xtermMock.writes.push(data); complete?.() }
    dispose(): void {}
    focus(): void { xtermMock.focuses += 1 }
  },
}))

vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit(): void {} } }))

const commitPanePortsSeen: unknown[] = []

/** The focus target and nothing else: the dialog's own reads have their own test. */
vi.mock("../../versioning/commitPane", () => ({
  CommitPane: (props: { item: { vcs: string }; ports?: unknown; onClose?: () => void }) =>
  {
    commitPanePortsSeen.push(props.ports)
    return (
      <section className="commit-pane" tabIndex={-1} aria-label={`${props.item.vcs.toUpperCase()} commit dialog`}>
        <button type="button" onClick={props.onClose}>Close commit</button>
      </section>
    )
  },
}))

/** The one dockview event this panel listens to, and the id its decorations are published under. */
class PanelApiFake
{
  private readonly active: ((event: { isActive: boolean }) => void)[] = []
  /** Visibility is the other half of dockview's panel api: a split shows two, one of them active. */
  private readonly visibility: ((event: { isVisible: boolean }) => void)[] = []
  private readonly parameterChanges: ((params: Record<string, unknown>) => void)[] = []
  private parameters: Record<string, unknown> = {}
  startsVisible = true

  /** A tab opened by the launcher is active before its content mounts, so it fires no event. */
    private readonly panelId: string
  private isActiveNow: boolean
constructor(panelId: string, startsActive = false)
{
    this.panelId = panelId
    this.isActiveNow = startsActive
  }

  props(params: Record<string, unknown>): IDockviewPanelProps
  {
    this.parameters = params
    const fake = this
    return {
      api: {
        id: this.panelId,
        get isActive() { return fake.isActiveNow },
        isVisible: this.startsVisible,
        setActive: () => this.activate(),
        getParameters: () => this.parameters,
        updateParameters: (next: Record<string, unknown>) => this.writeParameters(next),
        onDidParametersChange: (listener: (params: Record<string, unknown>) => void) =>
        {
          this.parameterChanges.push(listener)
          return {
            dispose: () =>
            {
              const at = this.parameterChanges.indexOf(listener)
              if (at >= 0) this.parameterChanges.splice(at, 1)
            },
          }
        },
        onDidActiveChange: (listener: (event: { isActive: boolean }) => void) =>
        {
          this.active.push(listener)
          return {
            dispose: () =>
            {
              const at = this.active.indexOf(listener)
              if (at >= 0) this.active.splice(at, 1)
            },
          }
        },
        onDidVisibilityChange: (listener: (event: { isVisible: boolean }) => void) =>
        {
          this.visibility.push(listener)
          return {
            dispose: () =>
            {
              const at = this.visibility.indexOf(listener)
              if (at >= 0) this.visibility.splice(at, 1)
            },
          }
        },
      },
      containerApi: {},
      params,
    } as unknown as IDockviewPanelProps
  }

  activate(): void
  {
    this.emitActive(true)
  }

  emitActive(isActive: boolean): void
  {
    this.isActiveNow = isActive
    act(() =>
    {
      for (const listener of [...this.active]) listener({ isActive })
    })
  }

  emitVisibility(isVisible: boolean): void
  {
    act(() =>
    {
      for (const listener of [...this.visibility]) listener({ isVisible })
    })
  }

  listenerCount(): number
  {
    return this.active.length
  }

  paramsValue(): Record<string, unknown>
  {
    return this.parameters
  }

  writeParameters(next: Record<string, unknown>): void
  {
    this.parameters = next
    for (const listener of [...this.parameterChanges]) listener(next)
  }
}

class TerminalPanelTest
{
  /** One frame of output, which is all a held-output case needs to be about. */
  static data(delta: string): TerminalFrame
  {
    return {
      type: "terminal.data",
      runtimeSessionId: "session-1",
      generation: 1,
      outputEpoch: 1,
      delta,
      outputSeq: delta.length,
      lastOutputAt: 0,
    }
  }
}

class TerminalPanelFixtures
{
  static document(
    path: string,
    documentId: string,
    source: FileViewerDocumentSource = { kind: "workspace", sessionId: "session-1", path },
  ): FileViewerDocument
  {
    return {
      documentId,
      documentKey: `key:${path}`,
      source,
      path,
      name: path.split(/[/\\]/).at(-1) ?? "file",
      size: 10,
      contentVersion: "10:1",
      kind: { kind: "text" },
      modes: ["raw", "diff"],
    }
  }

  static workingTree(): FileChangesWorkingTreeSnapshot
  {
    return {
      snapshotId: "working-tree-snapshot",
      sessionId: "session-1",
      createdAt: 1,
      externalRoots: [],
      source: {
        requested: null,
        selected: "checkpoint",
        available: ["checkpoint", "svn"],
        fallbackReason: null,
      },
      defaultBaseline: {
        baselineId: "working-tree-baseline",
        kind: "git-head",
        label: "Checkpoint HEAD",
        revision: "HEAD",
        createdAt: null,
      },
      entries: [{
        fileId: "report-file",
        path: "C:/work/report.ts",
        displayPath: "report.ts",
        nodeKind: "file",
        location: "workspace",
        status: "modified",
        previousPath: null,
        previousDisplayPath: null,
        modifiedAt: 1,
        sources: ["vcs"],
        gitState: null,
      }],
      warnings: [],
    }
  }

  static directory(): FileViewerDirectory
  {
    return {
      directoryId: "root-directory",
      rootPath: "C:/work",
      path: "C:/work",
      relativePath: "",
      canGoParent: false,
      entries: [{
        entryId: "report-entry",
        name: "report.ts",
        path: "C:/work/report.ts",
        nodeKind: "file",
        targetKind: "file",
        size: 10,
        modifiedAt: 1,
        openable: true,
        detail: null,
      }],
      truncated: false,
    }
  }

  static splitItem(
    index: number,
    baselineHint?: PanelSplitFileItem["baselineHint"],
  ): PanelSplitFileItem
  {
    const path = `C:/work/file-${index}.ts`
    return {
      kind: "file",
      key: `key:${path}`,
      title: `file-${index}.ts`,
      source: { kind: "workspace", sessionId: "session-1", path },
      baselineHint,
    }
  }
}

describe("app-client-ui/renderer/panels/terminal/terminalPanel", () =>
{
  let serve: ((attachId: string, frame: TerminalFrame) => void) | null = null
  /**
   * Every subscription, not just the last: two panels open beside each other is the case that shows
   * a registration belongs to ONE session, and a single-listener stub would leave the first of them
   * waiting for a frame it never sees.
   */
  let listeners: ((attachId: string, frame: TerminalFrame) => void)[] = []
  let remoteListeners: ((endpointId: string, attachId: string, frame: TerminalFrame) => void)[] = []
  let attachId: string | null = null
  let attachIds: string[] = []
  let remoteAttachCalls: { endpointId: string; attachId: string; sessionId: string }[] = []
  /** The bytes that left, and which attach carried them. */
  let inputCalls: { attachId: string; data: string }[] = []
  let store: TabDecorationsStore
  /** What the next attach is answered with, and what a reopen is answered with. */
  let attachAnswer: { ok: true } | { ok: false; code: string; detail: string } = { ok: true }
  let reopenAnswer: { ok: true; value: undefined } | { ok: false; code: string; detail: string } =
    { ok: true, value: undefined }
  /** The channel itself failing, which is not the same as the handler answering with a refusal. */
  let reopenRejects: string | null = null
  let reopened: string[] = []
  let remoteReopened: { endpointId: string; sessionId: string }[] = []
  let remoteAttachAnswer:
    | { ok: true; value: { attachId: string; sessionId: string } }
    | { ok: false; error: { code: string; detail: string } }
  let fileChangesReads = 0
  let workingTreeReads: (FileChangesWorkingTreeSource | null)[]
  let workingTreeAnswer: unknown
  let changedDocument: FileViewerDocument
  let restoredSources: FileViewerDocumentSource[]
  let releasedDocuments: string[]
  let rootDirectoryReads: string[]
  let directory: FileViewerDirectory
  /** What each `detect()` in turn answers with, so two right clicks can find different things. */
  let detections: TerminalDetection[][] = []
  let terminalFileOpens: { requestId: string; detectionId: string }[] = []
  let transcriptReads: string[] = []
  let transcriptAnswer: SessionTranscriptReading = {
    kind: "none",
    code: "transcript-not-found",
    reason: "nothing was written",
  }
  let fileChangesAnswer: unknown = {
    ok: false as const,
    code: "invalid-context",
    detail: "no repository here",
  }
  let detectCalls = 0
  /** What the Notes tab reads, writes and imports, per session. */
  let notesReads: string[] = []
  let notesSaves: { sessionId: string; notes: readonly DirectoryNote[] }[] = []
  let notesStored: readonly DirectoryNote[] = [{ text: "" }]
  let notesImports: string[] = []
  let importAnswer: DirectoryNotesImportResult = { kind: "empty" }
  /** The usage-limit popup's answers, as the orchestrator received them. */
  let limitActs: unknown[] = []
  let notifyActs: unknown[] = []
  let notifyActionHandler: ((body: { sessionId: string; id: string; action: string; clearDraft?: string }) => Promise<IpcResult<{ ok: true; draft?: string | null; outcome?: string }>>) | null = null
  let clipboardWrites: string[] = []
  let clipboardAnswer: IpcResult<void> = { ok: true, value: undefined }

  function installBridge(): void
  {
    const bridge = {
      control: ControlBridgeFixture.routes({
        "sessions.limitRecovery": {
          value: (body: unknown) =>
          {
            limitActs.push(body)
            return Promise.resolve({ ok: true as const, value: {} })
          },
        },
        "sessions.notifyAction": {
          value: (body: { sessionId: string; id: string; action: string; clearDraft?: string }) =>
          {
            notifyActs.push(body)
            if (notifyActionHandler !== null) return notifyActionHandler(body)
            if (body.action === "read-draft") return Promise.resolve({ ok: true as const, value: { ok: true as const, draft: "my draft" } })
            if (body.action === "dismiss") return Promise.resolve({ ok: true as const, value: { ok: true as const, outcome: "dismissed" } })
            return Promise.resolve({ ok: true as const, value: { ok: true as const, outcome: "delivered" } })
          },
        },
        "sessions.reopen": {
          library: (body: { session: { sessionId: string } }) =>
          {
            reopened.push(body.session.sessionId)
            if (reopenRejects !== null) return Promise.reject(new Error(reopenRejects))
            return Promise.resolve({ ok: true as const, value: reopenAnswer })
          },
        },
        "sessions.transcript": {
          value: (body: { session: { sessionId: string } }) =>
          {
            transcriptReads.push(body.session.sessionId)
            return Promise.resolve({
              ok: true as const,
              value: { sessionId: body.session.sessionId, transcriptContentUntrusted: true, reading: transcriptAnswer },
            })
          },
        },
        "sessions.reference": {
          library: (body: { session: { sessionId: string } }) =>
            Promise.resolve({ ok: true as const, value: { ok: true as const, value: { text: `reference of ${body.session.sessionId}` } } }),
        },
        "directoryNotes.get": {
          library: (body: { sessionId: string }) =>
          {
            notesReads.push(body.sessionId)
            return Promise.resolve({
              ok: true as const,
              value: { ok: true as const, value: { directory: "C:/work", notes: notesStored } },
            })
          },
        },
        "directoryNotes.save": {
          library: (body: { sessionId: string; notes: readonly DirectoryNote[] }) =>
          {
            notesSaves.push({ sessionId: body.sessionId, notes: body.notes })
            return Promise.resolve({ ok: true as const, value: { ok: true as const } })
          },
        },
        "directoryNotes.importPrompt": {
          value: (body: { sessionId: string }) =>
          {
            notesImports.push(body.sessionId)
            return Promise.resolve({ ok: true as const, value: importAnswer })
          },
        },
      }),
      terminal: {
        attach: (id: string) =>
        {
          attachId = id
          attachIds.push(id)
          return Promise.resolve({ ok: true as const, value: attachAnswer })
        },
        input: (id: string, data: string) =>
        {
          inputCalls.push({ attachId: id, data })
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        resize: () => Promise.resolve({ ok: true as const, value: undefined }),
        // Every local attach now hands its geometry over when it stops being looked at.
        active: () => Promise.resolve({ ok: true as const, value: undefined }),
        detach: () => Promise.resolve({ ok: true as const, value: undefined }),
      },
      remote: {
        reopenSession: (endpointId: string, sessionId: string) =>
        {
          remoteReopened.push({ endpointId, sessionId })
          return Promise.resolve({
            ok: true as const,
            value: {
              protocol: "appjamat-v3-control.v1" as const,
              requestId: "remote-reopen",
              operation: "sessions.reopen" as const,
              operationId: null,
              ok: true as const,
              value: { sessionId },
            },
          })
        },
        terminalAttach: (endpointId: string, id: string, spec: { sessionId: string }) =>
        {
          remoteAttachCalls.push({ endpointId, attachId: id, sessionId: spec.sessionId })
          const answer = remoteAttachAnswer.ok
            ? { ok: true as const, value: { attachId: id, sessionId: spec.sessionId } }
            : remoteAttachAnswer
          return Promise.resolve({ ok: true as const, value: answer })
        },
        terminalInput: () => Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: {} },
        }),
        terminalResize: () => Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: {} },
        }),
        terminalActive: () => Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: {} },
        }),
        terminalDetach: () => Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: {} },
        }),
      },
      clipboard: {
        writeText: (text: string) =>
        {
          clipboardWrites.push(text)
          return Promise.resolve(clipboardAnswer)
        },
      },
      // The panel's file-changes read, which the post-mortem block is handed rather than repeating.
      fileChanges: {
        list: () =>
        {
          fileChangesReads += 1
          return Promise.resolve({ ok: true as const, value: fileChangesAnswer })
        },
        workingTree: (_sessionId: string, source: FileChangesWorkingTreeSource | null) =>
        {
          workingTreeReads.push(source)
          return Promise.resolve({ ok: true as const, value: workingTreeAnswer })
        },
        openFile: () => Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: changedDocument },
        }),
        diff: () => Promise.resolve({
          ok: true as const,
          value: {
            ok: true as const,
            kind: "source-unavailable" as const,
            detail: "not needed by this test",
          },
        }),
      },
      fileViewer: {
        restore: (source: FileViewerDocumentSource) =>
        {
          restoredSources.push(source)
          return Promise.resolve({
            ok: true as const,
            value: {
              ok: true as const,
              value: TerminalPanelFixtures.document(
                source.path,
                `restored-${restoredSources.length}`,
                source,
              ),
            },
          })
        },
        text: () => Promise.resolve({
          ok: true as const,
          value: {
            ok: true as const,
            kind: "text" as const,
            text: "restored body",
            contentVersion: "10:1",
          },
        }),
        // Every open document is polled by useFileViewerFreshness on a timer, so a mock that leaves
        // this out is not merely incomplete: once a test in this file runs longer than one poll
        // interval, the timer calls a method that is not there, the TypeError becomes an unhandled
        // rejection, and the test that happened to be running fails for a reason that has nothing
        // to do with it. That is what turned the eight-file split case red on the push gate.
        version: () => Promise.resolve({
          ok: true as const,
          value: { ok: true as const, kind: "unchanged" as const },
        }),
        release: (documentId: string) =>
        {
          releasedDocuments.push(documentId)
          return Promise.resolve({ ok: true as const, value: undefined })
        },
        rootDirectory: (sessionId: string) =>
        {
          rootDirectoryReads.push(sessionId)
          return Promise.resolve({
            ok: true as const,
            value: { ok: true as const, value: directory },
          })
        },
        openEntry: () => Promise.resolve({
          ok: true as const,
          value: { ok: true as const, value: changedDocument },
        }),
        relativeResource: () => Promise.resolve({
          ok: true as const,
          value: { ok: false as const, code: "invalid-reference" as const, detail: "not needed" },
        }),
        openExternal: () => Promise.resolve({ ok: true as const, value: undefined }),
      },
      terminalMenu: {
        detect: () =>
        {
          detectCalls += 1
          return Promise.resolve({
            ok: true as const,
            value: { requestId: `request-${detectCalls}`, detections: detections.shift() ?? [] },
          })
        },
        openFile: (requestId: string, detectionId: string) =>
        {
          terminalFileOpens.push({ requestId, detectionId })
          return Promise.resolve({
            ok: true as const,
            value: { ok: true as const, value: changedDocument },
          })
        },
      },
      onDirectoryNotesChanged: () => () => undefined,
      onTerminalFrame: (callback: (id: string, frame: TerminalFrame) => void) =>
      {
        listeners.push(callback)
        serve = callback
        return () =>
        {
          listeners = listeners.filter((listener) => listener !== callback)
          serve = listeners.at(-1) ?? null
        }
      },
      onRemoteTerminalFrame: (callback: (
        endpointId: string,
        id: string,
        frame: TerminalFrame,
      ) => void) =>
      {
        remoteListeners.push(callback)
        return () =>
        {
          remoteListeners = remoteListeners.filter((listener) => listener !== callback)
        }
      },
    }
    ;(window as unknown as { appClient: AppClientUiBridge })
      .appClient = bridge as unknown as AppClientUiBridge
  }

  let refresh: SessionRefreshRegistry
  let inputs: TerminalInputRegistry
  let drafts: TerminalDraftRegistry
  let panelFocus: PanelFocusRegistry
  let panelHistory: PanelHistoryRegistry
  let sessions: SnapshotStore<SessionsSnapshot>
  let remoteSessions: SnapshotStore<RemoteConnectionsSnapshot>
  let sessionModel: SessionModelStore
  let settings: AgentSettingsStore
  let compact: SessionCompact
  let marks: SessionsMarksStore
  let splitPins: SplitPinsFake
  let stopSessions: (() => void) | null = null

  /**
   * A sessions document this panel can read its own mark out of. The default store below is never
   * started, so it answers "no record" - which is what every test that is only about the attachment
   * wants, and it is the same state a tab is in before the first snapshot lands.
   */
  async function withSessions(snapshot: SessionsSnapshot | (() => SessionsSnapshot)): Promise<void>
  {
    sessions = new SnapshotStore<SessionsSnapshot>("The sessions snapshot", {
      read: () => Promise.resolve({ ok: true as const, value: typeof snapshot === "function" ? snapshot() : snapshot }),
      subscribe: () => () => undefined,
      reportError: () => undefined,
    })
    marks = new SessionsMarksStore(sessions)
    marks.start()
    stopSessions = sessions.start()
    await act(async () =>
    {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  async function withContext(sessionId: string): Promise<void>
  {
    sessionModel = new SessionModelStore({
      read: () => Promise.resolve({
        ok: true as const,
        value: {
          kind: "ok" as const,
          info: {
            model: "claude-sonnet-4-5-20260101",
            modelLabel: "Sonnet 4.5",
            effortLevel: "high",
            contextTokens: 160_000,
            contextWindow: 200_000,
          },
        },
      }),
      reportError: () => undefined,
    })
    settings.start()
    await sessionModel.readNow(sessionId)
    await act(async () => { await Promise.resolve() })
  }

  interface MountOptions {
    params?: Record<string, unknown>
    openFile?: TerminalPanelProps["openFile"]
    commitOpen?: CommitOpenStore
    uncommitted?: UncommittedStore
    fileTools?: PanelFileToolsRegistry
    commands?: CommandRegistry
  }

  function uncommittedOf(sessions: Readonly<Record<string, SessionUncommittedEntry>> = {}): UncommittedStore
  {
    return new UncommittedStore({ read: () => Promise.resolve({ ok: true, value: { revision: 1, sessions } }), subscribe: () => () => undefined, reportError: vi.fn() })
  }

  function mount(api: PanelApiFake, sessionId = "session-1", options: MountOptions = {}): RenderResult
  {
    return render(panelOf(api, sessionId, options))
  }

  /** The same panel element again, so a rerender with new params is dockview restoring a layout in place. */
  function panelOf(api: PanelApiFake, sessionId: string, options: MountOptions): React.JSX.Element
  {
    return (
      <TabDecorationsProvider store={store}>
        <TerminalPanel
          {...api.props({ sessionId, ...options.params })}
          refresh={refresh}
          inputs={inputs}
          drafts={drafts}
          panelFocus={panelFocus}
          history={panelHistory}
          sessions={sessions}
          remoteSessions={remoteSessions}
          sessionModel={sessionModel}
          settings={settings}
          compact={compact}
          compaction={{ inspect: () => Promise.resolve({ reason: "Test session", nextCheckAt: null, cooldown: null }) }}
          marks={marks}
          commitOpen={options.commitOpen ?? new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 0, sessionIds: [] } }), subscribe: () => () => undefined, reportError: vi.fn() })}
          uncommitted={options.uncommitted ?? uncommittedOf()}
          fileTools={options.fileTools ?? new PanelFileToolsRegistry()}
          splitPins={splitPins}
          openFile={options.openFile ?? (() => Promise.resolve({
            kind: "opened", panelId: "file:default",
          }))}
          openDirectoryAt={() => undefined}
          commands={options.commands ?? new CommandRegistry()}
          sessionFacts={() => null}
        />
      </TabDecorationsProvider>
    )
  }

  function mountRemote(
    api: PanelApiFake,
    endpointId = "remote-pc::default::stable",
    sessionId = "remote-session",
    params: Record<string, unknown> = {},
    taskOptions: Pick<TerminalPanelProps, "openTerminal"> = {},
    uncommitted: UncommittedStore = uncommittedOf(),
  ): RenderResult
  {
    return render(
      <TabDecorationsProvider store={store}>
        <TerminalPanel
          {...taskOptions}
          {...api.props({ target: { kind: "remote", remoteEndpointId: endpointId, sessionId }, ...params })}
          refresh={refresh}
          inputs={inputs}
          drafts={drafts}
          panelFocus={panelFocus}
          history={panelHistory}
          sessions={sessions}
          remoteSessions={remoteSessions}
          sessionModel={sessionModel}
          settings={settings}
          compact={compact}
          compaction={{ inspect: () => Promise.resolve({ reason: "Test session", nextCheckAt: null, cooldown: null }) }}
          marks={marks}
          commitOpen={new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 0, sessionIds: [] } }), subscribe: () => () => undefined, reportError: vi.fn() })}
          uncommitted={uncommitted}
          fileTools={new PanelFileToolsRegistry()}
          splitPins={splitPins}
          openFile={() => Promise.resolve({ kind: "opened", panelId: "file:remote" })}
          openDirectoryAt={() => undefined}
          commands={new CommandRegistry()}
          sessionFacts={() => null}
        />
      </TabDecorationsProvider>,
    )
  }

  function push(frame: TerminalFrame): void
  {
    if (serve === null || attachId === null) throw new Error("nothing has attached yet")
    act(() => { void serve?.(attachId ?? "", frame) })
  }

  function attached(sessionId: string): void
  {
    push({
      type: "terminal.attached",
      writer: true,
      session: {
        runtimeSessionId: sessionId,
        generation: 1,
        alive: true,
        cols: 80,
        rows: 24,
        outputSeq: 0,
        outputEpoch: 1,
        lastOutputAt: null,
        startedAt: 1,
      },
    })
  }

  async function settled(): Promise<void>
  {
    await act(async () =>
    {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  function noteOf(view: RenderResult): string | null
  {
    return view.container.querySelector(".jamat-terminal__note")?.textContent ?? null
  }

  beforeEach(() =>
  {
    xtermMock.focuses = 0
    xtermMock.writes = []
    xtermMock.resets = 0
    serve = null
    listeners = []
    remoteListeners = []
    attachId = null
    attachIds = []
    remoteAttachCalls = []
    inputCalls = []
    inputs = new TerminalInputRegistry()
    drafts = new TerminalDraftRegistry()
    panelFocus = new PanelFocusRegistry()
    panelHistory = new PanelHistoryRegistry()
    sessionModel = new SessionModelStore({
      read: () => Promise.resolve({
        ok: true as const,
        value: { kind: "none" as const, reason: "nothing was written" },
      }),
      reportError: () => undefined,
    })
    settings = new AgentSettingsStore({
      read: () => Promise.resolve({
        ok: true as const,
        value: { claude: { yolo: false }, codex: { yolo: false }, antigravity: { yolo: false } },
      }),
      subscribe: () => () => undefined,
      setAutoCompact: () => Promise.resolve({ ok: true, value: { ok: true } }),
      reportError: () => undefined,
    })
    compact = new SessionCompact(inputs, {
      claimAutomatic: () => Promise.resolve({ ok: true, value: true }),
      cooldown: () => Promise.resolve({ ok: true, value: null }),
      noteManual: () => Promise.resolve({ ok: true, value: undefined }),
      deliver: () => Promise.resolve({ ok: true, value: { kind: "delivered", proof: "working" } }),
      reportError: () => undefined,
    })
    attachAnswer = { ok: true }
    reopenAnswer = { ok: true, value: undefined }
    reopenRejects = null
    reopened = []
    remoteReopened = []
    remoteAttachAnswer = {
      ok: true,
      value: { attachId: "filled by bridge", sessionId: "filled by bridge" },
    }
    fileChangesReads = 0
    workingTreeReads = []
    workingTreeAnswer = { ok: false as const, code: "invalid-context", detail: "no repository here" }
    changedDocument = TerminalPanelFixtures.document("C:/work/report.ts", "changed-document")
    restoredSources = []
    releasedDocuments = []
    rootDirectoryReads = []
    directory = TerminalPanelFixtures.directory()
    detections = []
    terminalFileOpens = []
    detectCalls = 0
    notesReads = []
    notesSaves = []
    notesStored = [{ text: "" }]
    notesImports = []
    importAnswer = { kind: "empty" }
    transcriptReads = []
    limitActs = []
    notifyActs = []
    notifyActionHandler = null
    clipboardWrites = []
    clipboardAnswer = { ok: true, value: undefined }
    transcriptAnswer = {
      kind: "none",
      code: "transcript-not-found",
      reason: "nothing was written",
    }
    fileChangesAnswer = { ok: false as const, code: "invalid-context", detail: "no repository here" }
    store = new TabDecorationsStore()
    refresh = new SessionRefreshRegistry()
    sessions = new SnapshotStore<SessionsSnapshot>("The sessions snapshot", {
      read: () => Promise.reject(new Error("no test asked for the sessions document")),
      subscribe: () => () => undefined,
      reportError: () => undefined,
    })
    remoteSessions = new SnapshotStore<RemoteConnectionsSnapshot>("The remote sessions snapshot", {
      read: () => Promise.reject(new Error("no test asked for the remote sessions document")),
      subscribe: () => () => undefined,
      reportError: () => undefined,
    })
    marks = new SessionsMarksStore(sessions)
    stopSessions = null
    splitPins = new SplitPinsFake()
    installBridge()
  })

  afterEach(async () =>
  {
    vi.useRealTimers()
    cleanup()
    stopSessions?.()
    stopSessions = null
    await act(async () =>
    {
      await Promise.resolve()
      await Promise.resolve()
    })
    delete (window as unknown as { appClient?: unknown }).appClient
  })

  it("opens source Session actions beside a remote terminal and never calls local file owners", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const summary = { ...snapshot.sessions[0], sessionId: "remote-session" }
    const detail = { ...summary, actions: { sections: [{ kind: "finish", workflowId: "remote-workflow", title: "Remote finish",
      open: true, badge: "", summary: "Source action state", rounds: [], actions: [{ id: "later", label: "Later", primary: false, place: "footer" }] }] } }
    const remote = { revision: 1, inbound: [], outbound: [{ remoteEndpointId: "remote-pc::default::stable", status: "connected", connectionId: "epoch",
      workspaceCapabilities: ["session-workspace.read", "session-workspace.views", "session-workspace.actions"],
      sessions: { ...snapshot, sessions: [summary] } }] } as unknown as RemoteConnectionsSnapshot
    remoteSessions = new SnapshotStore("remote test", { read: () => Promise.resolve({ ok: true, value: remote }), subscribe: () => () => {}, reportError: vi.fn() })
    const stop = remoteSessions.start()
    const openView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: { viewId: "view", epoch: "epoch", viewerId: "viewer", sessionId: "remote-session" } } }))
    const readView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: { revision: 7, session: detail } } }))
    const pressAction = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: null } }))
    const closeView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: null } }))
    Object.assign(window.appClient.remote, { openView, readView, pressAction, closeView })
    await act(async () => { await Promise.resolve() })
    const view = mountRemote(new PanelApiFake("terminal:remote-actions"))
    fireEvent.click(within(view.container).getByRole("button", { name: "Actions" }))
    await within(view.container).findByText("Source action state")
    expect(view.container.querySelector(".jamat-terminal__screen")).toBeTruthy()
    fireEvent.click(within(view.container).getByRole("button", { name: "Later" }))
    await waitFor(() => expect(pressAction).toHaveBeenCalledWith("remote-pc::default::stable", "view",
      { revision: 7, workflowId: "remote-workflow", actionId: "later", agreement: {} }, expect.any(String)))
    expect(fileChangesReads).toBe(0)
    expect(workingTreeReads).toEqual([])
    expect(restoredSources).toEqual([])
    view.unmount()
    await waitFor(() => expect(closeView).toHaveBeenCalledWith("remote-pc::default::stable", "view"))
    stop()
  })

  it("restores a mounted file-only pane after an explicit source epoch change and releases on unmount", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    let epoch = "one"
    let revision = 1
    let documentSequence = 0
    const target = { kind: "remote" as const, remoteEndpointId: "remote-pc::default::stable", sessionId: "remote-session" }
    remoteSessions = new SnapshotStore("remote file test", { read: () => Promise.resolve({ ok: true, value: { revision, inbound: [], outbound: [{
      remoteEndpointId: target.remoteEndpointId, status: "connected", connectionId: epoch,
      workspaceCapabilities: ["session-workspace.views", "session-workspace.files", "session-workspace.changes"], sessions: { ...snapshot, sessions: [{ ...snapshot.sessions[0], sessionId: target.sessionId }] },
    }] } as unknown as RemoteConnectionsSnapshot }), subscribe: () => () => {}, reportError: vi.fn() })
    const stop = remoteSessions.start()
    await waitFor(() => expect(remoteSessions.current().snapshot).not.toBeNull())
    const closeView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: null } }))
    const requestFiles = vi.fn((_endpoint: string, _viewId: string, request: RemoteFileRequest) =>
    {
      const content = `Source epoch ${epoch}`
      const document = { documentId: `${epoch}:${++documentSequence}`, documentKey: "source-file", source: { kind: "workspace", sessionId: target.sessionId, path: "C:/same/file.txt" },
        path: "C:/same/file.txt", name: "file.txt", size: content.length, contentVersion: epoch, kind: { kind: "text" }, modes: ["raw"] }
      const value = request.kind === "restore" ? { ok: true, value: document } : request.kind === "bytes"
        ? { ok: true, value: { version: epoch, offset: 0, length: content.length, totalSize: content.length, base64: btoa(content), eof: true } }
        : request.kind === "version" ? { ok: true, kind: "unchanged" } : null
      const encoded = JSON.stringify(value)
      return Promise.resolve({ ok: true, value: { ok: true, value: { transferId: "transfer", version: "transfer-version", offset: 0, totalBytes: encoded.length, base64: btoa(encoded) } } })
    })
    const requestChanges = vi.fn((_endpoint: string, _view: string, request: RemoteChangesRequest) =>
    {
      const base = TerminalPanelFixtures.workingTree()
      const value = request.kind === "working-tree" ? { ok: true, value: { ...base, sessionId: target.sessionId,
        entries: [{ ...base.entries[0], displayPath: `remote-change-${epoch}.txt`, path: `C:/same/remote-change-${epoch}.txt` }] } }
        : { ok: false, code: "invalid-context", detail: "Source changelog unavailable" }
      const encoded = JSON.stringify(value)
      return Promise.resolve({ ok: true, value: { ok: true, value: { transferId: "changes", version: "version", offset: 0, totalBytes: encoded.length, base64: btoa(encoded) } } })
    })
    Object.assign(window.appClient.remote, { requestChanges, requestFiles, closeView,
      openView: () => Promise.resolve({ ok: true, value: { ok: true, value: { viewId: epoch, epoch, viewerId: epoch, sessionId: target.sessionId } } }),
    })
    const item = { kind: "file", key: "source-file", title: "file.txt", source: { kind: "workspace", sessionId: target.sessionId, path: "C:/same/file.txt" }, target }
    const api = new PanelApiFake("terminal:remote-file")
    const mounted = mountRemote(api, target.remoteEndpointId, target.sessionId, { sidebar: { visible: true, width: 320, activeView: "workingTree" }, split: { ratio: 0.61, active: item.key, items: [item] } })
    await mounted.findByText("Source epoch one")
    await mounted.findByText("remote-change-one.txt")
    epoch = "two"; revision++
    act(() => remoteSessions.refresh())
    await mounted.findByText("Source epoch two")
    await mounted.findByText("remote-change-two.txt")
    expect(workingTreeReads).toEqual([])
    expect(PanelSplitParams.of(api.paramsValue()).ratio).toBe(0.61)
    expect(restoredSources).toEqual([])
    expect(fileChangesReads).toBe(0)
    mounted.unmount()
    await waitFor(() => expect(closeView).toHaveBeenCalledWith(target.remoteEndpointId, "two"))
    stop()
  })

  it("shows an explicit offline actions state while leaving the legacy remote terminal attached", async () =>
  {
    const view = mountRemote(new PanelApiFake("terminal:remote-offline-actions"))
    fireEvent.click(within(view.container).getByRole("button", { name: "Actions" }))
    expect(await within(view.container).findByText(/Remote session is offline/)).toBeTruthy()
    expect(remoteAttachCalls).toHaveLength(1)
    expect(restoredSources).toEqual([])
  })

  it("draws a screen and says what it is waiting for until it is attached", () =>
  {
    const view = mount(new PanelApiFake("terminal:1"))
    expect(view.container.querySelector(".jamat-terminal__screen")).toBeTruthy()
    expect(noteOf(view)).toBe("Connecting.")
    expect(store.get("terminal:1").primary).toMatchObject({ glyph: "·", tone: "muted" })
  })

  /**
   * A hidden xterm draws nothing, but `write` still parses every byte on the thread that handles
   * every keystroke. Twenty tabs of working agents therefore parsed twenty screens to show one, and
   * the cost landed where typing happens.
   */
  it("parses nothing while it is hidden and writes the held output when it is shown", async () =>
  {
    const api = new PanelApiFake("terminal:held")
    mount(api)
    await act(async () => { await Promise.resolve() })
    push({
      type: "terminal.snapshot",
      projection: {
        runtimeSessionId: "session-1",
        generation: 1,
        outputEpoch: 1,
        outputSeq: 6,
        screen: "opened",
        cols: 80,
        rows: 24,
        alive: true,
        lastOutputAt: null,
      },
    })
    expect(xtermMock.writes).toEqual(["opened"])

    api.emitVisibility(false)
    push(TerminalPanelTest.data("hidden one"))
    push(TerminalPanelTest.data(" and two"))
    expect(xtermMock.writes).toEqual(["opened"])

    api.emitVisibility(true)
    expect(xtermMock.writes).toEqual(["opened", "hidden one and two"])
  })

  it("re-attaches for a clean snapshot when hidden output outgrows the held-output bound", async () =>
  {
    const api = new PanelApiFake("terminal:held-overflow")
    mount(api)
    await act(async () => { await Promise.resolve() })
    const initialAttaches = attachIds.length

    api.emitVisibility(false)
    push(TerminalPanelTest.data("x".repeat(TerminalHeldOutput.maxCharsConst + 1)))
    expect(attachIds.length).toBe(initialAttaches)
    expect(xtermMock.resets).toBe(0)

    api.emitVisibility(true)
    await waitFor(() => expect(attachIds.length).toBe(initialAttaches + 1))
    expect(xtermMock.resets).toBe(0)
  })

  it("draws the context warning over a local agent terminal", async () =>
  {
    await withSessions(SessionsFixtures.mixed())
    await withContext("s-working")

    const view = mount(new PanelApiFake("terminal:working"), "s-working")

    expect(view.container.querySelector("[aria-label=\"Context usage warning\"]")).not.toBeNull()
    expect(view.container.textContent).toContain("Context is at 80%")
  })

  it("does not draw the context warning for shell or remote terminals", async () =>
  {
    const mixed = SessionsFixtures.mixed()
    const shell = mixed.sessions.find((candidate) => candidate.kind === "shell")
    if (shell === undefined) throw new Error("The fixture has no shell session")
    await withSessions({ ...mixed, sessions: [shell] })
    await withContext(shell.sessionId)

    const local = mount(new PanelApiFake("terminal:shell"), shell.sessionId)
    const remote = mountRemote(new PanelApiFake("terminal:remote"))

    expect(local.container.querySelector("[aria-label=\"Context usage warning\"]")).toBeNull()
    expect(remote.container.querySelector("[aria-label=\"Context usage warning\"]")).toBeNull()
  })

  /**
   * Three of the four arms that read a remote refusal were reached by no test, and one of them is
   * what decides whether a restart is offered at all: `not-found` is the peer saying there is no
   * record left, so the button would answer its own refusal on every click.
   */
  it("offers no restart for a remote session the peer no longer knows", async () =>
  {
    remoteAttachAnswer = {
      ok: false,
      error: { code: "not-found", detail: "no session remote-session" },
    }
    const view = mountRemote(new PanelApiFake("terminal:remote"))
    await act(async () => { await Promise.resolve() })

    expect(view.container.querySelector(".jamat-terminal__restart")).toBeNull()
  })

  // Merely not reachable right now is not a fact about the session, so nothing is said about it.
  it("says only that it is connecting while the peer is unavailable", async () =>
  {
    remoteAttachAnswer = {
      ok: false,
      error: { code: "unavailable", detail: "the peer is offline" },
    }
    const view = mountRemote(new PanelApiFake("terminal:remote"))
    await act(async () => { await Promise.resolve() })

    expect(noteOf(view)).toBe("Connecting.")
    expect(view.container.querySelector(".jamat-terminal__restart")).toBeNull()
  })

  it("restarts a remote target through its endpoint without registering local session tools", async () =>
  {
    const endpointId = "remote-pc::default::stable"
    remoteAttachAnswer = {
      ok: false,
      error: { code: "operation-failed", detail: "the remote runtime was interrupted" },
    }
    const view = mountRemote(new PanelApiFake("terminal:remote"), endpointId, "remote-session")
    await waitFor(() => expect(
      view.container.querySelector(".jamat-terminal__restart"),
    ).toBeTruthy())

    expect(view.getByLabelText(
      `Remote terminal ${endpointId} for session remote-session`,
    )).toBeTruthy()
    expect(inputs.submit("remote-session", "/compact")).toBe(false)
    expect(attachIds).toEqual([])
    expect(remoteAttachCalls).toHaveLength(1)
    remoteAttachAnswer = {
      ok: true,
      value: { attachId: "filled by bridge", sessionId: "filled by bridge" },
    }

    await act(() =>
    {
 return Promise.resolve().then(() =>
 {
      const button = view.container.querySelector(".jamat-terminal__restart")
      if (!(button instanceof HTMLButtonElement)) throw new Error("no remote restart button")
      button.click()
    })
})

    expect(remoteReopened).toEqual([{ endpointId, sessionId: "remote-session" }])
    expect(reopened).toEqual([])
    expect(remoteAttachCalls).toHaveLength(2)
    expect(fileChangesReads).toBe(0)
    expect(transcriptReads).toEqual([])
    expect(detectCalls).toBe(0)
  })

  /**
   * A remote panel gets its tools from the connected peer. When they arrived, the panel moved its
   * screen under a new parent and the xterm stayed in the holder that was gone: a black screen that
   * only Disconnect and Connect cleared.
   */
  it("keeps the remote screen holder when the peer connection brings its tools", async () =>
  {
    let connected = false
    remoteSessions = new SnapshotStore("remote tools test", { read: () => Promise.resolve({ ok: true, value: { revision: connected ? 2 : 1, inbound: [], outbound: [{
      remoteEndpointId: "remote-pc::default::stable", status: connected ? "connected" : "offline", connectionId: connected ? "epoch" : null,
      ...(connected ? { workspaceCapabilities: ["session-workspace.views", "session-workspace.files", "session-workspace.tasks"] } : {}),
    }] } as unknown as RemoteConnectionsSnapshot }), subscribe: () => () => {}, reportError: vi.fn() })
    const stop = remoteSessions.start()
    await waitFor(() => expect(remoteSessions.current().snapshot).not.toBeNull())
    const view = mountRemote(new PanelApiFake("terminal:remote-tools"))
    const screen = view.container.querySelector(".jamat-terminal__screen")
    expect(screen).not.toBeNull()
    expect(view.container.querySelector(".jamat-sidebar")).toBeNull()

    connected = true
    act(() => remoteSessions.refresh())
    await waitFor(() => expect(view.container.querySelector(".jamat-sidebar")).not.toBeNull())

    expect(view.container.querySelector(".jamat-terminal__screen")).toBe(screen)
    expect(remoteAttachCalls).toHaveLength(1)
    stop()
  })

  it("offers Reconnect on a remote screen that stays connecting and runs the connection again", async () =>
  {
    vi.useFakeTimers()
    remoteAttachAnswer = { ok: false, error: { code: "unavailable", detail: "the peer is offline" } }
    const steps: string[] = []
    Object.assign(window.appClient.remote, {
      connect: vi.fn((reason: string, endpointId: string) =>
      {
        steps.push(`connect ${reason} ${endpointId}`)
        return Promise.resolve({ ok: true, value: { ok: true, value: undefined } })
      }),
      selectSession: vi.fn((endpointId: string, sessionId: string) =>
      {
        steps.push(`select ${endpointId} ${sessionId}`)
        return Promise.resolve({ ok: true, value: { ok: true, value: undefined } })
      }),
      release: vi.fn((reason: string) =>
      {
        steps.push(`release ${reason}`)
        return Promise.resolve({ ok: true, value: undefined })
      }),
    })
    const view = mountRemote(new PanelApiFake("terminal:remote-stalled"))
    await act(async () => { await Promise.resolve() })
    expect(view.container.querySelector(".jamat-terminal__restart")).toBeNull()

    await act(() => { vi.advanceTimersByTime(3_000); return Promise.resolve() })
    const button = view.container.querySelector(".jamat-terminal__restart")
    expect(button?.textContent).toBe("Reconnect")
    expect(view.container.textContent).toContain("The remote terminal has not connected yet.")

    remoteAttachAnswer = { ok: true, value: { attachId: "filled by bridge", sessionId: "filled by bridge" } }
    await act(async () =>
    {
      if (!(button instanceof HTMLButtonElement)) throw new Error("no Reconnect button")
      button.click()
      await Promise.resolve()
    })
    await act(async () => { for (let turn = 0; turn < 5; turn++) await Promise.resolve() })

    expect(steps).toEqual([
      "connect terminal-reconnect remote-pc::default::stable",
      "select remote-pc::default::stable remote-session",
      "release terminal-reconnect",
    ])
    expect(remoteAttachCalls).toHaveLength(2)
    expect(remoteAttachCalls[1].attachId).not.toBe(remoteAttachCalls[0].attachId)
    expect(view.container.querySelector(".jamat-terminal__restart")).toBeNull()
  })

  it("keeps the screen and says why when Reconnect cannot reach the remote computer", async () =>
  {
    vi.useFakeTimers()
    remoteAttachAnswer = { ok: false, error: { code: "unavailable", detail: "the peer is offline" } }
    const release = vi.fn(() => Promise.resolve({ ok: true, value: undefined }))
    Object.assign(window.appClient.remote, {
      connect: vi.fn(() => Promise.resolve({ ok: true, value: { ok: false, error: { code: "unavailable", detail: "Remote computer is offline" } } })),
      selectSession: vi.fn(),
      release,
    })
    const view = mountRemote(new PanelApiFake("terminal:remote-offline-reconnect"))
    await act(async () => { await Promise.resolve() })
    await act(() => { vi.advanceTimersByTime(3_000); return Promise.resolve() })

    await act(async () =>
    {
      const button = view.container.querySelector(".jamat-terminal__restart")
      if (!(button instanceof HTMLButtonElement)) throw new Error("no Reconnect button")
      button.click()
      await Promise.resolve()
    })
    await act(async () => { for (let turn = 0; turn < 5; turn++) await Promise.resolve() })

    expect(view.container.textContent).toContain("Remote computer is offline")
    expect(window.appClient.remote.selectSession).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledWith("terminal-reconnect")
    expect(remoteAttachCalls).toHaveLength(1)
  })

  describe("the file split", () =>
  {
    const visibleFileChanges = {
      visible: true,
      width: 440,
      activeView: "workingTree",
    }

    it("reads no file model for a live terminal with a closed sidebar and empty split", async () =>
    {
      const view = mount(new PanelApiFake("terminal:no-file-tools"))
      push({
        type: "terminal.attached",
        writer: true,
        session: {
          runtimeSessionId: "session-1",
          generation: 1,
          alive: true,
          cols: 80,
          rows: 24,
          outputSeq: 0,
          outputEpoch: 1,
          lastOutputAt: null,
          startedAt: 1,
        },
      })
      await act(async () => { await Promise.resolve() })

      expect(view.container.querySelector(".jamat-panel-split__pane")).toBeNull()
      expect(fileChangesReads).toBe(0)
      expect(workingTreeReads).toEqual([])
      expect(restoredSources).toEqual([])
    })

    it("does not poll fileChanges for a plain markdown split item or workingTree while hidden", async () =>
    {
      const api = new PanelApiFake("terminal:plain-md-split")
      api.startsVisible = false
      const view = mount(api, "session-1", {
        params: {
          sidebar: visibleFileChanges,
          split: {
            ratio: 0.5,
            active: "doc-md",
            items: [{
              kind: "file",
              key: "doc-md",
              title: "notes.md",
              source: { kind: "workspace", sessionId: "session-1", path: "Q:/work/notes.md" },
            }],
          },
        },
      })
      await act(async () => { await Promise.resolve() })
      // While panel is hidden: neither workingTree nor fileChanges should read.
      expect(fileChangesReads).toBe(0)
      expect(workingTreeReads).toEqual([])

      // Make panel visible with plain markdown split item (no baselineHint): workingTree reads for sidebar, fileChanges still stays off.
      api.emitVisibility(true)
      await act(async () => { await Promise.resolve() })
      expect(fileChangesReads).toBe(0)
      expect(workingTreeReads.length).toBeGreaterThan(0)
      view.unmount()
    })

    it("opens a File Changes row beside the terminal and releases the incoming grant", async () =>
    {
      const share = vi.fn(() => Promise.resolve({ ok: true as const, value: undefined }))
      Object.assign(window.appClient, { tabs: { openSharedItem: share } })

      workingTreeAnswer = { ok: true as const, value: TerminalPanelFixtures.workingTree() }
      const openFile: TerminalPanelProps["openFile"] = vi.fn(() => Promise.resolve({
        kind: "opened" as const,
        panelId: "file:full",
      }))
      const api = new PanelApiFake("terminal:split")
      const view = mount(api, "session-1", {
        params: { sidebar: visibleFileChanges },
        openFile,
      })
      const terminalScreen = view.container.querySelector(".jamat-terminal__screen")

      fireEvent.click(await view.findByRole("button", { name: "report.ts, modified" }))

      await waitFor(() => expect(
        view.container.querySelector(".jamat-panel-split__pane"),
      ).not.toBeNull())
      expect(view.container.querySelector(".jamat-panel-split__tab")?.textContent)
        .toContain("report.ts")
      const previewTab = view.container.querySelector(".jamat-panel-split__tab")
      expect(previewTab?.classList.contains("is-preview")).toBe(true)
      expect(view.container.querySelector(".jamat-terminal__screen")).toBe(terminalScreen)
      expect(openFile).not.toHaveBeenCalled()
      expect(share).toHaveBeenCalledOnce()
      expect(share).toHaveBeenCalledWith("session-1", { openId: expect.any(String) as unknown, item: { kind: "file", documentId: "changed-document" } })
      expect(releasedDocuments).toContain("changed-document")
      expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([{
        kind: "file",
        key: "key:C:/work/report.ts",
        title: "report.ts",
        source: changedDocument.source,
        baselineHint: {
          kind: "git-head",
          revision: "HEAD",
          workingTreeSource: "checkpoint",
        },
      }])
      expect(PanelSplitParams.of(api.paramsValue()).preview).toBe("key:C:/work/report.ts")
      if (!(previewTab instanceof HTMLElement)) throw new Error("the preview tab is not drawn")
      fireEvent.doubleClick(previewTab)
      expect(previewTab.classList.contains("is-preview")).toBe(false)
      expect(PanelSplitParams.of(api.paramsValue()).preview).toBe(null)
      fireEvent.click(view.getByRole("button", { name: "Close report.ts" }))
      expect(view.container.querySelector(".jamat-panel-split__pane")).toBeNull()
      expect(view.container.querySelector(".jamat-terminal__screen")).toBe(terminalScreen)
    })

    it("opens an Explorer file beside the terminal instead of a full tab", async () =>
    {
      const share = vi.fn(() => Promise.resolve({ ok: true as const, value: undefined }))
      Object.assign(window.appClient, { tabs: { openSharedItem: share } })

      const openFile: TerminalPanelProps["openFile"] = vi.fn(() => Promise.resolve({
        kind: "opened" as const,
        panelId: "file:full",
      }))
      const api = new PanelApiFake("terminal:explorer-split")
      const view = mount(api, "session-1", {
        params: {
          sidebar: { ...visibleFileChanges, activeView: "directoryExplorer" },
        },
        openFile,
      })

      fireEvent.click(await view.findByTitle("C:/work/report.ts"))

      await waitFor(() => expect(PanelSplitParams.of(api.paramsValue()).items).toHaveLength(1))
      expect(rootDirectoryReads).toEqual(["session-1"])
      expect(openFile).not.toHaveBeenCalled()
      expect(share).toHaveBeenCalledOnce()
      expect(share).toHaveBeenCalledWith("session-1", { openId: expect.any(String) as unknown, item: { kind: "file", documentId: "changed-document" } })
      expect(releasedDocuments).toContain("changed-document")
    })

    it("opens a ninth sidebar file beside eight existing items", async () =>
    {
      workingTreeAnswer = { ok: true as const, value: TerminalPanelFixtures.workingTree() }
      const items = Array.from({ length: 8 }, (_, index) =>
        TerminalPanelFixtures.splitItem(index + 1))
      const api = new PanelApiFake("terminal:full-split")
      const view = mount(api, "session-1", {
        params: {
          sidebar: visibleFileChanges,
          split: { ratio: 0.5, active: items[0].key, items },
        },
      })

      fireEvent.click(await view.findByRole("button", { name: "report.ts, modified" }))

      await waitFor(() => expect(PanelSplitParams.of(api.paramsValue()).items).toHaveLength(9))
    })

    it("detaches into a full tab only after that tab opens", async () =>
    {
      const item = {
        ...TerminalPanelFixtures.splitItem(1, { kind: "git-head", revision: "HEAD" }),
        location: { line: 1571 },
      }
      const openFile: TerminalPanelProps["openFile"] = vi.fn(() => Promise.resolve({
        kind: "opened" as const,
        panelId: "file:detached",
      }))
      const api = new PanelApiFake("terminal:detach")
      const view = mount(api, "session-1", {
        params: { split: { ratio: 0.61, active: item.key, items: [item] } },
        openFile,
      })

      const tab = view.container.querySelector(".jamat-panel-split__tab")
      if (!(tab instanceof HTMLElement)) throw new Error("the split tab is not drawn")
      fireEvent.contextMenu(tab, { clientX: 20, clientY: 30 })
      fireEvent.click(await view.findByRole("menuitem", { name: "Detach from split" }))

      await waitFor(() => expect(
        view.container.querySelector(".jamat-panel-split__pane"),
      ).toBeNull())
      expect(openFile).toHaveBeenCalledWith(
        item.source,
        item.key,
        item.baselineHint,
        item.location,
        { kind: "local", sessionId: "session-1" },
      )
      expect(PanelSplitParams.of(api.paramsValue())).toMatchObject({
        ratio: 0.61,
        active: null,
        items: [],
      })
    })

    it("keeps a reopened incarnation when an older detach finishes", async () =>
    {
      const item = TerminalPanelFixtures.splitItem(1)
      let settle: ((outcome: PanelOpenOutcome) => void) | null = null
      const openFile: TerminalPanelProps["openFile"] = vi.fn(() => new Promise<PanelOpenOutcome>((resolve) =>
      {
        settle = resolve
      }))
      const api = new PanelApiFake("terminal:detach-aba")
      const view = mount(api, "session-1", {
        params: { split: { ratio: 0.61, active: item.key, items: [item] } },
        openFile,
      })
      const tab = view.container.querySelector(".jamat-panel-split__tab")
      if (!(tab instanceof HTMLElement)) throw new Error("the split tab is not drawn")
      fireEvent.contextMenu(tab, { clientX: 20, clientY: 30 })
      fireEvent.click(await view.findByRole("menuitem", { name: "Detach from split" }))
      await waitFor(() => expect(openFile).toHaveBeenCalledTimes(1))

      api.writeParameters(PanelSplitParams.merged(api.paramsValue(), {
        ...PanelSplitParams.default(),
        ratio: 0.61,
        active: null,
        preview: null,
        items: [],
      }))
      api.writeParameters(PanelSplitParams.merged(api.paramsValue(), {
        ...PanelSplitParams.default(),
        ratio: 0.61,
        active: item.key,
        preview: null,
        items: [item],
      }))
      if (settle === null) throw new Error("the full-tab open did not start")
      await act(async () =>
      {
        settle?.({ kind: "opened", panelId: "file:detached" })
        await Promise.resolve()
      })

      expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([item])
      expect(await view.findByText(
        "The split changed while the full tab was opening, so its item was kept.",
      )).toBeInTheDocument()
    })

    it("finishes a pending detach after only the sidebar changes", async () =>
    {
      const item = TerminalPanelFixtures.splitItem(1)
      let settle: ((outcome: PanelOpenOutcome) => void) | null = null
      const openFile: TerminalPanelProps["openFile"] = vi.fn(() => new Promise<PanelOpenOutcome>((resolve) =>
      {
        settle = resolve
      }))
      const api = new PanelApiFake("terminal:detach-sidebar")
      const view = mount(api, "session-1", {
        params: {
          sidebar: { visible: false, width: 440, activeView: null },
          split: { ratio: 0.61, active: item.key, items: [item] },
        },
        openFile,
      })
      const tab = view.container.querySelector(".jamat-panel-split__tab")
      if (!(tab instanceof HTMLElement)) throw new Error("the split tab is not drawn")
      fireEvent.contextMenu(tab, { clientX: 20, clientY: 30 })
      fireEvent.click(await view.findByRole("menuitem", { name: "Detach from split" }))
      await waitFor(() => expect(openFile).toHaveBeenCalledTimes(1))

      act(() => api.writeParameters({
        ...api.paramsValue(),
        sidebar: { visible: true, width: 320, activeView: "workingTree" },
      }))
      if (settle === null) throw new Error("the full-tab open did not start")
      await act(async () =>
      {
        settle?.({ kind: "opened", panelId: "file:detached" })
        await Promise.resolve()
      })

      expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([])
      expect(view.queryByText(
        "The split changed while the full tab was opening, so its item was kept.",
      )).toBeNull()
    })

    it("keeps a split item when detaching its full tab fails", async () =>
    {
      const item = TerminalPanelFixtures.splitItem(1)
      const openFile: TerminalPanelProps["openFile"] = vi.fn(() => Promise.resolve({
        kind: "failed" as const,
        detail: "The full tab could not be opened.",
      }))
      const api = new PanelApiFake("terminal:detach-refused")
      const view = mount(api, "session-1", {
        params: { split: { ratio: 0.5, active: item.key, items: [item] } },
        openFile,
      })

      const tab = view.container.querySelector(".jamat-panel-split__tab")
      if (!(tab instanceof HTMLElement)) throw new Error("the split tab is not drawn")
      fireEvent.contextMenu(tab, { clientX: 20, clientY: 30 })
      fireEvent.click(await view.findByRole("menuitem", { name: "Detach from split" }))

      expect(await view.findByText("The full tab could not be opened.")).toBeInTheDocument()
      expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([item])
      expect(view.container.querySelector(".jamat-panel-split__pane")).not.toBeNull()
    })

    it("steps the split Back and Forward from the mouse buttons with the offset of the file it leaves", async () =>
    {
      const first = TerminalPanelFixtures.splitItem(1)
      const second = TerminalPanelFixtures.splitItem(2)
      const api = new PanelApiFake("terminal:history")
      const view = mount(api, "session-1", {
        params: { split: { ratio: 0.5, active: second.key, preview: second.key, items: [second], history: [first] } },
      })
      const body = await waitFor(() =>
      {
        const element = view.container.querySelector<HTMLElement>(".jamat-panel-split__pane .file-viewer-body")
        if (element === null) throw new Error("the split file is not drawn")
        return element
      })
      body.scrollTop = 75

      act(() => panelHistory.step("terminal:history", "back"))
      expect(PanelSplitParams.of(api.paramsValue())).toMatchObject({ active: first.key, history: [],
        forward: [{ ...second, scrollTop: 75 }] })

      act(() => panelHistory.step("terminal:history", "forward"))
      expect(PanelSplitParams.of(api.paramsValue())).toMatchObject({ active: second.key, forward: [],
        items: [{ ...second, scrollTop: 75 }], history: [first] })
    })

    it("keeps the offset of the file a split tab click leaves", async () =>
    {
      const first = TerminalPanelFixtures.splitItem(1)
      const second = TerminalPanelFixtures.splitItem(2)
      const api = new PanelApiFake("terminal:tab-switch")
      const view = mount(api, "session-1", {
        params: { split: { ratio: 0.5, active: second.key, preview: null, items: [first, second], history: [] } },
      })
      const body = await waitFor(() =>
      {
        const element = view.container.querySelector<HTMLElement>(".jamat-panel-split__pane .file-viewer-body")
        if (element === null) throw new Error("the split file is not drawn")
        return element
      })
      body.scrollTop = 75

      fireEvent.click(view.getByRole("tab", { name: new RegExp(first.title) }))
      expect(PanelSplitParams.of(api.paramsValue())).toMatchObject({ active: first.key,
        items: [first, { ...second, scrollTop: 75 }] })
    })

    it("persists the active split file scroll offset into panel parameters on scroll so a reload restores it", async () =>
    {
      const first = TerminalPanelFixtures.splitItem(1)
      const api = new PanelApiFake("terminal:scroll-persist")
      const view = mount(api, "session-1", {
        params: { split: { ratio: 0.5, active: first.key, preview: first.key, items: [first], history: [] } },
      })
      const body = await waitFor(() =>
      {
        const element = view.container.querySelector<HTMLElement>(".jamat-panel-split__pane .file-viewer-body")
        if (element === null) throw new Error("the split file is not drawn")
        return element
      })
      await waitFor(() => expect(body.textContent).toContain("body"))
      body.scrollTop = 415
      fireEvent.scroll(body)
      fireEvent(body, new Event("scrollend"))

      expect(PanelSplitParams.of(api.paramsValue())).toMatchObject({
        active: first.key,
        items: [{ ...first, scrollTop: 415 }],
      })
    })

    it("hides the last closed item without forgetting the ratio", async () =>
    {
      const item = TerminalPanelFixtures.splitItem(1)
      const api = new PanelApiFake("terminal:close-split")
      const view = mount(api, "session-1", {
        params: { split: { ratio: 0.73, active: item.key, items: [item] } },
      })

      fireEvent.click(await view.findByRole("button", { name: "Close file-1.ts" }))

      expect(view.container.querySelector(".jamat-panel-split__pane")).toBeNull()
      expect(PanelSplitParams.of(api.paramsValue())).toMatchObject({
        ratio: 0.73,
        active: null,
        items: [],
      })
    })

    it("restores an active pane and keeps both its Changelog and required working source alive", async () =>
    {
      const item = TerminalPanelFixtures.splitItem(1, {
        kind: "git-head",
        revision: "HEAD",
        workingTreeSource: "checkpoint",
      })
      workingTreeAnswer = { ok: true as const, value: TerminalPanelFixtures.workingTree() }
      const view = mount(new PanelApiFake("terminal:restored-split"), "session-1", {
        params: { split: { ratio: 0.5, active: item.key, items: [item] } },
      })

      await waitFor(() => expect(restoredSources).toEqual([item.source]))
      await waitFor(() => expect(fileChangesReads).toBe(1))
      expect(workingTreeReads).toEqual(["checkpoint"])
      expect(view.container.querySelector(".jamat-panel-split__pane")).not.toBeNull()
    })

    it("pins a split file from its menu and stores it for the session", async () =>
    {
      const item = TerminalPanelFixtures.splitItem(1)
      const api = new PanelApiFake("terminal:pin")
      const view = mount(api, "session-1", {
        params: { split: { ratio: 0.5, active: item.key, preview: item.key, items: [item] } },
      })
      await waitFor(() => expect(splitPins.loads).toEqual(["session-1"]))

      const tab = view.container.querySelector(".jamat-panel-split__tab")
      if (!(tab instanceof HTMLElement)) throw new Error("the split tab is not drawn")
      fireEvent.contextMenu(tab, { clientX: 20, clientY: 30 })
      fireEvent.click(await view.findByRole("menuitem", { name: "Pin" }))

      await waitFor(() => expect(splitPins.stored.get("session-1")).toEqual([{ ...item, pinned: true }]))
      expect(tab.classList.contains("is-pinned")).toBe(true)
      expect(tab.classList.contains("is-preview")).toBe(false)
      expect(PanelSplitParams.of(api.paramsValue()).preview).toBe(null)

      fireEvent.click(view.getByRole("button", { name: "Close file-1.ts" }))
      await waitFor(() => expect(splitPins.stored.get("session-1")).toEqual([]))
    })

    it("brings the stored pins back into a tab opened with an empty split", async () =>
    {
      const item = { ...TerminalPanelFixtures.splitItem(1), pinned: true as const }
      splitPins.stored.set("session-1", [item])
      const api = new PanelApiFake("terminal:pin-restore")
      const view = mount(api, "session-1")

      await waitFor(() => expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([item]))
      expect(PanelSplitParams.of(api.paramsValue()).active).toBe(item.key)
      expect(view.container.querySelector(".jamat-panel-split__tab.is-pinned")).not.toBeNull()
      expect(splitPins.saves).toBe(0)
    })

    it("does not draw or read local split state for a remote panel", async () =>
    {
      const item = TerminalPanelFixtures.splitItem(1, {
        kind: "git-head",
        revision: "HEAD",
        workingTreeSource: "checkpoint",
      })
      const view = mountRemote(
        new PanelApiFake("terminal:remote-split"),
        undefined,
        undefined,
        { split: { ratio: 0.5, active: item.key, items: [item] } },
      )
      await act(async () => { await Promise.resolve() })

      // The split row itself stays, so the screen holder never moves; it draws no pane or tab.
      expect(view.container.querySelector(".jamat-panel-split__pane")).toBeNull()
      expect(view.container.querySelector(".jamat-panel-split__tab")).toBeNull()
      expect(fileChangesReads).toBe(0)
      expect(workingTreeReads).toEqual([])
      expect(restoredSources).toEqual([])
      expect(rootDirectoryReads).toEqual([])
      expect(splitPins.loads).toEqual([])
    })
  })

  it("restores a persisted Processes sidebar as File Changes and keeps it usable", async () =>
  {
    const api = new PanelApiFake("terminal:retired-processes")
    const fileTools = new PanelFileToolsRegistry()
    const view = mount(api, "session-1", {
      params: { sidebar: { visible: true, width: 440, activeView: "processes" } }, fileTools,
    })
    await act(async () => { await Promise.resolve() })
    expect(view.getAllByRole("tab").map((tab) => tab.textContent))
      .toEqual(["File Changes", "Changelog", "Explorer", "Notes", "Todo"])
    expect(view.getByRole("tab", { name: "File Changes" })).toHaveAttribute("aria-selected", "true")
    act(() => fileTools.toggle("terminal:retired-processes"))
    act(() => fileTools.toggle("terminal:retired-processes"))
    expect(view.getByRole("tab", { name: "File Changes" })).toHaveAttribute("aria-selected", "true")
    fireEvent.click(view.getByRole("tab", { name: "Changelog" }))
    expect(view.getByRole("tab", { name: "Changelog" })).toHaveAttribute("aria-selected", "true")
  })

  describe("the usage-limit popup", () =>
  {
    const waiting = { state: "waiting" as const, limit: { account: { accountId: "main", label: "Main" }, window: "session" as const,
      resetsAt: null }, wakeAt: null, nextAccount: null }

    async function mountWaiting(agentId: "antigravity" | "claude"): Promise<{ view: RenderResult; opened: unknown[] }>
    {
      limitActs = []
      const snapshot = SessionsFixtures.mixed()
      snapshot.sessions[0] = { ...snapshot.sessions[0], sessionId: "session-1", life: "live", agent: { agentId }, activity: "idle",
        limitRecovery: waiting }
      await withSessions(snapshot)
      const commands = new CommandRegistry()
      const opened: unknown[] = []
      commands.register("session.newReferenceInClaude", (arg) => opened.push(arg))
      const view = mount(new PanelApiFake(`terminal:limit-${agentId}`), "session-1", { commands })
      await act(async () => { await Promise.resolve() })
      return { view, opened }
    }

    it("hands a waiting Antigravity session to a Claude reference session, cancelling its own resume first", async () =>
    {
      const { view, opened } = await mountWaiting("antigravity")
      await act(async () => { fireEvent.click(view.getByRole("button", { name: "Continue in Claude…" })) })
      expect(limitActs).toEqual([{ sessionId: "session-1", action: "cancel" }])
      expect(opened).toEqual([{ sessionId: "session-1" }])
    })

    it("offers no Claude hand-off to a Claude session", async () =>
    {
      const { view } = await mountWaiting("claude")
      expect(view.getByRole("button", { name: "Cancel" })).toBeTruthy()
      expect(view.queryByRole("button", { name: "Continue in Claude…" })).toBeNull()
    })
  })

  describe("the prompt draft", () =>
  {
    afterEach(() => localStorage.clear())

    it("opens from the toolbar, pastes the whole draft without Enter, clears it and closes on a second press", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      snapshot.sessions[0] = { ...snapshot.sessions[0], sessionId: "session-1", life: "live", agent: { agentId: "claude" }, activity: "idle" }
      await withSessions(snapshot)
      const typed = vi.spyOn(drafts, "typed")
      const view = mount(new PanelApiFake("terminal:prompt-draft", true))
      attached("session-1")
      await settled()

      fireEvent.click(view.getByRole("button", { name: "Draft" }))
      const editor = await view.findByRole("textbox", { name: "Prompt draft" })
      expect(view.getByRole("button", { name: "Draft" })).toHaveAttribute("aria-pressed", "true")
      fireEvent.change(editor, { target: { value: "1. yes\n2. no, keep the old API\n" } })
      fireEvent.click(view.getByRole("button", { name: "Send to prompt" }))

      const bytes = "\x1b[200~1. yes\n2. no, keep the old API\x1b[201~"
      expect(inputCalls).toEqual([{ attachId: attachIds.at(-1), data: bytes }])
      expect(typed).toHaveBeenCalledWith("session-1", bytes)
      expect(editor).toHaveValue("")
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(inputCalls).toHaveLength(1)

      fireEvent.click(view.getByRole("button", { name: "Draft" }))
      await waitFor(() => expect(view.queryByRole("textbox", { name: "Prompt draft" })).toBeNull())
    })

    it("keeps the draft and says why when the agent waits for permission", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      snapshot.sessions[0] = { ...snapshot.sessions[0], sessionId: "session-1", life: "live", agent: { agentId: "claude" }, activity: "waiting" }
      await withSessions(snapshot)
      const view = mount(new PanelApiFake("terminal:prompt-draft-waiting", true))
      attached("session-1")
      await settled()

      fireEvent.click(view.getByRole("button", { name: "Draft" }))
      const editor = await view.findByRole("textbox", { name: "Prompt draft" })
      fireEvent.change(editor, { target: { value: "answer" } })
      fireEvent.click(view.getByRole("button", { name: "Send to prompt" }))

      expect(inputCalls).toEqual([])
      expect(editor).toHaveValue("answer")
      expect(view.getByText("Nothing was inserted into session session-1: the agent is waiting for a choice or permission.")).toBeTruthy()
    })
  })

  describe("the Notes tab", () =>
  {
    it("inserts a gated prompt as one bracketed paste, preserves its trailing space and refocuses", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      snapshot.sessions[0] = { ...snapshot.sessions[0], sessionId: "session-1", life: "live", agent: { agentId: "claude" }, activity: "idle" }
      await withSessions(snapshot)
      const typed = vi.spyOn(drafts, "typed")
      mount(new PanelApiFake("terminal:prompt-insert", true))
      attached("session-1")
      await settled()
      const focuses = xtermMock.focuses
      expect(inputs.promptTarget("session-1")?.("Question: ", "insert")).toEqual({ ok: true })
      const bytes = "\x1b[200~Question: \x1b[201~"
      expect(inputCalls).toEqual([{ attachId: attachIds.at(-1), data: bytes }])
      expect(typed).toHaveBeenCalledWith("session-1", bytes)
      expect(drafts.composing("session-1")).toBe(true)
      await waitFor(() => expect(xtermMock.focuses).toBeGreaterThan(focuses + 1))
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(inputCalls).toHaveLength(1)
    })

    it("submits a prompt with a delayed Enter and keeps the caret in the terminal", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      snapshot.sessions[0] = { ...snapshot.sessions[0], sessionId: "session-1", life: "live", agent: { agentId: "codex" }, activity: "idle" }
      await withSessions(snapshot)
      const typed = vi.spyOn(drafts, "typed")
      mount(new PanelApiFake("terminal:prompt-submit", true))
      attached("session-1")
      await settled()
      const focuses = xtermMock.focuses
      expect(inputs.promptTarget("session-1")?.("Results", "submit")).toEqual({ ok: true })
      expect(inputCalls).toEqual([{ attachId: attachIds.at(-1), data: "\x1b[200~Results\x1b[201~" }])
      await waitFor(() => expect(inputCalls).toEqual([
        { attachId: attachIds.at(-1), data: "\x1b[200~Results\x1b[201~" },
        { attachId: attachIds.at(-1), data: "\r" },
      ]))
      expect(typed).toHaveBeenLastCalledWith("session-1", "\r")
      expect(xtermMock.focuses).toBeGreaterThan(focuses + 1)
    })

    it("activates a hidden owning terminal before the deferred prompt focus", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      snapshot.sessions[0] = { ...snapshot.sessions[0], sessionId: "session-1", life: "live", agent: { agentId: "claude" }, activity: "idle" }
      await withSessions(snapshot)
      const api = new PanelApiFake("terminal:hidden-prompt")
      const activate = vi.spyOn(api, "activate")
      mount(api)
      attached("session-1")
      await settled()
      const focuses = xtermMock.focuses
      expect(inputs.promptTarget("session-1")?.("Question: ", "insert")).toEqual({ ok: true })
      expect(activate).toHaveBeenCalledOnce()
      await waitFor(() => expect(xtermMock.focuses).toBeGreaterThan(focuses + 2))
      expect(inputCalls).toEqual([{ attachId: attachIds.at(-1), data: "\x1b[200~Question: \x1b[201~" }])
    })

    it("refuses prompt insertion while the agent waits for permission", async () =>
    {
      const snapshot = SessionsFixtures.mixed()
      snapshot.sessions[0] = { ...snapshot.sessions[0], sessionId: "session-1", life: "live", agent: { agentId: "claude" }, activity: "waiting" }
      await withSessions(snapshot)
      const api = new PanelApiFake("terminal:prompt-wait")
      const activate = vi.spyOn(api, "activate")
      mount(api)
      attached("session-1")
      await settled()
      expect(inputs.promptTarget("session-1")?.("Question: ", "insert")).toEqual({ ok: false, reason: "agent-waiting" })
      expect(inputCalls).toEqual([])
      expect(activate).not.toHaveBeenCalled()
    })

    it("registers no prompt target for remote terminals", async () =>
    {
      const registerPrompt = vi.spyOn(inputs, "registerPrompt")
      mountRemote(new PanelApiFake("terminal:remote-prompt"))
      await settled()
      expect(inputs.promptTarget("remote-session")).toBeUndefined()
      expect(registerPrompt).not.toHaveBeenCalled()
    })
    function sidebarAt(activeView: string): Record<string, unknown>
    {
      return { sidebar: { visible: true, width: 440, activeView } }
    }

    it("draws five tabs under a dock titled Tools", () =>
    {
      const view = mount(new PanelApiFake("terminal:notes-tabs"), "session-1", { params: sidebarAt("workingTree") })

      const dock = view.getByRole("complementary", { name: "Tools" })
      expect(within(dock).getAllByRole("tab").map((tab) => tab.textContent))
        .toEqual(["File Changes", "Changelog", "Explorer", "Notes", "Todo"])
      expect(view.queryByRole("complementary", { name: "File tools" })).toBeNull()
      expect(notesReads).toEqual([])
    })

    it("draws no sidebar and reads no notes for a remote terminal", async () =>
    {
      const view = mountRemote(new PanelApiFake("terminal:remote-notes"), undefined, undefined, sidebarAt("notes"))
      await settled()

      expect(view.container.querySelector(".jamat-sidebar")).toBeNull()
      expect(view.queryAllByRole("tab")).toEqual([])
      expect(notesReads).toEqual([])
    })

    it("stores a click on Notes in the layout and reads the notes once", async () =>
    {
      notesStored = [{ text: "remember the release notes" }]
      const api = new PanelApiFake("terminal:notes-click")
      const view = mount(api, "session-1", { params: sidebarAt("workingTree") })

      fireEvent.click(view.getByRole("tab", { name: "Notes" }))

      expect(api.paramsValue().sidebar).toMatchObject({ visible: true, activeView: "notes" })
      expect(await view.findByRole("textbox", { name: "Note 1" })).toHaveValue("remember the release notes")
      expect(notesReads).toEqual(["session-1"])
    })

    it("opens Notes from a restored layout and keeps it through the sidebar toggle", async () =>
    {
      const fileTools = new PanelFileToolsRegistry()
      const view = mount(new PanelApiFake("terminal:notes-restore"), "session-1", {
        params: sidebarAt("notes"),
        fileTools,
      })

      await view.findByRole("textbox", { name: "Note 1" })
      expect(notesReads).toEqual(["session-1"])
      act(() => fileTools.toggle("terminal:notes-restore"))
      expect(view.container.querySelector(".jamat-sidebar")).toHaveAttribute("aria-hidden", "true")

      act(() => fileTools.toggle("terminal:notes-restore"))
      const dock = view.getByRole("complementary", { name: "Tools" })
      expect(within(dock).getByRole("tab", { name: "Notes" })).toHaveAttribute("aria-selected", "true")
      expect(within(dock).getByRole("textbox", { name: "Note 1" })).toBeTruthy()
      expect(notesReads).toEqual(["session-1"])
    })

    it("reads neither the working tree nor the Changelog while Notes is shown", async () =>
    {
      const view = mount(new PanelApiFake("terminal:notes-quiet"), "session-1", { params: sidebarAt("notes") })
      attached("session-1")

      await view.findByRole("textbox", { name: "Note 1" })
      await settled()

      expect(workingTreeReads).toEqual([])
      expect(fileChangesReads).toBe(0)
    })

    it("restores the four sidebar tabs and the retired Processes key without rebuilding the terminal", async () =>
    {
      const api = new PanelApiFake("terminal:notes-layout")
      const view = mount(api, "session-1", { params: sidebarAt("workingTree") })
      const screen = view.container.querySelector(".jamat-terminal__screen")
      const attaches = attachIds.length

      for (const [key, name] of [
        ["fileChanges", "Changelog"],
        ["directoryExplorer", "Explorer"],
        ["notes", "Notes"],
        ["processes", "File Changes"],
        ["workingTree", "File Changes"],
      ] as const)
      {
        view.rerender(panelOf(api, "session-1", { params: sidebarAt(key) }))
        await settled()
        expect(view.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true")
        expect(view.container.querySelector(".jamat-terminal__screen")).toBe(screen)
      }
      expect(attachIds).toHaveLength(attaches)
    })

    it("pastes a note as one bracketed paste without Enter, counts it as typed and gives the caret back", async () =>
    {
      notesStored = [{ text: "  fix the build\n" }]
      const typed = vi.spyOn(drafts, "typed")
      const view = mount(new PanelApiFake("terminal:notes-paste"), "session-1", { params: sidebarAt("notes") })
      attached("session-1")
      await view.findByRole("textbox", { name: "Note 1" })
      const focuses = xtermMock.focuses

      fireEvent.click(view.getByRole("button", { name: "Paste" }))

      const bytes = "\x1b[200~fix the build\x1b[201~"
      expect(inputCalls).toEqual([{ attachId: attachIds.at(-1), data: bytes }])
      expect(typed).toHaveBeenCalledWith("session-1", bytes)
      expect(drafts.composing("session-1")).toBe(true)
      await waitFor(() => expect(xtermMock.focuses).toBe(focuses + 1))
      expect(view.getByRole("textbox", { name: "Note 1" })).toHaveValue("")
    })

    it("pastes the reference of a session row dropped from the sessions tree", async () =>
    {
      const typed = vi.spyOn(drafts, "typed")
      const view = mount(new PanelApiFake("terminal:session-drop"), "session-1")
      attached("session-1")
      const data = new Map<string, string>()
      SessionDrag.write({ setData: (format, value) => data.set(format, value) }, { kind: "local", sessionId: "session-2" })
      const dataTransfer = { types: [...data.keys()], getData: (format: string) => data.get(format) ?? "", dropEffect: "none" }
      const section = view.container.querySelector(".jamat-terminal")!

      expect(fireEvent.dragOver(section, { dataTransfer })).toBe(false)
      expect(dataTransfer.dropEffect).toBe("copy")
      fireEvent.drop(section, { dataTransfer })

      const bytes = "\x1b[200~reference of session-2\x1b[201~"
      await waitFor(() => expect(inputCalls).toEqual([{ attachId: attachIds.at(-1), data: bytes }]))
      expect(typed).toHaveBeenCalledWith("session-1", bytes)
    })

    it("leaves a drag without a session row to dockview", async () =>
    {
      const view = mount(new PanelApiFake("terminal:other-drop"), "session-1")
      attached("session-1")
      const dataTransfer = { types: ["text/plain"], getData: () => "jamat-tab:token", dropEffect: "none" }
      const section = view.container.querySelector(".jamat-terminal")!

      expect(fireEvent.dragOver(section, { dataTransfer })).toBe(true)
      fireEvent.drop(section, { dataTransfer })

      await settled()
      expect(inputCalls).toEqual([])
    })

    it("offers no Paste while the terminal is not live, and reports nothing", async () =>
    {
      notesStored = [{ text: "draft" }]
      const typed = vi.spyOn(drafts, "typed")
      const view = mount(new PanelApiFake("terminal:notes-not-live"), "session-1", { params: sidebarAt("notes") })
      await view.findByRole("textbox", { name: "Note 1" })
      expect(view.getByRole("button", { name: "Paste" })).toBeDisabled()

      push({ type: "terminal.status", status: "read-only", detail: null })
      fireEvent.click(view.getByRole("button", { name: "Paste" }))

      expect(view.getByRole("button", { name: "Paste" })).toBeDisabled()
      expect(inputCalls).toEqual([])
      expect(typed).not.toHaveBeenCalled()
      expect(view.getByRole("textbox", { name: "Note 1" })).toHaveValue("draft")
    })

    it("empties the draft count after an import took the prompt, and keeps it after a partial one", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      const view = mount(new PanelApiFake("terminal:notes-import"), "s-working", { params: sidebarAt("notes") })
      attached("s-working")
      await view.findByRole("textbox", { name: "Note 1" })
      drafts.typed("s-working", "hello")
      const importButton = (): HTMLElement => view.getByRole("button", { name: "Import from prompt" })

      importAnswer = {
        kind: "partial",
        notes: [{ text: "hello" }],
        index: 0,
        reason: "text-remains",
        detail: "part of the prompt is still there",
      }
      fireEvent.click(importButton())
      await waitFor(() => expect(importButton()).not.toBeDisabled())
      expect(notesImports).toEqual(["s-working"])
      expect(drafts.status("s-working").characters).toBe(5)

      importAnswer = { kind: "taken", notes: [{ text: "hello" }, { text: "hello" }], index: 1 }
      fireEvent.click(importButton())
      await waitFor(() => expect(view.getAllByRole("textbox")).toHaveLength(2))
      await waitFor(() => expect(importButton()).not.toBeDisabled())
      expect(notesImports).toEqual(["s-working", "s-working"])
      expect(drafts.status("s-working").characters).toBe(0)
    })

    it.each([
      ["a live Claude session", "s-working", true],
      ["a live Codex session", "s-waiting", true],
      ["a plain shell", "s-shell", false],
    ] as const)("offers Import from prompt for %s: %s", async (_label, sessionId, offered) =>
    {
      await withSessions(SessionsFixtures.mixed())
      const view = mount(new PanelApiFake("terminal:notes-offer"), sessionId, { params: sidebarAt("notes") })
      attached(sessionId)
      await view.findByRole("textbox", { name: "Note 1" })

      expect(view.queryByRole("button", { name: "Import from prompt" }) !== null).toBe(offered)
    })

    it("keeps the editors of an ended agent and offers neither Paste nor Import", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      notesStored = [{ text: "after the run" }]
      const view = mount(new PanelApiFake("terminal:notes-ended"), "s-working", { params: sidebarAt("notes") })
      attached("s-working")
      push({ type: "terminal.exit", runtimeSessionId: "s-working", generation: 1, exitCode: 0 })
      const editor = await view.findByRole("textbox", { name: "Note 1" })

      expect(view.getByRole("button", { name: "Paste" })).toBeDisabled()
      expect(view.queryByRole("button", { name: "Import from prompt" })).toBeNull()
      expect(editor).not.toHaveAttribute("readonly")
      fireEvent.change(editor, { target: { value: "edited after the run" } })
      expect(editor).toHaveValue("edited after the run")
    })
  })

  it("says nothing at all once it is simply working", () =>
  {
    const view = mount(new PanelApiFake("terminal:1"))
    push({
      type: "terminal.attached",
      writer: true,
      session: {
        runtimeSessionId: "session-1",
        generation: 1,
        alive: true,
        cols: 80,
        rows: 24,
        outputSeq: 0,
        outputEpoch: 1,
        lastOutputAt: null,
        startedAt: 1,
      },
    })
    expect(noteOf(view)).toBeNull()
    expect(store.get("terminal:1")).toEqual({ primary: null, secondary: null, badges: [] })
  })

  it("attaches again when the document refresh registry announces its session", async () =>
  {
    mount(new PanelApiFake("terminal:1"))
    const before = [...attachIds]

    act(() => refresh.restarted("session-1"))
    await act(async () => { await Promise.resolve() })

    expect(attachIds).toHaveLength(before.length + 1)
    expect(attachIds.at(-1)).not.toBe(before.at(-1))
  })

  it("carries the library's own words into the note and a mark onto the tab", () =>
  {
    const view = mount(new PanelApiFake("terminal:1"))
    push({ type: "terminal.status", status: "read-only", detail: "another controller holds the Host" })
    expect(noteOf(view))
      .toBe("Read-only: what you type is not being sent. another controller holds the Host")
    expect(store.get("terminal:1").primary).toMatchObject({ tone: "attention" })

    push({ type: "terminal.status", status: "lost", detail: null })
    expect(noteOf(view)).toBe("This terminal is gone.")
    expect(store.get("terminal:1").primary).toMatchObject({ tone: "danger" })
  })

  // A session that finished on its own is not one a restart interrupted: the exit code is what
  // the panel is for reading there, and there is nothing to offer beside it.
  it("reports an exit and offers nothing beyond it", () =>
  {
    const view = mount(new PanelApiFake("terminal:1"))
    push({ type: "terminal.exit", runtimeSessionId: "session-1", generation: 1, exitCode: 7 })
    expect(noteOf(view)).toBe("The session ended with exit code 7.")
    expect(view.container.querySelectorAll(".jamat-terminal button")).toHaveLength(0)
    expect(store.get("terminal:1").primary).toMatchObject({ glyph: "✕" })
  })

  /**
   * The complaint this answers: a row two inches away went green and the tab beside it stayed blank.
   * The mark is the tree's own character, taken from the same document, so the two cannot drift.
   */
  describe("the session mark", () =>
  {
    it("shows a broom while context compaction is running", async () =>
    {
      const mixed = SessionsFixtures.mixed()
      await withSessions({
        ...mixed,
        sessions: mixed.sessions.map((session) => session.sessionId === "s-working"
          ? { ...session, compacting: true as const } : session),
      })
      mount(new PanelApiFake("terminal:1"), "s-working")
      expect(store.get("terminal:1").primary)
        .toEqual({ glyph: "🧹", tone: "ok", title: "compacting context" })
    })

    it("draws what the sessions document says this session is doing", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      mount(new PanelApiFake("terminal:1"), "s-working")

      expect(store.get("terminal:1").primary)
        .toEqual({ glyph: "●", tone: "ok", title: "working" })
    })

    it("distinguishes background work without losing the green tone", async () =>
    {
      const mixed = SessionsFixtures.mixed()
      await withSessions({
        ...mixed,
        sessions: mixed.sessions.map((session) => session.sessionId === "s-working"
          ? { ...session, activityDetail: "background" as const }
          : session),
      })
      mount(new PanelApiFake("terminal:1"), "s-working")

      expect(store.get("terminal:1").primary)
        .toEqual({ glyph: "◉", tone: "ok", title: "background work" })
    })

    it("keeps the attachment in the second slot while the record says the session runs", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      mount(new PanelApiFake("terminal:1"), "s-waiting")

      expect(store.get("terminal:1").primary)
        .toEqual({ glyph: "◆", tone: "attention", title: "waiting" })
      expect(store.get("terminal:1").secondary).toMatchObject({ glyph: "·", tone: "muted" })
    })

    it("carries only the worktree badge for a worktree session with no commit review open", async () =>
    {
      await withSessions(SessionsFixtures.stoppedWorktree())
      mount(new PanelApiFake("terminal:1"), "s-clean")

      expect(store.get("terminal:1").badges.map((badge) => badge.key)).toEqual(["worktree"])
    })

    it("carries no badge at all for a session outside a worktree with a clean copy", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      mount(new PanelApiFake("terminal:1"), "s-shell")

      expect(store.get("terminal:1").badges).toEqual([])
    })

    it("marks an SVN worktree session on its tab and keeps the attachment signal", async () =>
    {
      const svn = SessionsFixtures.svnWorktrees()
      await withSessions({
        ...svn,
        sessions: svn.sessions.map((session) => session.sessionId === "s-svn"
          ? { ...session, life: "live" as const, activity: "waiting" as const } : session),
      })
      mount(new PanelApiFake("terminal:1"), "s-svn")

      expect(store.get("terminal:1").badges).toEqual([{
        key: "worktree",
        text: "WT",
        tone: "accent",
        title: "SVN worktree C:/Projects/NodeJs/AppJamatV3/.worktrees/014-svn-worktree",
      }])
      expect(store.get("terminal:1").secondary).toMatchObject({ glyph: "·", tone: "muted" })
    })

    it("says on the worktree badge why the worktree is still there", async () =>
    {
      const svn = SessionsFixtures.svnWorktrees()
      await withSessions({
        ...svn,
        sessions: svn.sessions.map((session) => session.sessionId === "s-svn" && session.worktree
          ? { ...session, worktree: { ...session.worktree, cleanup: { phase: "kept" as const, reason: "2 changes", summary: "kept: 2 changes" } } }
          : session),
      })
      mount(new PanelApiFake("terminal:1"), "s-svn")

      expect(store.get("terminal:1").badges).toEqual([{
        key: "worktree",
        text: "WT",
        tone: "accent",
        title: "SVN worktree C:/Projects/NodeJs/AppJamatV3/.worktrees/014-svn-worktree; kept: 2 changes",
      }])
    })

    it("marks a clean session red while its commit dialog remains open", async () =>
    {
      await withSessions(SessionsFixtures.stoppedWorktree())
      const commitOpen = new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 1, sessionIds: ["s-clean"] } }), subscribe: () => () => undefined, reportError: vi.fn() })
      const stop = commitOpen.start()
      try
      {
        mount(new PanelApiFake("terminal:1"), "s-clean", { commitOpen })
        await waitFor(() => expect(store.get("terminal:1").badges[0]).toEqual(
          { key: "vcs", text: "*", tone: "danger", title: "Commit review pending" },
        ))
        expect(store.get("terminal:1").primary).toEqual({ glyph: "!", tone: "danger", title: "Commit review required" })
      }
      finally { stop() }
    })

    it("marks a session with uncommitted changes grey, with the tree's title", async () =>
    {
      await withSessions(SessionsFixtures.stoppedWorktree())
      const uncommitted = uncommittedOf({ "s-clean": { files: 2, sample: ["app/a.ts", "docs/b.md"] } })
      const stop = uncommitted.start()
      try
      {
        mount(new PanelApiFake("terminal:1"), "s-clean", { uncommitted })
        await waitFor(() => expect(store.get("terminal:1").badges.filter((badge) => badge.key === "vcs")).toEqual([
          { key: "vcs", text: "*", tone: "muted", title: "Uncommitted session changes: 2 files\napp/a.ts\ndocs/b.md" },
        ]))
        expect(store.get("terminal:1").primary?.glyph).not.toBe("!")
      }
      finally { stop() }
    })

    it("turns the uncommitted mark red while a commit review is open", async () =>
    {
      await withSessions(SessionsFixtures.stoppedWorktree())
      const uncommitted = uncommittedOf({ "s-clean": { files: 1, sample: ["a.ts"] } })
      const commitOpen = new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 1, sessionIds: ["s-clean"] } }), subscribe: () => () => undefined, reportError: vi.fn() })
      const stops = [uncommitted.start(), commitOpen.start()]
      try
      {
        mount(new PanelApiFake("terminal:1"), "s-clean", { uncommitted, commitOpen })
        await waitFor(() => expect(store.get("terminal:1").badges.filter((badge) => badge.key === "vcs")).toEqual([
          { key: "vcs", text: "*", tone: "danger", title: "Commit review pending" },
        ]))
      }
      finally { for (const stop of stops) stop() }
    })

    it("keeps the worktree badge beside the uncommitted mark, under unique keys", async () =>
    {
      const svn = SessionsFixtures.svnWorktrees()
      await withSessions({
        ...svn,
        sessions: svn.sessions.map((session) => session.sessionId === "s-svn"
          ? { ...session, life: "live" as const, activity: "waiting" as const } : session),
      })
      const uncommitted = uncommittedOf({ "s-svn": { files: 1, sample: ["a.ts"] } })
      const stop = uncommitted.start()
      try
      {
        mount(new PanelApiFake("terminal:1"), "s-svn", { uncommitted })
        await waitFor(() => expect(store.get("terminal:1").badges).toEqual([
          { key: "vcs", text: "*", tone: "muted", title: "Uncommitted session changes: 1 file\na.ts" },
          { key: "worktree", text: "WT", tone: "accent", title: "SVN worktree C:/Projects/NodeJs/AppJamatV3/.worktrees/014-svn-worktree" },
        ]))
      }
      finally { stop() }
    })

    it("draws no uncommitted mark on the tab of a remote session", async () =>
    {
      const uncommitted = uncommittedOf({ "remote-session": { files: 1, sample: ["a.ts"] } })
      const stop = uncommitted.start()
      try
      {
        await act(async () => { await Promise.resolve() })
        expect(uncommitted.current().snapshot?.sessions).toHaveProperty("remote-session")
        mountRemote(new PanelApiFake("terminal:remote"), "remote-pc::default::stable", "remote-session", {}, {}, uncommitted)
        await act(async () => { await Promise.resolve() })
        expect(store.get("terminal:remote").badges).toEqual([])
      }
      finally { stop() }
    })

    it("offers a hidden review again after closing its pane and removes the offer when cancelled", async () =>
    {
      await withSessions(SessionsFixtures.stoppedWorktree())
      const review = { draftId: "failed-review", sessionId: "s-clean", vcs: "svn" as const,
        scopeRoot: "C:/outside/project", paths: ["C:/outside/project/report.md"], workflow: false }
      let snapshot = { revision: 1, sessionIds: ["s-clean"], reviews: [review, { ...review, draftId: "foreign", sessionId: "other" }] }
      let changed = (): void => {}
      const commitOpen = new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: snapshot }),
        subscribe: (listener) => { changed = listener; return () => {} }, reportError: vi.fn() })
      const stop = commitOpen.start()
      try
      {
        const api = new PanelApiFake("terminal:1")
        const view = mount(api, "s-clean", { commitOpen })
        fireEvent.click(await view.findByRole("button", { name: "Pending commit reviews" }))
        expect(view.getAllByRole("menuitem")).toHaveLength(1)
        fireEvent.click(view.getByRole("menuitem", { name: /Open SVN review/ }))
        expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([expect.objectContaining({
          kind: "commit", reviewId: "failed-review", scopeRoot: review.scopeRoot, paths: review.paths,
        }) as unknown])
        expect(view.queryByRole("button", { name: "Pending commit reviews" })).toBeNull()
        fireEvent.click(view.getByRole("button", { name: "Close Commit SVN" }))
        expect(await view.findByRole("button", { name: "Pending commit reviews" })).not.toBeNull()
        snapshot = { revision: 2, sessionIds: [], reviews: [] }
        act(() => changed())
        await waitFor(() => expect(view.queryByRole("button", { name: "Pending commit reviews" })).toBeNull())
        expect(store.get("terminal:1").primary?.title).not.toBe("Commit review required")
      }
      finally { stop() }
    })

    it("brings the pending review forward when somebody switches to its session", async () =>
    {
      await withSessions(SessionsFixtures.stoppedWorktree())
      const review = { draftId: "waiting-review", sessionId: "s-clean", vcs: "svn" as const, scopeRoot: "C:/outside/project", workflow: false }
      const commitOpen = new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 1, sessionIds: ["s-clean"], reviews: [review] } }),
        subscribe: () => () => {}, reportError: vi.fn() })
      const stop = commitOpen.start()
      try
      {
        const api = new PanelApiFake("terminal:1")
        const view = mount(api, "s-clean", { commitOpen })
        await view.findByRole("button", { name: "Pending commit reviews" })
        api.emitActive(true)
        await waitFor(() => expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([expect.objectContaining({
          kind: "commit", reviewId: "waiting-review" }) as unknown]))
        const split = PanelSplitParams.of(api.paramsValue())
        expect(split.active).toBe(split.items[0].key)
        // A second switch finds it already shown and opens no second item.
        api.emitActive(false)
        api.emitActive(true)
        expect(PanelSplitParams.of(api.paramsValue()).items).toHaveLength(1)
      }
      finally { stop() }
    })

    /**
     * A Finish that the agent took to "Ready for validation" showed only the terminal when its tab was
     * opened later: the review has no draft before its pane mounts (Plugins 026, 2026-12-14).
     */
    describe("a Finish that waits for its review", () =>
    {
      const withReview = (round: number, state: "waits" | "done" = "waits"): SessionsSnapshot =>
      {
        const held = SessionsFixtures.stoppedWorktree()
        return { ...held, sessions: held.sessions.map((session) => session.sessionId === "s-clean"
          ? { ...session, workflow: { kind: "finish" as const, workflowId: "finish-1", title: "Finish of s-clean", badge: "needs you",
            summary: "Ready for validation", open: true, actions: [], rounds: [{ title: `Round ${round}`, steps: [{
              key: `${round}:review`, title: "Review", detail: "", state, startedAt: 1, endedAt: null, target: { kind: "none" as const },
              body: { kind: "commit" as const, vcs: "svn" as const, scopeRoot: "C:/worktree" } }] }] } }
          : session) }
      }
      const workflowKey = PanelSplitParams.workflowItemOf("s-clean").key
      const file = { kind: "file" as const, key: "doc-md", title: "notes.md",
        source: { kind: "workspace" as const, sessionId: "s-clean", path: "C:/worktree/notes.md" } }

      it("opens Session actions in front when its tab opens", async () =>
      {
        await withSessions(withReview(1))
        const api = new PanelApiFake("terminal:1")
        mount(api, "s-clean")
        await waitFor(() => expect(PanelSplitParams.of(api.paramsValue()).active).toBe(workflowKey))
        expect(PanelSplitParams.of(api.paramsValue()).items).toHaveLength(1)
      })

      it("brings Session actions over a document once per review and again on a switch to the tab", async () =>
      {
        let current = withReview(1)
        await withSessions(() => current)
        const api = new PanelApiFake("terminal:1")
        const view = mount(api, "s-clean", { params: { split: { ratio: 0.5, active: file.key,
          items: [file, PanelSplitParams.workflowItemOf("s-clean")] } } })
        const front = (): string | null => PanelSplitParams.of(api.paramsValue()).active
        await waitFor(() => expect(front()).toBe(workflowKey))

        // The person goes back to the document: an unrelated change of the session leaves it in front.
        fireEvent.click(view.getByRole("tab", { name: /notes\.md/ }))
        expect(front()).toBe(file.key)
        current = { ...withReview(1), revision: current.revision + 1 }
        await act(() => { sessions.refresh(); return Promise.resolve() })
        expect(front()).toBe(file.key)

        act(() => { api.emitActive(false); api.emitActive(true) })
        expect(front()).toBe(workflowKey)

        fireEvent.click(view.getByRole("tab", { name: /notes\.md/ }))
        current = { ...withReview(2), revision: current.revision + 1 }
        await act(() => { sessions.refresh(); return Promise.resolve() })
        await waitFor(() => expect(front()).toBe(workflowKey))
        expect(PanelSplitParams.of(api.paramsValue()).items).toHaveLength(2)
      })

      it("leaves the split alone while no review waits", async () =>
      {
        await withSessions(withReview(1, "done"))
        const api = new PanelApiFake("terminal:1")
        mount(api, "s-clean")
        await act(async () => { await Promise.resolve() })
        api.emitActive(true)
        expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([])
      })
    })

    it("recovers a pending Finish review through Session actions", async () =>
    {
      await withSessions(SessionsFixtures.stoppedWorktree())
      const commitOpen = new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 1, sessionIds: ["s-clean"],
        reviews: [{ draftId: "finish-review", sessionId: "s-clean", vcs: "svn", scopeRoot: "C:/worktree", workflow: true }] } }),
        subscribe: () => () => {}, reportError: vi.fn() })
      const stop = commitOpen.start()
      try
      {
        const api = new PanelApiFake("terminal:1")
        const view = mount(api, "s-clean", { commitOpen })
        fireEvent.click(await view.findByRole("button", { name: "Pending commit reviews" }))
        fireEvent.click(view.getByRole("menuitem", { name: /Open SVN review/ }))
        expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([expect.objectContaining({ kind: "workflow", sessionId: "s-clean" }) as unknown])
        expect(view.queryByRole("button", { name: "Pending commit reviews" })).toBeNull()
      }
      finally { stop() }
    })

    // Two crosses beside each other read as a bug, not as two facts.
    it("says a session is over once, not twice", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      const view = mount(new PanelApiFake("terminal:1"), "s-ended")
      push({ type: "terminal.exit", runtimeSessionId: "s-ended", generation: 1, exitCode: 1 })

      expect(noteOf(view)).toBe("The session ended with exit code 1.")
      expect(store.get("terminal:1").primary).toEqual({ glyph: "×", tone: "muted", title: "ended" })
      expect(store.get("terminal:1").secondary).toBeNull()
    })

    /**
     * The colour comes from the same document the mark does, so a session drawn on a tab and on a
     * row cannot end up two different colours.
     */
    it("publishes the colour the document gives this session, and none where it gives one", async () =>
    {
      const mixed = SessionsFixtures.mixed()
      await withSessions({
        ...mixed,
        sessions: mixed.sessions.map((session) =>
          session.sessionId === "s-working" ? { ...session, color: "teal" as const } : session),
      })
      mount(new PanelApiFake("terminal:1"), "s-working")
      mount(new PanelApiFake("terminal:2"), "s-waiting")

      expect(store.get("terminal:1").color).toBe("teal")
      expect(store.get("terminal:2").color).toBeUndefined()
    })

    /**
     * The panel knows an exit code and nothing else, and the code is the one thing that cannot
     * answer how it ended: a session somebody finished is killed to end it, so Windows leaves
     * `0xC000013A` behind. Saying that number back to the person who pressed Finish reads as their
     * own action having gone wrong.
     */
    it("says a session finished rather than reciting the code the kill left behind", async () =>
    {
      await withSessions(SessionsFixtures.stoppedWorktree())
      const view = mount(new PanelApiFake("terminal:1"), "s-dirty")
      push({
        type: "terminal.exit",
        runtimeSessionId: "s-dirty",
        generation: 1,
        exitCode: -1073741510,
      })

      expect(noteOf(view)).toBe("The session finished.")
    })

    it("keeps the code where the ending was not asked for", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      const view = mount(new PanelApiFake("terminal:1"), "s-ended")
      push({ type: "terminal.exit", runtimeSessionId: "s-ended", generation: 1, exitCode: 1 })

      expect(noteOf(view)).toBe("The session ended with exit code 1.")
    })

    // The record is gone but the screen is still open: the mark the panel had is better than none.
    it("falls back to the attachment when there is no record to read", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      mount(new PanelApiFake("terminal:1"), "session-nobody-has")

      expect(store.get("terminal:1").primary).toMatchObject({ glyph: "·", tone: "muted" })
      expect(store.get("terminal:1").secondary).toBeNull()
    })
  })

  it("focuses the terminal when its tab becomes active, and not when it stops being", () =>
  {
    const api = new PanelApiFake("terminal:1")
    mount(api)

    api.emitActive(false)
    expect(xtermMock.focuses).toBe(0)
    api.emitActive(true)
    expect(xtermMock.focuses).toBe(1)
  })

  /**
   * A tab that OPENS active never fires that event: it was active before this panel mounted. That is
   * every session created from the launcher, and it is the one somebody is about to type into.
   */
  it("focuses a terminal that opens already active", () =>
  {
    mount(new PanelApiFake("terminal:1", true))

    expect(xtermMock.focuses).toBe(1)
  })

  /** A file beside the terminal is read, not typed into, so going back to the session is the prompt. */
  it.each([true, false])("gives a switch to the terminal and not to a file in the split (%s)", async (active) =>
  {
    const outside = render(<button type="button">Other panel</button>).getByRole("button")
    outside.focus()
    const item = TerminalPanelFixtures.splitItem(1)
    const api = new PanelApiFake("terminal:file-focus", active)
    const view = mount(api, "session-1", {
      params: { split: { ratio: 0.5, active: item.key, items: [item] } },
    })
    await view.findByLabelText("Split file")
    expect(xtermMock.focuses).toBe(active ? 1 : 0)
    if (!active) expect(outside).toHaveFocus()

    api.emitActive(true)
    expect(xtermMock.focuses).toBe(active ? 2 : 1)
    act(() => { panelFocus.focus("terminal:file-focus") })
    expect(xtermMock.focuses).toBe(active ? 3 : 2)
  })

  it("gives a switch to the commit shown in the split", async () =>
  {
    const outside = render(<button type="button">Other panel</button>).getByRole("button")
    const commit = { kind: "commit", key: PanelSplitParams.commitKeyOf("svn", "."), title: "Commit", vcs: "svn", scopeRoot: "." }
    const api = new PanelApiFake("terminal:commit-focus", true)
    const view = mount(api, "session-1", {
      params: { split: { ratio: 0.5, active: commit.key, items: [commit] } },
    })
    const dialog = await view.findByLabelText("SVN commit dialog")
    expect(dialog).toHaveFocus()

    outside.focus()
    act(() => { panelFocus.focus("terminal:commit-focus") })
    expect(dialog).toHaveFocus()
    outside.focus()
    api.emitActive(true)
    expect(dialog).toHaveFocus()
    expect(xtermMock.focuses).toBe(0)
  })

  it("leaves the caret where it is when a commit that held it closes after its tab left the front", async () =>
  {
    const commit = { kind: "commit", key: PanelSplitParams.commitKeyOf("svn", "."), title: "Commit", vcs: "svn", scopeRoot: "." }
    const api = new PanelApiFake("terminal:commit-closed-behind", true)
    const view = mount(api, "session-1", {
      params: { split: { ratio: 0.5, active: commit.key, items: [commit] } },
    })
    const dialog = await view.findByLabelText("SVN commit dialog")
    expect(dialog).toHaveFocus()
    view.getByRole("button", { name: "Close commit" }).focus()

    api.emitActive(false)
    fireEvent.click(view.getByRole("button", { name: "Close commit" }))
    await waitFor(() => expect(view.queryByLabelText("SVN commit dialog")).toBeNull())
    expect(xtermMock.focuses).toBe(0)
  })

  it("gives a switch to the terminal while the commit waits behind a file", async () =>
  {
    const file = TerminalPanelFixtures.splitItem(1)
    const commit = { kind: "commit", key: PanelSplitParams.commitKeyOf("svn", "."), title: "Commit", vcs: "svn", scopeRoot: "." }
    const view = mount(new PanelApiFake("terminal:hidden-commit", true), "session-1", {
      params: { split: { ratio: 0.5, active: file.key, items: [commit, file] } },
    })
    await view.findByLabelText("Split file")
    expect(xtermMock.focuses).toBe(1)

    act(() => { panelFocus.focus("terminal:hidden-commit") })
    expect(xtermMock.focuses).toBe(2)
  })

  it("keeps a workflow review mounted while a sibling diff is selected", async () =>
  {
    const snapshot = SessionsFixtures.mixed()
    const info = snapshot.sessions.find((session) => session.sessionId === "s-working")!
    info.actions = { sections: [{ kind: "finish", workflowId: "finish-1", title: "Finish", badge: "waits", summary: "", open: true,
      actions: [{ id: "finish-again", label: "Commit & merge", primary: true, place: "step", requiresCommit: true }],
      rounds: [{ title: "Finish", steps: [{ key: "1:changes", title: "Changes", detail: "", state: "waits", startedAt: null, endedAt: null,
        target: { kind: "none" }, body: { kind: "commit", vcs: "svn", scopeRoot: "Q:/work" } }] }] }] }
    await withSessions(snapshot)
    const file = TerminalPanelFixtures.splitItem(1)
    const workflow = PanelSplitParams.workflowItemOf("s-working")
    const view = mount(new PanelApiFake("terminal:workflow-review", true), "s-working", {
      params: { split: { ratio: 0.5, active: workflow.key, items: [workflow, file] } },
    })
    const editor = await view.findByLabelText("SVN commit dialog")
    act(() => { panelFocus.focus("terminal:workflow-review") })
    expect(view.getByRole("region", { name: "Review and publish" })).toHaveFocus()
    fireEvent.click(view.getByRole("tab", { name: /file-1/ }))
    expect(editor).toBeInTheDocument()
    expect(editor).not.toBeVisible()
    fireEvent.click(view.getByRole("tab", { name: /Session actions/ }))
    expect(view.getByLabelText("SVN commit dialog")).toBe(editor)
    expect(editor).toBeVisible()
    fireEvent.click(view.getByRole("button", { name: "Back to Session actions" }))
    fireEvent.click(view.getByRole("tab", { name: /file-1/ }))
    fireEvent.click(view.getByRole("tab", { name: /Session actions/ }))
    expect(view.getByRole("button", { name: "Review and publish" })).toBeVisible()
    expect(editor).not.toBeVisible()
  })

  /**
   * The two clicks dockview reports nothing for: a tab, or a tree row, of the session ALREADY in
   * front. Nothing becomes active, and the click has just taken the focus for the element under it.
   */
  it("offers its caret under its panel id, for a click that activates nothing", () =>
  {
    mount(new PanelApiFake("terminal:1", true))
    expect(xtermMock.focuses).toBe(1)

    expect(panelFocus.focus("terminal:1")).toBe(true)

    expect(xtermMock.focuses).toBe(2)
  })

  it("takes its caret away with it when the tab goes", () =>
  {
    const view = mount(new PanelApiFake("terminal:1", true))

    view.unmount()

    expect(panelFocus.focus("terminal:1")).toBe(false)
  })

  /** The menu is the panel's, not the hook's: the hook hands over one right click and this draws it. */
  describe("the menu a right click opens", () =>
  {
    function labels(): string[]
    {
      return [...document.querySelectorAll(".jamat-context-menu__label")]
        .map((label) => label.textContent ?? "")
    }

    function rightClick(view: RenderResult): void
    {
      const screen = view.container.querySelector(".jamat-terminal__screen")
      if (screen === null) throw new Error("the terminal drew no screen")
      act(() =>
      {
        screen.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
        )
      })
    }

    it("draws it where the click was, and closes it on Escape", async () =>
    {
      const view = mount(new PanelApiFake("terminal:1"))

      rightClick(view)

      expect(document.querySelector(".jamat-context-menu")).toBeTruthy()
      expect(labels()).toEqual(["Loading…"])
      await act(async () => { await Promise.resolve() })
      expect(labels()).toEqual(["Open project in VS Code", "Paste as text", "Paste"])

      act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })) })
      expect(document.querySelector(".jamat-context-menu")).toBeNull()
    })

    it("takes the menu with it when the tab closes", () =>
    {
      const view = mount(new PanelApiFake("terminal:1"))
      rightClick(view)

      view.unmount()

      expect(document.querySelector(".jamat-context-menu")).toBeNull()
    })

    /**
     * A second right click is a second menu, not the first one moved: what the first click found
     * would otherwise still be drawn - and still be clickable - over a place nobody pointed at,
     * where opening it silently succeeds for as long as the request is good for.
     */
    it("draws a second click with nothing of the first click's findings", async () =>
    {
      detections = [[{
        kind: "file",
        detectionId: "detection-file",
        path: "D:\\notes\\report.md",
        name: "report.md",
        line: 12,
        column: null,
        via: "direct",
        opensExternally: false,
      }]]
      const view = mount(new PanelApiFake("terminal:1"))

      rightClick(view)
      await act(async () => { await Promise.resolve() })
      expect(labels()).toContain("Open report.md:12")

      rightClick(view)

      expect(labels()).toEqual(["Loading…"])
      await act(async () => { await Promise.resolve() })
      expect(labels()).toEqual(["Open project in VS Code", "Paste as text", "Paste"])
    })

    it("opens a detected file in this panel split, never through the full-tab callback", async () =>
    {
      const share = vi.fn(() => Promise.resolve({ ok: true as const, value: undefined }))
      Object.assign(window.appClient, { tabs: { openSharedItem: share } })

      detections = [[{
        kind: "file",
        detectionId: "detection-file",
        path: "C:/work/report.ts",
        name: "report.ts",
        line: 12,
        column: null,
        via: "direct",
        opensExternally: false,
      }]]
      const api = new PanelApiFake("terminal:1")
      const openFile: TerminalPanelProps["openFile"] = vi.fn(() => Promise.resolve({
        kind: "opened" as const,
        panelId: "full-file-tab",
      }))
      const view = mount(api, "session-1", { openFile })

      rightClick(view)
      await act(async () => { await Promise.resolve() })
      fireEvent.click(view.getByRole("menuitem", { name: "Open report.ts:12" }))
      await act(async () =>
      {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(terminalFileOpens).toEqual([
        { requestId: "request-1", detectionId: "detection-file" },
      ])
      expect(openFile).not.toHaveBeenCalled()
      expect(share).toHaveBeenCalledOnce()
      expect(share).toHaveBeenCalledWith("session-1", { openId: expect.any(String) as unknown, item: { kind: "file", documentId: "changed-document" } })
      expect(releasedDocuments).toContain("changed-document")
      expect(PanelSplitParams.of(api.paramsValue())).toMatchObject({
        active: changedDocument.documentKey,
        items: [{
          key: changedDocument.documentKey,
          title: changedDocument.name,
          source: changedDocument.source,
        }],
      })
    })

    // Every item is bound to the attach the click happened on, so an attach that has been replaced
    // leaves a menu that can only fail.
    it("takes the menu back when its session is attached again", () =>
    {
      const view = mount(new PanelApiFake("terminal:1"))
      rightClick(view)
      expect(document.querySelector(".jamat-context-menu")).toBeTruthy()

      act(() => refresh.restarted("session-1"))

      expect(document.querySelector(".jamat-context-menu")).toBeNull()
    })
  })

  it("lets go of the dockview subscription and its decorations when it unmounts", () =>
  {
    const api = new PanelApiFake("terminal:1")
    const view = mount(api)
    expect(api.listenerCount()).toBe(1)

    view.unmount()
    expect(api.listenerCount()).toBe(0)
    expect(store.get("terminal:1")).toEqual({ primary: null, secondary: null, badges: [] })
  })

  /**
   * A restart the person asks for, in the tab they are already looking at. The panel still holds no
   * standing opinion about liveness: it acts on a click and learns the outcome from its own attach.
   */
  describe("a session that was interrupted", () =>
  {
    function block(view: RenderResult): HTMLElement | null
    {
      return view.container.querySelector(".jamat-terminal__interrupted")
    }

    function restartButton(view: RenderResult): HTMLButtonElement
    {
      const button = view.container.querySelector(".jamat-terminal__restart")
      if (!(button instanceof HTMLButtonElement)) throw new Error("no restart button is drawn")
      return button
    }

    async function mountRefused(
      code: string,
      detail = "session session-1 has no live runtime",
    ): Promise<RenderResult>
    {
      attachAnswer = { ok: false, code, detail }
      const view = mount(new PanelApiFake("terminal:1"))
      // The refusal travels back on the attach's own promise.
      await act(async () => { await Promise.resolve() })
      return view
    }

    it("offers to start the session again when there is no live runtime", async () =>
    {
      const view = await mountRefused("not-live")
      expect(block(view)?.textContent).toContain("This session was forcibly interrupted.")
      expect(restartButton(view)).toBeTruthy()
    })

    it("offers it when the Host could not be reached either", async () =>
    {
      const view = await mountRefused("host-unreachable", "no Host descriptor is published")
      expect(restartButton(view)).toBeTruthy()
    })

    // There is no record left to reopen, so the button would answer `not-found` every time.
    it("offers nothing when the session is not known any more", async () =>
    {
      const view = await mountRefused("unknown-session", "no session session-1")
      expect(block(view)).toBeNull()
      expect(noteOf(view)).toContain("This terminal is gone")
    })

    /**
     * What a restarted Host leaves behind. It keeps no runtimes across its own start, so the screen
     * the session exited on is gone and an attach can only be refused; until now the panel was empty
     * with an exit code under it. Both of the things that DO survive are read here.
     */
    describe("the post-mortem of a session whose runtime is gone", () =>
    {
      function postMortem(view: RenderResult): HTMLElement | null
      {
        return view.container.querySelector(".jamat-postmortem")
      }

      function entryOf(fileId: string, path: string): unknown
      {
        return {
          fileId,
          path,
          displayPath: path,
          nodeKind: "file",
          location: "worktree",
          status: "modified",
          previousPath: null,
          previousDisplayPath: null,
          modifiedAt: 1,
          size: 10,
        }
      }

      async function mountEnded(sessionId: string): Promise<RenderResult>
      {
        await withSessions(SessionsFixtures.stoppedWorktree())
        attachAnswer = { ok: false, code: "not-live", detail: `session ${sessionId} is not live` }
        const view = mount(new PanelApiFake("terminal:1"), sessionId)
        await act(async () => { await Promise.resolve() })
        return view
      }

      it("says how the session ended and what it last said", async () =>
      {
        transcriptAnswer = {
          kind: "messages",
          messages: [{
            role: "assistant",
            text: "the merge is clean",
            at: 1754400001000,
            textTruncated: false,
          }],
          bounds: { maxMessages: 10, maxCharactersPerMessage: 2_000, scannedBytes: 200 },
          earlierContentOmitted: false,
        }
        const view = await mountEnded("s-dirty")
        await act(async () => { await Promise.resolve() })

        expect(postMortem(view)?.textContent).toContain("Finished")
        expect(postMortem(view)?.textContent).toContain("the merge is clean")
        expect(transcriptReads).toEqual(["s-dirty"])
      })

      /**
       * The other half of what outlives the Host: what the session changed on disk. It is the panel's
       * own read handed down, so a dead session costs one list call rather than two.
       */
      it("says how many files the session changed", async () =>
      {
        fileChangesAnswer = {
          ok: true as const,
          value: {
            snapshotId: "snap-1",
            sessionId: "s-dirty",
            createdAt: 1,
            vcs: { id: "git", available: ["git"] },
            defaultBaseline: null,
            entries: [entryOf("f1", "src/one.ts"), entryOf("f2", "src/two.ts")],
            history: { groups: [], nextCursor: null },
            warnings: [],
          },
        }
        const view = await mountEnded("s-dirty")
        await act(async () => { await Promise.resolve() })

        await waitFor(() => expect(postMortem(view)?.textContent).toContain("2 files changed"))
      })

      // A block with the verdict is still worth having: a missing transcript says so in one line
      // rather than replacing what the panel could say with an error.
      it("keeps the verdict when there is no transcript to read", async () =>
      {
        transcriptAnswer = {
          kind: "none",
          code: "transcript-not-found",
          reason: "no transcript for this session",
        }
        const view = await mountEnded("s-dirty")
        await act(async () => { await Promise.resolve() })

        expect(postMortem(view)?.textContent).toContain("Finished")
        expect(postMortem(view)?.textContent).toContain("No transcript")
      })

      /**
       * While the Host still holds the dead runtime the screen it exited on is the better answer.
       * The session is one the snapshot DOES know, so the verdict is there and it is the attachment
       * state alone that keeps the block off - which is the guard this is about.
       */
      it("draws nothing while the screen of the exited runtime is still there", async () =>
      {
        await withSessions(SessionsFixtures.stoppedWorktree())
        const view = mount(new PanelApiFake("terminal:1"), "s-dirty")
        push({ type: "terminal.exit", runtimeSessionId: "s-dirty", generation: 1, exitCode: 7 })

        expect(noteOf(view)).toBe("The session finished.")
        expect(postMortem(view)).toBeNull()
        expect(transcriptReads).toEqual([])
      })

      // A worktree session whose setup waits for "Agree and run" has no runtime yet and failed nothing.
      it("says the setup waits for approval rather than that the session failed", async () =>
      {
        const stopped = SessionsFixtures.stoppedWorktree()
        await withSessions({ ...stopped, sessions: stopped.sessions.map((session) =>
        {
          const { outcome: _outcome, exitCode: _exitCode, ...rest } = session
          return { ...rest, life: "ended" as const, awaitsSetupApproval: true as const, endedReason: "Setup waits for command approval" }
        }) })
        attachAnswer = { ok: false, code: "not-live", detail: "session s-dirty is not live" }
        const view = mount(new PanelApiFake("terminal:1"), "s-dirty")
        await act(async () => { await Promise.resolve() })

        expect(noteOf(view)).toBe("Setup waits for your approval of its commands in Session actions.")
        expect(postMortem(view)).toBeNull()
        expect(view.container.textContent).not.toContain("Failed")
        expect(view.container.textContent).not.toContain("This terminal is gone")
      })

      it("shows the reason for a cancelled setup without claiming its absent terminal was lost (UA2-J01-01)", async () =>
      {
        const stopped = SessionsFixtures.stoppedWorktree()
        await withSessions({ ...stopped, sessions: stopped.sessions.map((session) => ({ ...session,
          life: "ended" as const, outcome: "finished" as const, endedReason: "Setup cancelled; worktree removed" })) })
        attachAnswer = { ok: false, code: "not-live", detail: "session s-dirty has no live runtime" }
        const view = mount(new PanelApiFake("terminal:1"), "s-dirty")
        await act(async () => { await Promise.resolve() })

        expect(noteOf(view)).toBe("The session has ended. Setup cancelled; worktree removed")
        expect(view.container.textContent).not.toContain("Failed")
        expect(view.container.textContent).not.toContain("This terminal is gone")
      })

      // No record behind the panel is no verdict, and a block with nothing to say is not drawn.
      it("draws nothing for a session the snapshot knows nothing about", async () =>
      {
        const view = await mountRefused("not-live")

        expect(postMortem(view)).toBeNull()
        expect(transcriptReads).toEqual([])
      })
    })

    /**
     * The whole point of attaching to a runtime that already exited: the screen it died on is on
     * screen, and the panel says it ended rather than offering to start what is already over.
     */
    it("shows the screen of a runtime that had already exited, and says it ended", () =>
    {
      const view = mount(new PanelApiFake("terminal:1"))
      push({
        type: "terminal.attached",
        writer: false,
        session: {
          runtimeSessionId: "session-1",
          generation: 1,
          alive: false,
          cols: 80,
          rows: 24,
          outputSeq: 3,
          outputEpoch: 1,
          lastOutputAt: 2,
          startedAt: 1,
          exitCode: 1,
        },
      })

      expect(noteOf(view)).toBe("The session ended with exit code 1.")
      expect(block(view)).toBeNull()
      expect(store.get("terminal:1").primary).toMatchObject({ glyph: "✕" })
    })

    // A signalled process leaves no code behind, and "read-only" would read as somebody else holding
    // the lease rather than as a terminal there is nothing left to type at.
    it("says a runtime that exited without a code has ended", () =>
    {
      const view = mount(new PanelApiFake("terminal:1"))
      push({
        type: "terminal.attached",
        writer: false,
        session: {
          runtimeSessionId: "session-1",
          generation: 1,
          alive: false,
          cols: 80,
          rows: 24,
          outputSeq: 3,
          outputEpoch: 1,
          lastOutputAt: 2,
          startedAt: 1,
        },
      })

      expect(noteOf(view)).toBe("The session has ended.")
      expect(block(view)).toBeNull()
    })

    it("offers nothing once the session has simply ended", () =>
    {
      const view = mount(new PanelApiFake("terminal:1"))
      push({
        type: "terminal.exit",
        runtimeSessionId: "session-1",
        generation: 1,
        exitCode: 0,
      })
      expect(block(view)).toBeNull()
    })

    it("attaches again after a reopen it accepted, into the same panel", async () =>
    {
      const view = await mountRefused("not-live")
      const first = [...attachIds]
      attachAnswer = { ok: true }

      await act(() => { restartButton(view).click(); return Promise.resolve() })

      expect(reopened).toEqual(["session-1"])
      expect(attachIds).toHaveLength(first.length + 1)
      expect(attachIds.at(-1)).not.toBe(first.at(-1))
      expect(block(view)).toBeNull()
      expect(noteOf(view)).toBe("Connecting.")
    })

    it("says why a refused reopen was refused, and attaches nothing", async () =>
    {
      const view = await mountRefused("not-live")
      const before = attachIds.length
      reopenAnswer = { ok: false, code: "launch-pending", detail: "a launch is waiting" }

      await act(() => { restartButton(view).click(); return Promise.resolve() })

      expect(attachIds).toHaveLength(before)
      expect(block(view)?.textContent).toContain("launch-pending: a launch is waiting")
      expect(restartButton(view)).toBeTruthy()
    })

    /**
     * A rejected invoke is not a refusal the handler wrote: a handler that is not there, a frame
     * torn down mid-call. The latch that stops a second click while one is in flight was released
     * only on the returned path, so one rejection left the button live-looking, silent and dead for
     * the rest of the panel's life.
     */
    it("says why a thrown reopen failed, and can be clicked again", async () =>
    {
      const view = await mountRefused("not-live")
      reopenRejects = "the frame was torn down"

      await act(() => { restartButton(view).click(); return Promise.resolve() })

      expect(block(view)?.textContent).toContain("the frame was torn down")
      expect(reopened).toEqual(["session-1"])

      reopenRejects = null
      attachAnswer = { ok: true }
      await act(() => { restartButton(view).click(); return Promise.resolve() })

      expect(reopened).toEqual(["session-1", "session-1"])
      expect(block(view)).toBeNull()
    })

    /**
     * Whether a session can come back is the library's answer and it rides on `admits`. The sessions
     * tree already asks it; this surface decided alone out of three fields of attach state, so one
     * operation had two answers and the losing one drew a button whose only reply is a refusal.
     */
    it("offers nothing where the record does not admit a restart", async () =>
    {
      await withSessions(SessionsFixtures.mixed())
      attachAnswer = { ok: false, code: "not-live", detail: "session s-home has no live runtime" }
      const view = mount(new PanelApiFake("terminal:1"), "s-home")
      await act(async () => { await Promise.resolve() })

      expect(block(view)).toBeNull()
    })

    /**
     * A worktree session's checkout and setup run before its agent starts, so a tab opened meanwhile
     * is refused `not-live`. The tab carried a red `!` and the note said the terminal was gone, while
     * the sessions tree showed the session starting.
     */
    describe("a session whose setup still runs", () =>
    {
      it("marks the tab with the session state alone and says it is starting", async () =>
      {
        await withSessions(SessionsFixtures.mixed())
        attachAnswer = { ok: false, code: "not-live", detail: "session s-home has no live runtime" }
        const view = mount(new PanelApiFake("terminal:1"), "s-home")
        await act(async () => { await Promise.resolve() })

        expect(store.get("terminal:1").primary?.glyph).toBe(SessionNodeState.characterOf("starting", false))
        expect(store.get("terminal:1").secondary).toBeNull()
        expect(noteOf(view)).toBe("The session is starting.")
        expect(block(view)).toBeNull()
      })

      /**
       * A plan session started from the Tickets & Plans row showed only "The session is starting." for
       * four minutes of checkout and pnpm installs: only the launcher opened Session actions (ai-worker
       * 159, 2026-12-09). Every open of the tab now shows the setup beside the empty terminal.
       */
      const withSetup = (open: boolean): SessionsSnapshot =>
      {
        const mixed = SessionsFixtures.mixed()
        return { ...mixed, sessions: mixed.sessions.map((session) => session.sessionId === "s-home"
          ? { ...session, workflow: { kind: "before" as const, workflowId: "setup:s-home", title: "Setup of s-home", badge: "setup runs",
            summary: "Running Setup", open, rounds: [], actions: [] } }
          : session) }
      }

      it("opens Session actions beside the terminal while setup runs", async () =>
      {
        await withSessions(withSetup(true))
        attachAnswer = { ok: false, code: "not-live", detail: "session s-home has no live runtime" }
        const api = new PanelApiFake("terminal:1")
        mount(api, "s-home")

        await waitFor(() => expect(PanelSplitParams.of(api.paramsValue()).items)
          .toEqual([expect.objectContaining({ kind: "workflow", sessionId: "s-home" }) as unknown]))
        expect(PanelSplitParams.of(api.paramsValue()).active).toBe(PanelSplitParams.workflowItemOf("s-home").key)
      })

      it("leaves the split alone once setup ended", async () =>
      {
        await withSessions(withSetup(false))
        attachAnswer = { ok: false, code: "not-live", detail: "session s-home has no live runtime" }
        const api = new PanelApiFake("terminal:1")
        mount(api, "s-home")
        await act(async () => { await Promise.resolve() })

        expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([])
      })

      it("opens Session actions once per failed setup run, stays closed after close, and opens again on a new failed run (WS-CRT-05)", async () =>
      {
        const mixed = SessionsFixtures.mixed()
        const failedSetupSnapshot = (runId: string, revision: number): SessionsSnapshot => ({
          ...mixed,
          revision,
          sessions: mixed.sessions.map((session) => session.sessionId === "s-home"
            ? {
                ...session,
                life: "ended" as const,
                endedReason: "setup failed: exited with 3",
                workflow: {
                  kind: "before" as const,
                  workflowId: "setup:s-home",
                  title: "Setup of s-home",
                  badge: "setup failed",
                  summary: "Setup failed: exited with 3",
                  open: false,
                  rounds: [{
                    title: "Setup",
                    steps: [{
                      key: "1:setup",
                      title: "Setup",
                      detail: "exited with 3",
                      state: "failed" as const,
                      startedAt: 1_000,
                      endedAt: 2_000,
                      target: { kind: "run" as const, runId },
                      body: { kind: "log" as const, runId },
                    }],
                  }],
                  actions: [{ id: "retry-setup" as const, label: "Retry setup", primary: true }],
                },
              }
            : session),
        })
        let current = failedSetupSnapshot("setup-run-1", mixed.revision + 1)
        await withSessions(() => current)
        attachAnswer = { ok: false, code: "not-live", detail: "session s-home has no live runtime" }
        const api = new PanelApiFake("terminal:1")
        const view = mount(api, "s-home")

        // First failure opens Session actions.
        await waitFor(() => expect(PanelSplitParams.of(api.paramsValue()).items)
          .toEqual([expect.objectContaining({ kind: "workflow", sessionId: "s-home" }) as unknown]))

        // Closing Session actions keeps it closed for the same failed run, even across snapshot refreshes.
        fireEvent.click(view.getByRole("button", { name: "Close Session actions" }))
        expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([])
        await act(async () =>
        {
          current = failedSetupSnapshot("setup-run-1", mixed.revision + 2)
          sessions.refresh()
          await Promise.resolve()
        })
        expect(PanelSplitParams.of(api.paramsValue()).items).toEqual([])

        // A new failed run after Retry setup opens Session actions again.
        await act(async () =>
        {
          current = failedSetupSnapshot("setup-run-2", mixed.revision + 3)
          sessions.refresh()
          await Promise.resolve()
        })
        await waitFor(() => expect(PanelSplitParams.of(api.paramsValue()).items)
          .toEqual([expect.objectContaining({ kind: "workflow", sessionId: "s-home" }) as unknown]))
      })

      it("attaches by itself once the session goes live", async () =>
      {
        const starting = SessionsFixtures.mixed()
        let current = starting
        await withSessions(() => current)
        attachAnswer = { ok: false, code: "not-live", detail: "session s-home has no live runtime" }
        const view = mount(new PanelApiFake("terminal:1"), "s-home")
        await act(async () => { await Promise.resolve() })
        const before = attachIds.length
        attachAnswer = { ok: true }

        current = {
          ...starting,
          revision: starting.revision + 1,
          sessions: starting.sessions.map((session) => session.sessionId === "s-home"
            ? { ...session, life: "live" as const, activity: "idle" as const }
            : session),
        }
        await act(() => { sessions.refresh(); return Promise.resolve() })

        await waitFor(() => expect(attachIds).toHaveLength(before + 1))
        expect(noteOf(view)).toBe("Connecting.")
      })
    })

    /**
     * A restart answers before the new runtime is bound, so the panel attached to the record's old,
     * dead runtime and replayed its last screen; 023 showed "ended with exit code 0" over a running Codex.
     */
    it("attaches again to the runtime a restart bound, over the ended screen of the old one", async () =>
    {
      const mixed = SessionsFixtures.mixed()
      const withRuntime = (runtime: string, revision: number) => ({ ...mixed, revision,
        sessions: mixed.sessions.map((session) => session.sessionId === "s-working" ? { ...session, runtime } : session) })
      let current = withRuntime("host-a:3", mixed.revision)
      await withSessions(() => current)
      const view = mount(new PanelApiFake("terminal:1"), "s-working")
      await act(async () => { await Promise.resolve() })
      push({ type: "terminal.exit", runtimeSessionId: "s-working", generation: 3, exitCode: 0 })
      const before = attachIds.length

      current = withRuntime("host-a:4", mixed.revision + 1)
      await act(() => { sessions.refresh(); return Promise.resolve() })

      await waitFor(() => expect(attachIds).toHaveLength(before + 1))
      expect(noteOf(view)).toBe("Connecting.")
    })

    /**
     * A Host restart moved the record from its old runtime, through lost, to a new one while the screen
     * was still reconnecting; the reconnect then answered not-live. The panel had already seen the new
     * runtime, so the tab said "lost its screen" over a running session until Reconnect (UA1-J10-6).
     */
    it("attaches again to the runtime a Host restart bound, although its reconnect was lost afterwards", async () =>
    {
      const mixed = SessionsFixtures.mixed()
      const withWorking = (patch: Partial<SessionInfo>, revision: number) => ({ ...mixed, revision,
        sessions: mixed.sessions.map((session) => session.sessionId === "s-working" ? { ...session, ...patch } : session) })
      let current = withWorking({ runtime: "host-a:3" }, mixed.revision)
      await withSessions(() => current)
      mount(new PanelApiFake("terminal:1"), "s-working")
      await act(async () => { await Promise.resolve() })
      push({ type: "terminal.status", status: "connecting", detail: "the Host is gone" })
      current = withWorking({ life: "lost", runtime: undefined }, mixed.revision + 1)
      await act(() => { sessions.refresh(); return Promise.resolve() })
      const before = attachIds.length

      current = withWorking({ life: "live", runtime: "host-b:1" }, mixed.revision + 2)
      await act(() => { sessions.refresh(); return Promise.resolve() })
      push({ type: "terminal.status", status: "lost", detail: "this session has no live runtime", code: "not-live" })

      await waitFor(() => expect(attachIds.length).toBeGreaterThan(before))
      const settled = attachIds.length
      push({ type: "terminal.status", status: "lost", detail: "this session has no live runtime", code: "not-live" })
      await act(async () => { await Promise.resolve() })
      expect(attachIds).toHaveLength(settled)
    })

    /**
     * The screen can be lost while the session is not, and that is what a paste past the wire's size
     * did: the Host refused the frame, the attach ended, and the record went on saying `live`. The
     * button offered there was Restart, whose only possible answer is `live-refused` - so the way
     * back is another attach, and nobody is asked to start what never stopped.
     */
    describe("a screen lost from under a session that is still running", () =>
    {
      async function mountLive(): Promise<RenderResult>
      {
        await withSessions(SessionsFixtures.mixed())
        const view = mount(new PanelApiFake("terminal:1"), "s-working")
        await act(async () => { await Promise.resolve() })
        push({ type: "terminal.status", status: "lost", detail: "the Host refused a terminal frame" })
        return view
      }

      it("offers a reconnect rather than a restart", async () =>
      {
        const view = await mountLive()

        expect(restartButton(view).textContent).toBe("Reconnect")
        expect(block(view)?.textContent).toContain("The session is still running.")
      })

      it("attaches again on the click, and asks the library for nothing", async () =>
      {
        const view = await mountLive()
        const first = [...attachIds]

        await act(() => { restartButton(view).click(); return Promise.resolve() })

        expect(reopened).toEqual([])
        expect(attachIds).toHaveLength(first.length + 1)
        expect(attachIds.at(-1)).not.toBe(first.at(-1))
        expect(block(view)).toBeNull()
      })

      // The same loss on a record that is NOT running keeps the offer it always had.
      it("still offers a restart where the record has ended", async () =>
      {
        await withSessions(SessionsFixtures.mixed())
        attachAnswer = { ok: false, code: "not-live", detail: "session s-lost has no live runtime" }
        const view = mount(new PanelApiFake("terminal:1"), "s-lost")
        await act(async () => { await Promise.resolve() })

        expect(restartButton(view).textContent).toBe("Restart session")

        await act(() => { restartButton(view).click(); return Promise.resolve() })

        expect(reopened).toEqual(["s-lost"])
      })
    })

    /**
     * A client that starts before the Host publishes its descriptor is refused `host-unreachable`. The
     * session runs on, so the panel attaches again by itself once the Host is reachable, and until then
     * says that what is typed is not sent rather than dropping it without a word (UA1-J13-6).
     */
    describe("a screen refused while the Host could not be reached", () =>
    {
      const unreachable = { ok: false as const, code: "host-unreachable", detail: "terminal.attach: no Host descriptor is published" }

      it("attaches again by itself once the Host is reachable, and sends nothing typed meanwhile", async () =>
      {
        const mixed = SessionsFixtures.mixed()
        let current: SessionsSnapshot = { ...mixed, host: { ...mixed.host, presence: "unreachable", hostInstanceId: null } }
        await withSessions(() => current)
        attachAnswer = unreachable
        const view = mount(new PanelApiFake("terminal:1"), "s-working")
        await act(async () => { await Promise.resolve() })

        expect(noteOf(view)).toBe("Not connected to the Host: what you type is not sent. host-unreachable: terminal.attach: no Host descriptor is published")
        expect(block(view)?.textContent).toContain("This terminal could not reach the Host. The session is still running;")
        act(() => xtermMock.data?.("ls\r"))
        expect(inputCalls).toEqual([])
        const before = attachIds.length

        attachAnswer = { ok: true }
        current = { ...mixed, revision: mixed.revision + 1 }
        await act(() => { sessions.refresh(); return Promise.resolve() })

        await waitFor(() => expect(attachIds).toHaveLength(before + 1))
      })

      it("tries a few times against a Host the snapshot already names, then leaves Reconnect to the person", async () =>
      {
        await withSessions(SessionsFixtures.mixed())
        attachAnswer = unreachable
        vi.useFakeTimers()
        const view = mount(new PanelApiFake("terminal:1"), "s-working")
        for (let pass = 0; pass < 8; pass += 1)
          await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
        vi.useRealTimers()

        expect(attachIds).toHaveLength(4)
        expect(restartButton(view).textContent).toBe("Reconnect")
      })
    })

    /**
     * The bumped epoch disposes one terminal and builds another. Nothing else in the focus effect's
     * list moves with it and the tab was already active, so no activation event fires: the panel was
     * left holding a live terminal that owned no focus, and typing went nowhere until it was clicked.
     */
    it("focuses the terminal the restart built, without a click", async () =>
    {
      mount(new PanelApiFake("terminal:1", true))
      expect(xtermMock.focuses).toBe(1)

      await act(() => { refresh.restarted("session-1"); return Promise.resolve() })

      expect(xtermMock.focuses).toBe(2)
    })
  })

  /**
   * The second of the three things that stop a command reaching the wrong session. The bar knows a
   * session id; what it finds under it is the very panel holding that session's attach, and the
   * bytes leave through that attach and no other. The main process's ownership check on
   * `terminal:input` sits under all of this, untouched.
   */
  describe("the way into this session the bar writes through", () =>
  {
    function live(sessionId: string, ownAttachId: string): void
    {
      act(() =>
      {
        for (const listener of [...listeners])
          listener(ownAttachId, {
            type: "terminal.attached",
            writer: true,
            session: {
              runtimeSessionId: sessionId,
              generation: 1,
              alive: true,
              cols: 80,
              rows: 24,
              outputSeq: 0,
              outputEpoch: 1,
              lastOutputAt: null,
              startedAt: 1,
            },
          })
      })
    }

    it("registers its session while it is mounted, and writes through its own attach", () =>
    {
      mount(new PanelApiFake("terminal:1"), "session-1")
      const own = attachIds.at(-1) ?? ""
      live("session-1", own)
      vi.useFakeTimers()

      expect(inputs.submit("session-1", "/compact")).toBe(true)
      expect(xtermMock.focuses).toBe(1)
      expect(inputCalls).toEqual([{ attachId: own, data: "/compact" }])

      act(() => { vi.advanceTimersByTime(100) })
      expect(inputCalls).toEqual([
        { attachId: own, data: "/compact" },
        { attachId: own, data: "\r" },
      ])
    })

    it("refuses while its own surface is not live, and writes nothing", () =>
    {
      mount(new PanelApiFake("terminal:1"), "session-1")

      expect(inputs.submit("session-1", "/compact")).toBe(false)
      expect(xtermMock.focuses).toBe(1)
      expect(inputCalls).toEqual([])
    })

    it("gives each session beside it an entry of its own", () =>
    {
      mount(new PanelApiFake("terminal:1"), "session-1")
      const first = attachIds.at(-1) ?? ""
      mount(new PanelApiFake("terminal:2"), "session-2")
      const second = attachIds.at(-1) ?? ""
      live("session-1", first)
      live("session-2", second)
      vi.useFakeTimers()

      expect(inputs.submit("session-2", "/compact")).toBe(true)
      expect(xtermMock.focuses).toBe(1)
      expect(inputCalls).toEqual([{ attachId: second, data: "/compact" }])

      act(() => { vi.advanceTimersByTime(100) })
      expect(inputCalls).toEqual([
        { attachId: second, data: "/compact" },
        { attachId: second, data: "\r" },
      ])
    })

    it("takes its registration back when the tab is closed", () =>
    {
      const view = mount(new PanelApiFake("terminal:1"), "session-1")
      live("session-1", attachIds.at(-1) ?? "")

      view.unmount()

      expect(inputs.submit("session-1", "/compact")).toBe(false)
      expect(inputCalls).toEqual([])
    })
  })

  it("keeps the embedded Session actions commit review ports stable across inner split switches and parent rerenders", async () =>
  {
    commitPanePortsSeen.length = 0
    const workflow = {
      kind: "finish" as const, workflowId: "finish-1", title: "Finish", open: true, badge: "Ready for validation", summary: "",
      actions: [{ id: "finish-again" as const, label: "Publish verified changes", primary: true, place: "step" as const, requiresCommit: true as const }],
      rounds: [{ title: "Finish", steps: [{ key: "1:changes", title: "Changes", detail: "", state: "waits" as const, startedAt: null, endedAt: null,
        target: { kind: "none" as const }, body: { kind: "commit" as const, vcs: "svn" as const, scopeRoot: "Q:/work" } }] }],
    }
    const mixed = SessionsFixtures.mixed()
    const baseSession = mixed.sessions[0]
    await withSessions({
      ...mixed,
      sessions: [{ ...baseSession, sessionId: "session-1", actions: { sections: [workflow] } }],
    })
    const api = new PanelApiFake("terminal:1", true)
    const workflowItem = { kind: "workflow" as const, key: "workflow:session-1", title: "Session actions", sessionId: "session-1" }
    const fileItem = { kind: "file" as const, key: "file:a", title: "a.ts", source: { kind: "workspace" as const, sessionId: "session-1", path: "Q:/work/a.ts" } }
    const renderWith = (active: string, openTerminal: TerminalPanelProps["openTerminal"]) => (
      <TabDecorationsProvider store={store}>
        <TerminalPanel
          {...api.props({ sessionId: "session-1", split: { items: [workflowItem, fileItem], active, ratio: 0.5, preview: null, history: [active], historyIndex: 0 } })}
          refresh={refresh}
          inputs={inputs}
          drafts={drafts}
          panelFocus={panelFocus}
          history={panelHistory}
          sessions={sessions}
          openTerminal={openTerminal}
          remoteSessions={remoteSessions}
          sessionModel={sessionModel}
          settings={settings}
          compact={compact}
          compaction={{ inspect: () => Promise.resolve({ reason: "Test session", nextCheckAt: null, cooldown: null }) }}
          marks={marks}
          commitOpen={new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 0, sessionIds: [] } }), subscribe: () => () => undefined, reportError: vi.fn() })}
          uncommitted={uncommittedOf()}
          fileTools={new PanelFileToolsRegistry()}
          splitPins={splitPins}
          openFile={() => Promise.resolve({ kind: "opened", panelId: "file:default" })}
          openDirectoryAt={() => undefined}
          commands={new CommandRegistry()}
          sessionFacts={() => null}
        />
      </TabDecorationsProvider>
    )
    const view = render(renderWith("workflow:session-1", () => Promise.resolve(null)))
    await view.findByRole("region", { name: "Review and publish" })
    view.rerender(renderWith("file:a", () => Promise.resolve(null)))
    view.rerender(renderWith("workflow:session-1", () => Promise.resolve(null)))
    expect(commitPanePortsSeen.length).toBeGreaterThanOrEqual(3)
    expect(new Set(commitPanePortsSeen).size).toBe(1)
  })

  it("wires BlockedWakeBanner Copy draft & send atomically, aborts before send-now on clipboard failure, and renders read-only on remote tabs", async () =>
  {
    const blocked = [{
      id: "wake-1",
      reason: "foreign-draft" as const,
      text: "Ticket #2 closed. Continue.",
      since: 1_000,
      deferredAt: 1_050,
      hasDraft: true,
    }]
    const mixed = SessionsFixtures.mixed()
    await withSessions({
      ...mixed,
      sessions: [{ ...mixed.sessions[0], sessionId: "session-1", blockedNotifies: blocked }],
    })
    const view = mount(new PanelApiFake("terminal:1", true), "session-1")

    const copyAndSend = await view.findByRole("button", { name: "Copy draft & send" })
    await act(() => Promise.resolve(fireEvent.click(copyAndSend)))

    expect(clipboardWrites).toEqual(["my draft"])
    expect(notifyActs).toEqual([
      { sessionId: "session-1", id: "wake-1", action: "read-draft" },
      { sessionId: "session-1", id: "wake-1", action: "send-now", clearDraft: "my draft" },
    ])

    // Clipboard failure aborts before send-now and shows an inline error.
    notifyActs = []
    clipboardWrites = []
    clipboardAnswer = { ok: false, error: "clipboard locked" }
    await act(() => Promise.resolve(fireEvent.click(copyAndSend)))
    expect(clipboardWrites).toEqual(["my draft"])
    expect(notifyActs).toEqual([
      { sessionId: "session-1", id: "wake-1", action: "read-draft" },
    ])
    expect(view.getByRole("alert")).toHaveTextContent("Copy draft failed: clipboard locked")
    view.unmount()

    // Remote peer tab renders the banner read-only with no action buttons.
    const remoteSnapshot = {
      revision: 1,
      inbound: [],
      outbound: [{
        remoteEndpointId: "remote-pc::default::stable",
        status: "connected",
        connectionId: "epoch",
        sessions: {
          ...mixed,
          sessions: [{ ...mixed.sessions[0], sessionId: "remote-session", blockedNotifies: blocked }],
        },
      }],
    } as unknown as RemoteConnectionsSnapshot
    remoteSessions = new SnapshotStore("remote blocked wake test", {
      read: () => Promise.resolve({ ok: true, value: remoteSnapshot }),
      subscribe: () => () => undefined,
      reportError: vi.fn(),
    })
    const stopRemote = remoteSessions.start()
    try
    {
      await waitFor(() => expect(remoteSessions.current().snapshot).not.toBeNull())
      const remoteView = mountRemote(new PanelApiFake("terminal:remote-wake", true))
      const banner = await remoteView.findByRole("region", { name: "Blocked wake" })
      expect(within(banner).getByText("Wake blocked (remote): unsent draft in composer")).toBeInTheDocument()
      expect(within(banner).queryAllByRole("button")).toEqual([])
      remoteView.unmount()
    } finally { stopRemote() }
  })

  // The panel id is derived from the params, so a panel opened without one would look like a
  // terminal and attach to nothing.
  it("refuses to be opened without a session", () =>
  {
    const api = new PanelApiFake("terminal:1")
    expect(() => render(
      <TabDecorationsProvider store={store}>
        <TerminalPanel
          {...api.props({})}
          refresh={refresh}
          inputs={inputs}
          drafts={drafts}
          panelFocus={panelFocus}
          history={panelHistory}
          sessions={sessions}
          remoteSessions={remoteSessions}
          sessionModel={sessionModel}
          settings={settings}
          compact={compact}
          compaction={{ inspect: () => Promise.resolve({ reason: "Test session", nextCheckAt: null, cooldown: null }) }}
          marks={marks}
          commitOpen={new CommitOpenStore({ read: () => Promise.resolve({ ok: true, value: { revision: 0, sessionIds: [] } }), subscribe: () => () => undefined, reportError: vi.fn() })}
          uncommitted={uncommittedOf()}
          fileTools={new PanelFileToolsRegistry()}
          splitPins={splitPins}
          openFile={() => Promise.resolve({ kind: "opened", panelId: "file:invalid" })}
          openDirectoryAt={() => undefined}
          commands={new CommandRegistry()}
          sessionFacts={() => null}
        />
      </TabDecorationsProvider>,
    )).toThrow(/without a session/)
  })
})

class SplitPinsFake implements TerminalSplitPinsStore
{
  readonly stored = new Map<string, readonly SplitPinRecord[]>()
  readonly loads: string[] = []
  saves = 0

  loadSplitPins(sessionId: string): Promise<IpcResult<readonly SplitPinRecord[]>>
  {
    this.loads.push(sessionId)
    return Promise.resolve({ ok: true, value: this.stored.get(sessionId) ?? [] })
  }

  saveSplitPins(sessionId: string, items: readonly SplitPinRecord[]): Promise<IpcResult<boolean>>
  {
    this.saves += 1
    this.stored.set(sessionId, structuredClone(items))
    return Promise.resolve({ ok: true, value: true })
  }
}
