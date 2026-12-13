import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type {
  FileChangeBaseline,
  FileChangeEntry,
  FileChangesWorkingTreeSnapshot,
} from "../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"
import type { FileViewerDocument } from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import type { AppClientUiBridge } from "../../shared/appClientUiIpc"
import { PanelSplitParams, type PanelSplitFileItem, type PanelSplitState } from "../widgets/tabs/panelSplit"
import { FileViewerPane } from "./fileViewerPane"
import { UnsavedChangesDialog } from "./unsavedChangesDialog"
import { UnsavedEditsContext, UnsavedEditsRegistry } from "./unsavedEditsRegistry"
import type {
  FileChangesViewModel,
  FileChangesWorkingTreeViewModel,
} from "./fileViewerPanel.types"

class FileViewerPaneHarness
{
  static document(overrides: Partial<FileViewerDocument> = {}): FileViewerDocument
  {
    return {
      documentId: "document-a",
      documentKey: "key-a",
      source: { kind: "workspace", sessionId: "session-1", path: "C:/work/a.md" },
      path: "C:/work/a.md",
      name: "a.md",
      size: 10,
      contentVersion: "10:1",
      kind: { kind: "markdown", flavor: "markdown" },
      modes: ["rendered", "raw"],
      ...overrides,
    }
  }

  static item(document = FileViewerPaneHarness.document()): PanelSplitFileItem
  {
    return { kind: "file", key: document.documentKey, title: document.name, source: document.source }
  }

  static changes(): FileChangesViewModel
  {
    return {
      snapshot: null,
      groups: [],
      nextCursor: null,
      preferredVcs: null,
      loading: false,
      loadingMore: false,
      error: null,
      reload: vi.fn(() => Promise.resolve(null)),
      loadMore: vi.fn(() => Promise.resolve(undefined)),
    }
  }

  static workingTree(snapshot?: FileChangesWorkingTreeSnapshot): FileChangesWorkingTreeViewModel
  {
    return {
      snapshot: snapshot ?? null,
      snapshots: snapshot ? [snapshot] : [],
      selectedSource: snapshot?.source.selected ?? null,
      loading: false,
      error: null,
      requiredLoading: false,
      requiredError: null,
      select: vi.fn(),
      reload: vi.fn(() => Promise.resolve(null)),
      snapshotFor: () => snapshot ?? null,
    }
  }

  static install(documents: readonly FileViewerDocument[], text = "body")
  {
    const queue = [...documents]
    const fileViewer = {
      restore: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: queue.shift() ?? documents[0] },
      })),
      text: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, kind: "text" as const, text, contentVersion: "10:1" },
      })),
      release: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
      // The freshness poll asks on a timer; a test that runs past one interval reaches it.
      version: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, kind: "unchanged" as const } })),
      relativeResource: vi.fn(),
      openExternal: vi.fn(),
      copyPath: vi.fn(),
    }
    const fileChanges = {
      diff: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: false as const, code: "source-unavailable" as const, detail: "not needed" },
      })),
    }
    ;(window as unknown as { appClient: AppClientUiBridge }).appClient = {
      fileViewer,
      fileChanges,
    } as unknown as AppClientUiBridge
    return { fileViewer, fileChanges }
  }

  static entry(): FileChangeEntry
  {
    return {
      fileId: "file-a",
      path: "C:/work/a.md",
      displayPath: "a.md",
      nodeKind: "file",
      location: "workspace",
      status: "modified",
      previousPath: null,
      previousDisplayPath: null,
      modifiedAt: null,
      sources: ["vcs"],
      gitState: null,
    }
  }

  static workingSnapshot(): FileChangesWorkingTreeSnapshot
  {
    const baseline: FileChangeBaseline = {
      baselineId: "baseline-checkpoint",
      kind: "git-head",
      label: "Checkpoint HEAD",
      revision: "HEAD",
      createdAt: null,
    }
    return {
      snapshotId: "snapshot-checkpoint",
      sessionId: "session-1",
      createdAt: 1,
      externalRoots: [],
      source: {
        requested: "checkpoint",
        selected: "checkpoint",
        available: ["checkpoint"],
        fallbackReason: null,
      },
      defaultBaseline: baseline,
      entries: [FileViewerPaneHarness.entry()],
      warnings: [],
    }
  }
}

describe("app-client-ui/renderer/fileViewer/fileViewerPane", () =>
{
  afterEach(() =>
  {
    cleanup()
    vi.restoreAllMocks()
    delete (window as unknown as { appClient?: unknown }).appClient
  })

  it("asks about an opted-in item and explains a waiting-agent refusal in its owning session", async () =>
  {
    const document = FileViewerPaneHarness.document()
    const controller = FileViewerPaneHarness.install([document], "---\njamat: interactive\n---\n# Check\n- [ ] Open page")
    Object.assign(controller.fileViewer, { toggleTask: vi.fn() })
    const insertPrompt = vi.fn().mockReturnValueOnce({ ok: true }).mockReturnValueOnce({ ok: false, reason: "agent-waiting" })
    render(<FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
      item={FileViewerPaneHarness.item(document)} changes={FileViewerPaneHarness.changes()}
      workingTree={FileViewerPaneHarness.workingTree()} backPath={null} reloadRequest={0}
      onBack={vi.fn()} onClose={vi.fn()} onOpenItem={vi.fn(() => null)} onRefused={vi.fn()} insertPrompt={insertPrompt} />)
    const ask = await screen.findByRole("button", { name: "Ask about this item: Open page" })
    fireEvent.click(ask)
    expect(insertPrompt).toHaveBeenCalledExactlyOnceWith("Mám dotaz k C:/work/a.md:5, kapitola „Check“, bod „Open page“: ", "insert")
    expect(screen.queryByRole("alert")).toBeNull()
    fireEvent.click(ask)
    expect(screen.getByRole("alert")).toHaveTextContent("session session-1: the agent is waiting for a choice or permission")
  })

  it("shows diff controls only for a diff-capable document and restores its working source hint", async () =>
  {
    const document = FileViewerPaneHarness.document({
      kind: { kind: "text" },
      modes: ["raw", "diff"],
    })
    FileViewerPaneHarness.install([document])
    const snapshot = FileViewerPaneHarness.workingSnapshot()
    const item = {
      ...FileViewerPaneHarness.item(document),
      baselineHint: { kind: "git-head" as const, revision: "HEAD", workingTreeSource: "checkpoint" as const },
    }

    render(
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0}
        backPath={null}
        onBack={vi.fn()}
        onClose={vi.fn()}
        item={item}
        changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree(snapshot)}
        onOpenItem={vi.fn(() => null)}
        onRefused={vi.fn()}
      />,
    )

    expect(await screen.findByRole("button", { name: "View as Diff" })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText("Diff against")).toHaveValue(
      JSON.stringify(["git-head", "HEAD", "checkpoint"]),
    ))
  })

  it("does not draw a diff selector for a document without diff mode", async () =>
  {
    const document = FileViewerPaneHarness.document({ kind: { kind: "text" }, modes: ["raw"] })
    FileViewerPaneHarness.install([document])

    render(
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0}
        backPath={null}
        onBack={vi.fn()}
        onClose={vi.fn()}
        item={FileViewerPaneHarness.item(document)}
        changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()}
        onOpenItem={vi.fn(() => null)}
        onRefused={vi.fn()}
      />,
    )

    await screen.findByRole("button", { name: "Get document ▾" })
    expect(screen.queryByLabelText("Diff against")).toBeNull()
    expect(screen.queryByRole("button", { name: /^View as/ })).toBeNull()
  })

  it("keeps line wrapping in its split item and draws the item it is handed", async () =>
  {
    const document = FileViewerPaneHarness.document({ kind: { kind: "text" }, modes: ["raw"] })
    FileViewerPaneHarness.install([document])
    const onOpenItem = vi.fn(() => null)
    const item = FileViewerPaneHarness.item(document)
    const pane = (wrapped: typeof item) => (
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0} backPath={null} onBack={vi.fn()} onClose={vi.fn()}
        item={wrapped}
        changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()}
        onOpenItem={onOpenItem}
        onRefused={vi.fn()}
      />
    )
    const view = render(pane(item))

    fireEvent.click(await screen.findByRole("button", { name: "Wrap" }))
    expect(onOpenItem).toHaveBeenCalledWith({ ...item, wrapLines: true })
    expect(screen.getByLabelText("Split file")).not.toHaveAttribute("data-file-wrap")

    view.rerender(pane({ ...item, wrapLines: true }))
    expect(screen.getByLabelText("Split file")).toHaveAttribute("data-file-wrap", "true")
    fireEvent.click(screen.getByRole("button", { name: "Wrap" }))
    expect(onOpenItem).toHaveBeenLastCalledWith({ ...item, wrapLines: undefined })
  })

  it("reads the file from disk again for each new reload request, and not on mount", async () =>
  {
    const document = FileViewerPaneHarness.document()
    const { fileViewer } = FileViewerPaneHarness.install([document])
    const pane = (reloadRequest: number) => (
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={reloadRequest}
        backPath={null}
        onBack={vi.fn()}
        onClose={vi.fn()}
        item={FileViewerPaneHarness.item(document)}
        changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()}
        onOpenItem={vi.fn(() => null)}
        onRefused={vi.fn()}
      />
    )

    const view = render(pane(3))
    await screen.findByRole("button", { name: "Get document ▾" })
    expect(fileViewer.restore).toHaveBeenCalledTimes(1)
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Copy path" })).toBeNull()

    view.rerender(pane(4))
    await waitFor(() => expect(fileViewer.restore).toHaveBeenCalledTimes(2))
  })

  it("keeps a refused proof as readable pane text", async () =>
  {
    const document = FileViewerPaneHarness.document()
    const { fileViewer } = FileViewerPaneHarness.install([document])
    fileViewer.restore.mockResolvedValue({
      ok: true,
      value: { ok: false, code: "proof-expired", detail: "Open the path again." },
    } as never)

    const onBack = vi.fn()
    const onClose = vi.fn()
    const view = render(
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0}
        backPath="C:/work/previous.md"
        onBack={onBack}
        onClose={onClose}
        item={FileViewerPaneHarness.item(document)}
        changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()}
        onOpenItem={vi.fn(() => null)}
        onRefused={vi.fn()}
      />,
    )

    expect(await screen.findByText("proof-expired: Open the path again.")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Back to previous document" }))
    expect(onBack).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
    view.rerender(
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0}
        backPath={null}
        onBack={onBack}
        onClose={onClose}
        item={FileViewerPaneHarness.item(document)}
        changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()}
        onOpenItem={vi.fn(() => null)}
        onRefused={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Close document" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("closes its item when the file it restores is gone from disk", async () =>
  {
    const document = FileViewerPaneHarness.document()
    const { fileViewer } = FileViewerPaneHarness.install([document])
    fileViewer.restore.mockResolvedValue({
      ok: true,
      value: { ok: false, code: "not-found", detail: "The file does not exist" },
    } as never)

    const onClose = vi.fn()
    render(
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0}
        backPath={null}
        onBack={vi.fn()}
        onClose={onClose}
        item={FileViewerPaneHarness.item(document)}
        changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()}
        onOpenItem={vi.fn(() => null)}
        onRefused={vi.fn()}
      />,
    )

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it("returns to the document replaced by a Markdown link where the reader left it, and releases both grants", async () =>
  {
    const current = FileViewerPaneHarness.document()
    const linked = FileViewerPaneHarness.document({
      documentId: "document-b", documentKey: "key-b", name: "b.md", path: "C:/work/b.md",
      source: { kind: "workspace", sessionId: "session-1", path: "C:/work/b.md" },
    })
    const { fileViewer } = FileViewerPaneHarness.install([current, linked, linked, current], "[Other](b.md)")
    const initial = PanelSplitParams.opened(PanelSplitParams.default(), FileViewerPaneHarness.item(current))
    if (!initial.ok) throw new Error(initial.refusal)
    const initialState = initial.state

    function Split(): React.JSX.Element
    {
      const [state, setState] = useState(initialState)
      const item = state.items.find((candidate) => candidate.key === state.active)
      if (item === undefined) return <p>Terminal</p>
      return (
        <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
          reloadRequest={0}
          key={item.key}
          item={item.kind === "file" ? item : (() => { throw new Error("Expected file") })()}
          changes={FileViewerPaneHarness.changes()}
          workingTree={FileViewerPaneHarness.workingTree()}
          backPath={PanelSplitParams.backTargetOf(state)?.source.path ?? null}
          onBack={() =>
          {
            const step = PanelSplitParams.navigatedBack(state)
            if (!step.ok) throw new Error(step.refusal)
            setState(step.state)
          }}
          onClose={() => setState(PanelSplitParams.closed(state, item.key))}
          onOpenItem={(next, reading) =>
          {
            const step = PanelSplitParams.opened(state, next, reading)
            if (!step.ok) return step.refusal
            setState(step.state)
            return null
          }}
          onRefused={(reason) => { throw new Error(reason) }}
        />
      )
    }

    const view = render(<Split />)
    expect(screen.getByRole("button", { name: "Close document" })).toBeEnabled()
    expect(screen.getByText("Opening file...")).toBeInTheDocument()
    const link = await screen.findByRole("link", { name: "Other" })
    const bodyOf = () => view.container.querySelector<HTMLElement>(".file-viewer-body")!
    bodyOf().scrollTop = 640
    fireEvent.click(link)
    await waitFor(() => expect(screen.getByRole("button", { name: "Back to previous document" })).toBeEnabled())
    expect(bodyOf().scrollTop).toBe(0)
    const back = screen.getByRole("button", { name: "Back to previous document" })
    expect(back).toHaveAttribute("title", "Back to C:/work/a.md")
    await waitFor(() => expect(fileViewer.restore).toHaveBeenCalledTimes(3))

    fireEvent.click(back)

    await waitFor(() => expect(fileViewer.restore).toHaveBeenLastCalledWith(current.source, true))
    await waitFor(() => expect(bodyOf().scrollTop).toBe(640))
    fireEvent.click(screen.getByRole("button", { name: "Close document" }))
    expect(screen.getByText("Terminal")).toBeInTheDocument()
    expect(screen.queryByRole("region", { name: "Split file" })).toBeNull()
    expect(fileViewer.release).toHaveBeenCalledWith("document-a")
    expect(fileViewer.release).toHaveBeenCalledWith("document-b")
    view.unmount()
  })

  it("opens a rendered-document link as a new item and reports a split refusal", async () =>
  {
    const current = FileViewerPaneHarness.document()
    const linked = FileViewerPaneHarness.document({
      documentId: "document-b",
      documentKey: "key-b",
      source: { kind: "workspace", sessionId: "session-1", path: "C:/work/b.md" },
      path: "C:/work/b.md",
      name: "b.md",
    })
    const { fileViewer } = FileViewerPaneHarness.install([current, linked], "[Other](b.md)")
    const onOpenItem = vi.fn(() => "The split already holds 8 files.")
    const onRefused = vi.fn()

    render(
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0}
        backPath={null}
        onBack={vi.fn()}
        onClose={vi.fn()}
        item={FileViewerPaneHarness.item(current)}
        changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()}
        onOpenItem={onOpenItem}
        onRefused={onRefused}
      />,
    )

    fireEvent.click(await screen.findByRole("link", { name: "Other" }))
    await waitFor(() => expect(onOpenItem).toHaveBeenCalledWith({
      kind: "file",
      key: "key-b",
      title: "b.md",
      source: linked.source,
    }, { key: FileViewerPaneHarness.item(current).key, scrollTop: undefined }))
    expect(onRefused).toHaveBeenCalledWith("The split already holds 8 files.")
    expect(fileViewer.release).toHaveBeenCalledWith("document-b")
  })
  it("uses injected document ports and releases their grant without a local bridge", async () =>
  {
    const document = FileViewerPaneHarness.document({ kind: { kind: "text" }, modes: ["raw"] })
    const { fileViewer } = FileViewerPaneHarness.install([document])
    const ports = { viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }
    vi.stubGlobal("appClient", undefined)
    const view = render(<FileViewerPane ports={ports} item={FileViewerPaneHarness.item(document)}
      changes={FileViewerPaneHarness.changes()} workingTree={FileViewerPaneHarness.workingTree()}
      backPath={null} reloadRequest={0} onBack={vi.fn()} onClose={vi.fn()} onOpenItem={() => null} onRefused={vi.fn()} />)
    await screen.findByText("body")
    expect(fileViewer.restore).toHaveBeenCalledWith(document.source, true)
    view.unmount()
    expect(fileViewer.release).toHaveBeenCalledWith(document.documentId)
  })

  it("keeps the open sections and the offset when a reload draws the document again", async () =>
  {
    const current = FileViewerPaneHarness.document()
    const reloaded = FileViewerPaneHarness.document({ documentId: "document-a2" })
    const { fileViewer } = FileViewerPaneHarness.install([current, reloaded],
      ":::details[Guide]\nStep one\n:::\n\n:::details[Other]\nStep two\n:::\n")
    Object.assign(fileViewer, { version: vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, kind: "unchanged" } })) })
    // Held across renders as the split holds them: a new callback is a new link handler, which
    // remounts the rendered tree on its own and would hide what the reload does.
    const ports = { viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }
    const item = FileViewerPaneHarness.item(current)
    const changes = FileViewerPaneHarness.changes()
    const workingTree = FileViewerPaneHarness.workingTree()
    const onBack = vi.fn()
    const onClose = vi.fn()
    const onOpenItem = vi.fn(() => null)
    const onRefused = vi.fn()
    const pane = (reloadRequest: number) => (
      <FileViewerPane ports={ports} reloadRequest={reloadRequest} backPath={null} onBack={onBack} onClose={onClose}
        item={item} changes={changes} workingTree={workingTree} onOpenItem={onOpenItem} onRefused={onRefused} />
    )
    const view = render(pane(0))
    await screen.findByText("Guide")
    const sections = () => [...view.container.querySelectorAll<HTMLDetailsElement>("details.mdext-details")]
    const before = sections()
    before[0].open = true
    const bodyOf = () => view.container.querySelector<HTMLElement>(".file-viewer-body")!
    bodyOf().scrollTop = 320

    view.rerender(pane(1))

    await waitFor(() => expect(fileViewer.release).toHaveBeenCalledWith("document-a"))
    // The new grant remounts the rendered tree, which is what used to close every section.
    await waitFor(() => expect(sections()[0]).not.toBe(before[0]))
    await waitFor(() => expect(sections().map((details) => details.open)).toEqual([true, false]))
    expect(bodyOf().scrollTop).toBe(320)
  })

  it("restores the scroll offset across a reload even when keys are pressed in a sibling terminal while the reload is in flight", async () =>
  {
    const current = FileViewerPaneHarness.document()
    const reloaded = FileViewerPaneHarness.document({ documentId: "document-a2" })
    const { fileViewer } = FileViewerPaneHarness.install([current], "body")
    let finishRestore!: (answer: Awaited<ReturnType<typeof fileViewer.restore>>) => void
    fileViewer.restore
      .mockResolvedValueOnce({ ok: true, value: { ok: true, value: current } })
      .mockImplementationOnce(() => new Promise((resolve) => { finishRestore = resolve }))
    Object.assign(fileViewer, { version: vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, kind: "unchanged" } })) })
    const ports = { viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }
    const item = { ...FileViewerPaneHarness.item(current), location: { line: 1 } }
    const changes = FileViewerPaneHarness.changes()
    const workingTree = FileViewerPaneHarness.workingTree()
    const onBack = vi.fn()
    const onClose = vi.fn()
    const onOpenItem = vi.fn(() => null)
    const onRefused = vi.fn()
    const scrollIntoView = vi.spyOn(Element.prototype, "scrollIntoView")
    const harness = (reloadRequest: number) => (
      <div>
        <div className="jamat-terminal" tabIndex={-1} data-testid="terminal" />
        <FileViewerPane ports={ports} reloadRequest={reloadRequest} backPath={null} onBack={onBack} onClose={onClose}
          item={item} changes={changes} workingTree={workingTree} onOpenItem={onOpenItem} onRefused={onRefused} />
      </div>
    )
    const view = render(harness(0))
    await screen.findByText("body")
    scrollIntoView.mockClear()
    const body = view.container.querySelector<HTMLElement>(".file-viewer-body")!
    body.scrollTop = 480

    view.rerender(harness(1))
    await waitFor(() => expect(fileViewer.restore).toHaveBeenCalledTimes(2))
    // Typing in the terminal next to the split file while reload IPC is in flight must not cancel restore.
    fireEvent.keyDown(screen.getByTestId("terminal"), { key: "a" })
    // Simulate Chromium resetting scrollTop to 0 when the new document grant remounts the body tree.
    body.scrollTop = 0

    finishRestore({ ok: true, value: { ok: true, value: reloaded } })
    await waitFor(() => expect(fileViewer.release).toHaveBeenCalledWith("document-a"))
    await waitFor(() => expect(body.scrollTop).toBe(480))
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it("persists the reader scroll offset via onRememberReading after scrolling settles", async () =>
  {
    const current = FileViewerPaneHarness.document()
    FileViewerPaneHarness.install([current], "body")
    const onRememberReading = vi.fn()
    const listen = vi.spyOn(EventTarget.prototype, "addEventListener")
    const view = render(
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0} backPath={null} onBack={vi.fn()} onClose={vi.fn()}
        item={FileViewerPaneHarness.item(current)} changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()} onOpenItem={vi.fn(() => null)}
        onRememberReading={onRememberReading} onRefused={vi.fn()} />,
    )
    await screen.findByText("body")
    const body = view.container.querySelector<HTMLElement>(".file-viewer-body")!
    // The text is on screen one commit before the passive effect that listens for the scroll; under
    // load a scroll fired in between reached no listener and nothing was saved.
    await waitFor(() => expect(listen.mock.calls.some(([type], index) =>
      type === "scrollend" && listen.mock.contexts[index] === body)).toBe(true))
    body.scrollTop = 720
    fireEvent.scroll(body)
    fireEvent(body, new Event("scrollend"))

    expect(onRememberReading).toHaveBeenCalledWith({ key: current.documentKey, scrollTop: 720 })
  })

  it.each([
    ["a local file", {}],
    ["a file with a local target", { target: { kind: "local" as const, sessionId: "session-1" } }],
    ["a remote file", { target: { kind: "remote" as const, sessionId: "session-1", remoteEndpointId: "peer-1" } }],
    ["a file opened at a line", { location: { line: 1 } }],
  ])("keeps the drawn tree of %s when its scroll offset is saved", async (_name, extra) =>
  {
    const current = FileViewerPaneHarness.document()
    FileViewerPaneHarness.install([current], "# Title\n\n```ts\nconst a = 1\n```\n")
    const ports = { viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }
    const changes = FileViewerPaneHarness.changes()
    const workingTree = FileViewerPaneHarness.workingTree()
    const ignore = (): void => undefined
    const open = (): null => null
    const item = { ...FileViewerPaneHarness.item(current), ...extra }
    const targetParams = "target" in extra && extra.target?.kind === "remote" ? { target: extra.target } : { sessionId: "session-1" }
    // The split's own round trip: every save parses the items again, so each one is a new object.
    const reparsed = (state: PanelSplitState): PanelSplitState =>
      PanelSplitParams.of(JSON.parse(JSON.stringify(PanelSplitParams.merged(targetParams, state))))
    const saved = vi.fn()
    function Split(): React.JSX.Element
    {
      const [state, setState] = useState(() => reparsed({
        ...PanelSplitParams.default(), items: [item], active: item.key, recent: [item.key],
      }))
      return (
        <FileViewerPane ports={ports} reloadRequest={0} backPath={null} onBack={ignore} onClose={ignore}
          item={state.items[0] as PanelSplitFileItem} changes={changes} workingTree={workingTree}
          onOpenItem={open} onRefused={ignore}
          onRememberReading={(reading) =>
          {
            saved(reading.scrollTop)
            setState((held) => reparsed(PanelSplitParams.readingUpdated(held, reading)))
          }} />
      )
    }
    const view = render(<Split />)
    const heading = await screen.findByRole("heading", { name: "Title" })
    const body = view.container.querySelector<HTMLElement>(".file-viewer-body")!
    for (const offset of [40, 80])
    {
      await waitFor(() =>
      {
        body.scrollTop = offset
        fireEvent.scroll(body)
        fireEvent(body, new Event("scrollend"))
        expect(saved).toHaveBeenLastCalledWith(offset)
      })
      expect(screen.getByRole("heading", { name: "Title" })).toBe(heading)
    }
  })

  it("scrolls the split viewer body with PageDown, PageUp, Home and End while keeping Find input keys intact", async () =>
  {
    const current = FileViewerPaneHarness.document()
    FileViewerPaneHarness.install([current], "body")
    const view = render(
      <FileViewerPane ports={{ viewer: window.appClient.fileViewer, changes: window.appClient.fileChanges }}
        reloadRequest={0} backPath={null} onBack={vi.fn()} onClose={vi.fn()}
        item={FileViewerPaneHarness.item(current)} changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()} onOpenItem={vi.fn(() => null)} onRefused={vi.fn()} />,
    )
    await screen.findByText("body")
    const viewer = screen.getByLabelText("Split file")
    const body = view.container.querySelector<HTMLElement>(".file-viewer-body")!
    Object.defineProperties(body, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 2000 },
    })

    viewer.focus()
    expect(fireEvent.keyDown(viewer, { key: "PageDown" })).toBe(false)
    expect(body.scrollTop).toBe(360)
    expect(fireEvent.keyDown(viewer, { key: "End" })).toBe(false)
    expect(body.scrollTop).toBe(1600)
    expect(fireEvent.keyDown(viewer, { key: "PageUp" })).toBe(false)
    expect(body.scrollTop).toBe(1240)
    expect(fireEvent.keyDown(viewer, { key: "Home" })).toBe(false)
    expect(body.scrollTop).toBe(0)

    fireEvent.keyDown(viewer, { key: "f", ctrlKey: true })
    const search = screen.getByRole("textbox", { name: "Find in file" })
    expect(fireEvent.keyDown(search, { key: "End" })).toBe(true)
    expect(body.scrollTop).toBe(0)
  })

  it("updates Get document copy text immediately after Save and sets data-own-escape while editing", async () =>
  {
    const current = FileViewerPaneHarness.document()
    const { fileViewer } = FileViewerPaneHarness.install([current], "before")
    const writeText = vi.fn(() => Promise.resolve({ ok: true as const, value: true }))
    ;(window as unknown as { appClient: { clipboard: { writeText: typeof writeText } } }).appClient.clipboard = { writeText }
    const save = vi.fn(() => Promise.resolve({
      ok: true as const,
      value: { ok: true as const, value: { contentVersion: "10:2", size: 5 } },
    }))
    render(
      <FileViewerPane
        ports={{ viewer: { ...fileViewer, save } as unknown as AppClientUiBridge["fileViewer"], changes: window.appClient.fileChanges }}
        reloadRequest={0} backPath={null} onBack={vi.fn()} onClose={vi.fn()}
        item={FileViewerPaneHarness.item(current)} changes={FileViewerPaneHarness.changes()}
        workingTree={FileViewerPaneHarness.workingTree()} onOpenItem={vi.fn(() => null)} onRefused={vi.fn()} />,
    )
    await screen.findByText("before")
    const viewer = screen.getByLabelText("Split file")
    expect(viewer.getAttribute("data-own-escape")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    const editorHost = await screen.findByLabelText("Editing a.md")
    expect(viewer.getAttribute("data-own-escape")).toBe("true")
    const cmContent = await waitFor(() =>
    {
      const element = editorHost.querySelector<HTMLElement>(".cm-content")
      if (element === null) throw new Error("editor not mounted")
      return element
    })
    cmContent.textContent = "after"
    fireEvent.input(cmContent)
    await waitFor(() => expect(screen.getByText("Unsaved changes")).toBeInTheDocument())

    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await screen.findByText("after")
    expect(viewer.getAttribute("data-own-escape")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: /Get document/ }))
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy as text" }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("after"))
  })

  it("guards Back and Close on a dirty editor with Save, Discard, and Stay", async () =>
  {
    const current = FileViewerPaneHarness.document()
    const { fileViewer } = FileViewerPaneHarness.install([current], "initial")
    const save = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { ok: false, code: "conflict", currentVersion: "10:2", detail: "Changed" } })
      .mockResolvedValueOnce({ ok: true, value: { ok: true, value: { contentVersion: "10:3", size: 6 } } })
    const onBack = vi.fn()
    const registry = new UnsavedEditsRegistry()
    render(
      <UnsavedEditsContext.Provider value={registry}>
        <FileViewerPane
          panelId="panel-1"
          ports={{ viewer: { ...fileViewer, save } as unknown as AppClientUiBridge["fileViewer"], changes: window.appClient.fileChanges }}
          reloadRequest={0} backPath="C:/work/prev.md" onBack={onBack} onClose={vi.fn()}
          item={FileViewerPaneHarness.item(current)} changes={FileViewerPaneHarness.changes()}
          workingTree={FileViewerPaneHarness.workingTree()} onOpenItem={vi.fn(() => null)} onRefused={vi.fn()} />
        <UnsavedChangesDialog registry={registry} />
      </UnsavedEditsContext.Provider>,
    )
    await screen.findByText("initial")
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    const editorHost = await screen.findByLabelText("Editing a.md")
    const cmContent = await waitFor(() =>
    {
      const element = editorHost.querySelector<HTMLElement>(".cm-content")
      if (element === null) throw new Error("editor not mounted")
      return element
    })
    cmContent.textContent = "edited"
    fireEvent.input(cmContent)
    await waitFor(() => expect(screen.getByText("Unsaved changes")).toBeInTheDocument())
    // The editor registers in a passive effect after the render that shows the label; a slow runner
    // can still be before it, and Back would then leave without asking.
    await waitFor(() => expect(registry.hasDirty({ panelId: "panel-1" })).toBe(true))

    // Back -> Stay keeps editor open with text
    fireEvent.click(screen.getByRole("button", { name: "Back to previous document" }))
    await screen.findByRole("dialog", { name: "Unsaved changes" })
    fireEvent.click(screen.getByRole("button", { name: "Stay" }))
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Unsaved changes" })).toBeNull())
    expect(onBack).not.toHaveBeenCalled()
    expect(cmContent.textContent).toContain("edited")

    // Back -> Save answering conflict cancels leave and shows conflict bar
    fireEvent.click(screen.getByRole("button", { name: "Back to previous document" }))
    await screen.findByRole("dialog", { name: "Unsaved changes" })
    fireEvent.click(screen.getAllByRole("button", { name: "Save" }).at(-1)!)
    await screen.findByRole("button", { name: "Overwrite" })
    expect(onBack).not.toHaveBeenCalled()

    // Back -> Discard leaves editor and invokes onBack
    fireEvent.click(screen.getByRole("button", { name: "Back to previous document" }))
    await screen.findByRole("dialog", { name: "Unsaved changes" })
    fireEvent.click(screen.getByRole("button", { name: "Discard" }))
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1))
  })

})
