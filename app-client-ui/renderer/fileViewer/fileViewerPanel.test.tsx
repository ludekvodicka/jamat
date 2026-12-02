import { SessionContentPanel } from "../panels/terminal/sessionContentPanel"
import { SessionWorkspaceProviders, type SessionWorkspacePorts } from "../panels/terminal/sessionWorkspaceProviders"
import type { SnapshotStore } from "../ipc/snapshotStore"
import type { RemoteConnectionsSnapshot } from "../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type {
  FileViewerDirectory,
  FileViewerDocument,
} from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import type { AppClientUiBridge } from "../../shared/appClientUiIpc"
import { FileViewerPanel, type FileViewerPanelProps } from "./fileViewerPanel"
import { PanelFileToolsRegistry } from "./panelFileToolsRegistry"
import { TerminalInputRegistry } from "../shell/terminalInputRegistry"
import { PanelHistoryRegistry } from "../shell/panelHistoryRegistry"

/**
 * The panel itself, which three renderer test files existed beside and none rendered.
 *
 * Deleting the effect that releases the document grant on unmount left every web suite green - and a
 * grant nobody holds still costs a slot in a store of 256 for the sliding two-hour TTL, which
 * `fileViewerGrantStore.test.ts` is the other half of.
 */
class PanelHarness
{
  static document(overrides: Partial<FileViewerDocument> = {}): FileViewerDocument
  {
    return {
      documentId: "document-1",
      documentKey: "key-1",
      source: { kind: "workspace", sessionId: "session-1", path: "C:/work/a.ts" },
      path: "C:/work/a.ts",
      name: "a.ts",
      size: 24,
      contentVersion: "24:1",
      kind: { kind: "code", language: "typescript" },
      modes: ["raw"],
      ...overrides,
    }
  }

  static install(documents: readonly FileViewerDocument[] = [PanelHarness.document()])
  {
    const queue = [...documents]
    const directory: FileViewerDirectory = {
      directoryId: "directory-root",
      rootPath: "C:/work",
      path: "C:/work",
      relativePath: "",
      canGoParent: false,
      entries: [{
        entryId: "file-entry",
        name: "b.ts",
        path: "C:/work/b.ts",
        nodeKind: "file",
        targetKind: "file",
        size: 24,
        modifiedAt: 1,
        openable: true,
        detail: null,
      }],
      truncated: false,
    }
    const fileViewer = {
      restore: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: queue.shift() ?? PanelHarness.document() },
      })),
      text: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: {
          ok: true as const,
          kind: "text" as const,
          text: "export const answer = 42",
          contentVersion: "24:1",
        },
      })),
      version: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, kind: "unchanged" as const },
      })),
      release: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
      rootDirectory: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: directory },
      })),
      documentDirectory: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: directory },
      })),
      openEntry: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: true as const, value: PanelHarness.document() },
      })),
      relativeResource: vi.fn(),
      openExternal: vi.fn(),
      copyPath: vi.fn(),
    }
    const fileChanges = {
      list: vi.fn(() => Promise.resolve({
        ok: true as const,
        value: { ok: false as const, code: "no-vcs" as const, detail: "nothing here" },
      })),
      history: vi.fn(),
    }
    ;(window as unknown as { appClient: AppClientUiBridge }).appClient = {
      fileViewer,
      fileChanges,
    } as unknown as AppClientUiBridge
    return { fileViewer, fileChanges }
  }

  static panel(params: Record<string, unknown>): {
    props: FileViewerPanelProps
    history: PanelHistoryRegistry
    emit: (patch: Record<string, unknown>) => void
    updateParameters: ReturnType<typeof vi.fn>
    close: ReturnType<typeof vi.fn>
  }
  {
    const listeners: ((next: Record<string, unknown>) => void)[] = []
    const updateParameters = vi.fn((next: Record<string, unknown>) =>
    {
      for (const listener of [...listeners]) listener(next)
    })
    const close = vi.fn()
    const history = new PanelHistoryRegistry()
    const props = {
      params,
      api: {
        id: "panel-1",
        isVisible: true,
        onDidVisibilityChange: () => ({ dispose: () => {} }),
        close,
        setTitle: vi.fn(),
        getParameters: () => ({}),
        updateParameters,
        onDidParametersChange: (listener: (next: Record<string, unknown>) => void) =>
        {
          listeners.push(listener)
          return {
            dispose: () =>
            {
              const at = listeners.indexOf(listener)
              if (at >= 0) listeners.splice(at, 1)
            },
          }
        },
      },
      ports: { viewer: window.appClient.fileViewer, directories: window.appClient.fileViewer, changes: window.appClient.fileChanges },
      changesPorts: window.appClient.fileChanges,
      fileTools: new PanelFileToolsRegistry(),
      history,
    } as unknown as FileViewerPanelProps
    return {
      props,
      history,
      updateParameters,
      close,
      emit: (patch) =>
      {
        for (const listener of [...listeners]) listener(patch)
      },
    }
  }

  static props(params: Record<string, unknown>): FileViewerPanelProps
  {
    return PanelHarness.panel(params).props
  }

  static workspaceParams(path = "C:/work/a.ts"): Record<string, unknown>
  {
    return {
      sessionId: "session-1",
      source: { kind: "workspace", sessionId: "session-1", path },
    }
  }
}

describe("app-client-ui/renderer/fileViewer/fileViewerPanel", () =>
{
  // Unmounted BEFORE the bridge goes: a panel still on screen releases its grant in a cleanup
  // effect, and testing-library's own afterEach runs after this one.
  afterEach(() =>
  {
    cleanup()
    vi.restoreAllMocks()
    delete (window as unknown as { appClient?: unknown }).appClient
  })

  it("offers no Ask when its terminal is in another window and tracks a local prompt target arriving", async () =>
  {
    const document = PanelHarness.document({ kind: { kind: "markdown", flavor: "markdown" }, modes: ["rendered", "raw"], path: "C:/work/a.md" })
    const controller = PanelHarness.install([document])
    controller.fileViewer.text.mockResolvedValue({ ok: true, value: { ok: true, kind: "text",
      text: "---\njamat: interactive\n---\n# Checks\n- [ ] Open page", contentVersion: "24:1" } })
    Object.assign(controller.fileViewer, { toggleTask: vi.fn() })
    const inputs = new TerminalInputRegistry()
    const otherWindowInputs = new TerminalInputRegistry()
    const insert = vi.fn(() => ({ ok: true as const }))
    otherWindowInputs.registerPrompt("session-1", insert)
    render(<FileViewerPanel {...PanelHarness.props(PanelHarness.workspaceParams())} inputs={inputs} />)
    const item = await screen.findByText("Open page")
    expect(screen.queryByRole("button", { name: /Ask about/ })).toBeNull()
    const range = window.document.createRange()
    range.selectNodeContents(item)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    fireEvent.contextMenu(item)
    expect(screen.queryByRole("menuitem", { name: "Ask" })).toBeNull()
    let retire!: () => void
    act(() => { retire = inputs.registerPrompt("session-1", insert) })
    fireEvent.click(await screen.findByRole("button", { name: /Ask about/ }))
    expect(insert).toHaveBeenCalledExactlyOnceWith("Mám dotaz k C:/work/a.md:5, kapitola „Checks“, bod „Open page“: ", "insert")
    act(() => retire())
    expect(screen.queryByRole("button", { name: /Ask about/ })).toBeNull()
  })

  it("remounts a standalone source panel after reconnect and target switch even when grant IDs are reused", async () =>
  {
    const controller = PanelHarness.install()
    const panel = PanelHarness.panel({ ...PanelHarness.workspaceParams(), zoom: 1.25, ratio: 0.6 })
    const source = (text: string) =>
    {
      const viewer = { ...controller.fileViewer,
        restore: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, value: PanelHarness.document() } })),
        text: vi.fn(() => Promise.resolve({ ok: true as const, value: { ok: true as const, kind: "text" as const, text, contentVersion: "24:1" } })),
        release: vi.fn(() => Promise.resolve({ ok: true as const, value: undefined })),
      }
      return { viewer, directories: viewer, changes: controller.fileChanges } as unknown as FileViewerPanelProps["ports"]
    }
    let files = source("source epoch one"), revision = 0
    const listeners = new Set<() => void>()
    const workspace = { get files() { return files }, changes: null, start: () => () => {},
      subscribe: (changed: () => void) => { listeners.add(changed); return () => { listeners.delete(changed) } },
      contentRevision: () => revision } as SessionWorkspacePorts
    vi.spyOn(SessionWorkspaceProviders, "forTarget").mockReturnValue(workspace)
    const remote = {} as SnapshotStore<RemoteConnectionsSnapshot>
    const content = (endpoint: string) => <SessionContentPanel params={{ ...(panel.props.params as Record<string, unknown>),
      target: { kind: "remote", remoteEndpointId: endpoint, sessionId: "session-1" } }} remote={remote}>
      {(ports, changes) => <FileViewerPanel {...panel.props} ports={ports} changesPorts={changes} />}
    </SessionContentPanel>
    const view = render(content("first"))
    expect(await screen.findByText("source epoch one")).toBeInTheDocument()
    const first = files
    act(() => { files = source("source epoch two"); revision++; for (const changed of listeners) changed() })
    expect(await screen.findByText("source epoch two")).toBeInTheDocument()
    expect(first.viewer.release).toHaveBeenCalledWith("document-1")
    files = source("different source peer")
    view.rerender(content("second"))
    expect(await screen.findByText("different source peer")).toBeInTheDocument()
    expect(controller.fileViewer.restore).not.toHaveBeenCalled()
    expect(controller.fileViewer.text).not.toHaveBeenCalled()
    expect(panel.props.params).toMatchObject({ zoom: 1.25, ratio: 0.6 })
    view.unmount()
  })

  it("restores what the layout remembered, reads it, and gives the grant back on unmount", async () =>
  {
    const { fileViewer } = PanelHarness.install()
    const view = render(<FileViewerPanel {...PanelHarness.props(PanelHarness.workspaceParams())} />)

    expect(await screen.findByText("export const answer = 42")).toBeInTheDocument()
    expect(fileViewer.restore).toHaveBeenCalledWith(
      { kind: "workspace", sessionId: "session-1", path: "C:/work/a.ts" },
      true,
    )
    expect(fileViewer.text).toHaveBeenCalledWith("document-1")
    expect(fileViewer.release).not.toHaveBeenCalled()

    view.unmount()

    expect(fileViewer.release).toHaveBeenCalledWith("document-1")
  })

  it("keeps its dock titled File tools with the three file tabs and no Notes", async () =>
  {
    PanelHarness.install()
    render(<FileViewerPanel {...PanelHarness.props({
      ...PanelHarness.workspaceParams(),
      sidebar: { visible: true, width: 440, activeView: "fileChanges" },
    })} />)

    expect(await screen.findByText("export const answer = 42")).toBeInTheDocument()
    const dock = screen.getByRole("complementary", { name: "File tools" })
    expect(within(dock).getAllByRole("tab").map((tab) => tab.textContent))
      .toEqual(["File Changes", "Changelog", "Explorer"])
  })

  it("keeps the zoom of this panel in the layout and draws the document at it", async () =>
  {
    PanelHarness.install()
    const panel = PanelHarness.panel(PanelHarness.workspaceParams())
    render(<FileViewerPanel {...panel.props} />)

    expect(await screen.findByText("export const answer = 42")).toBeInTheDocument()
    const viewer = screen.getByLabelText("File viewer")
    expect(viewer.style.getPropertyValue("--file-viewer-zoom")).to.equal("1")

    fireEvent.click(screen.getByLabelText("Zoom in"))

    expect(panel.updateParameters).toHaveBeenCalledWith(expect.objectContaining({
      zoomPercent: 110,
    }))
    await waitFor(() =>
      expect(screen.getByLabelText("File viewer").style.getPropertyValue("--file-viewer-zoom"))
        .to.equal("1.1"))
    expect(screen.getByTitle("Reset the zoom to 100 %")).toHaveTextContent("110 %")
  })

  it("opens a remembered zoom and reads a hand-written one onto the ladder", async () =>
  {
    PanelHarness.install()
    render(<FileViewerPanel {...PanelHarness.props({
      ...PanelHarness.workspaceParams(),
      zoomPercent: 130,
    })} />)

    expect(await screen.findByText("export const answer = 42")).toBeInTheDocument()
    expect(screen.getByLabelText("File viewer").style.getPropertyValue("--file-viewer-zoom"))
      .to.equal("1.25")
  })

  it("keeps line wrapping of this panel in the layout and marks the viewer with it", async () =>
  {
    PanelHarness.install()
    const panel = PanelHarness.panel(PanelHarness.workspaceParams())
    render(<FileViewerPanel {...panel.props} />)

    expect(await screen.findByText("export const answer = 42")).toBeInTheDocument()
    const wrap = screen.getByRole("button", { name: "Wrap" })
    expect(wrap).toHaveAttribute("aria-pressed", "false")
    expect(screen.getByLabelText("File viewer")).not.toHaveAttribute("data-file-wrap")

    fireEvent.click(wrap)

    expect(panel.updateParameters).toHaveBeenCalledWith(expect.objectContaining({ wrapLines: true }))
    await waitFor(() => expect(screen.getByLabelText("File viewer")).toHaveAttribute("data-file-wrap", "true"))
    expect(screen.getByRole("button", { name: "Wrap" })).toHaveAttribute("aria-pressed", "true")
  })

  it("opens with remembered line wrapping", async () =>
  {
    PanelHarness.install()
    render(<FileViewerPanel {...PanelHarness.props({ ...PanelHarness.workspaceParams(), wrapLines: true })} />)

    expect(await screen.findByText("export const answer = 42")).toBeInTheDocument()
    expect(screen.getByLabelText("File viewer")).toHaveAttribute("data-file-wrap", "true")
  })

  it("reads the file from disk again when the reload button is pressed", async () =>
  {
    const { fileViewer } = PanelHarness.install([
      PanelHarness.document(),
      PanelHarness.document({ documentId: "document-2" }),
    ])
    render(<FileViewerPanel {...PanelHarness.props(PanelHarness.workspaceParams())} />)

    expect(await screen.findByText("export const answer = 42")).toBeInTheDocument()
    expect(fileViewer.restore).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Reload" }))

    await waitFor(() => expect(fileViewer.restore).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(fileViewer.release).toHaveBeenCalledWith("document-1"))
    expect(fileViewer.text).toHaveBeenCalledWith("document-2")
  })

  it("keeps the open sections and the offset of a rendered document across a reload", async () =>
  {
    const markdown = { kind: { kind: "markdown" as const, flavor: "markdown" as const }, modes: ["rendered" as const, "raw" as const],
      path: "C:/work/a.md", name: "a.md", source: { kind: "workspace" as const, sessionId: "session-1", path: "C:/work/a.md" } }
    const { fileViewer } = PanelHarness.install([
      PanelHarness.document(markdown),
      PanelHarness.document({ ...markdown, documentId: "document-2" }),
    ])
    fileViewer.text.mockResolvedValue({ ok: true, value: { ok: true, kind: "text",
      text: ":::details[Guide]\nStep one\n:::\n\n:::details[Other]\nStep two\n:::\n", contentVersion: "24:1" } } as never)
    const view = render(<FileViewerPanel {...PanelHarness.props({ ...PanelHarness.workspaceParams(), source: markdown.source })} />)
    await screen.findByText("Guide")
    const sections = () => [...view.container.querySelectorAll<HTMLDetailsElement>("details.mdext-details")]
    const before = sections()
    before[1].open = true
    const body = view.container.querySelector<HTMLElement>(".file-viewer-body")!
    body.scrollTop = 210

    fireEvent.click(screen.getByRole("button", { name: "Reload" }))

    await waitFor(() => expect(fileViewer.release).toHaveBeenCalledWith("document-1"))
    await waitFor(() => expect(sections()[1]).not.toBe(before[1]))
    await waitFor(() => expect(sections().map((details) => details.open)).toEqual([false, true]))
    expect(body.scrollTop).toBe(210)
  })

  /*
   * A panel is rebuilt from what the layout file holds, so its source can be one this build does not
   * know - a kind added later, a kind removed again, a hand-edited file. Throwing takes the whole
   * window down, and the layout brings the same panel back on every start, so the window would never
   * come back.
   */
  it("says what it could not read rather than taking the window down with it", () =>
  {
    PanelHarness.install()

    render(<FileViewerPanel {...PanelHarness.props({ sessionId: "s1", source: { kind: "moon" } })} />)

    expect(screen.getByText(/Unknown file viewer source/)).toBeInTheDocument()
  })

  it("says why the restore was refused, asks for no text and stays open", async () =>
  {
    const { fileViewer } = PanelHarness.install()
    fileViewer.restore.mockResolvedValue({
      ok: true as const,
      value: { ok: false as const, code: "proof-expired" as const, detail: "open it again" },
    } as never)
    const panel = PanelHarness.panel(PanelHarness.workspaceParams())

    render(<FileViewerPanel {...panel.props} />)

    expect(await screen.findByText("proof-expired: open it again")).toBeInTheDocument()
    expect(fileViewer.text).not.toHaveBeenCalled()
    expect(panel.close).not.toHaveBeenCalled()
  })

  it("closes itself when the file it restores is gone from disk", async () =>
  {
    const { fileViewer } = PanelHarness.install()
    fileViewer.restore.mockResolvedValue({
      ok: true as const,
      value: { ok: false as const, code: "not-found" as const, detail: "The file does not exist" },
    } as never)
    const panel = PanelHarness.panel(PanelHarness.workspaceParams())

    render(<FileViewerPanel {...panel.props} />)

    await vi.waitFor(() => expect(panel.close).toHaveBeenCalledTimes(1))
  })

  /*
   * `diff === null` carried three different states and drew one sentence for all of them. A session
   * whose VCS read failed opened in diff mode with a calm invitation to choose a baseline, and
   * nowhere at all to learn why there was nothing to choose from - the reason lived in the sidebar
   * widget, which is only on screen when that tab is open.
   */
  it("says the change list could not be read rather than inviting a choice", async () =>
  {
    const { fileChanges } = PanelHarness.install([PanelHarness.document({
      modes: ["diff"],
      kind: { kind: "text" },
    })])
    fileChanges.list.mockResolvedValue({ ok: false, error: "the git binary is not there" } as never)

    render(<FileViewerPanel {...PanelHarness.props(PanelHarness.workspaceParams())} />)

    expect(await screen.findByText(/The change list could not be read/))
      .toHaveTextContent("the git binary is not there")
    expect(screen.queryByText("Select a diff baseline.")).toBeNull()
  })

  it("invites a choice when the change list is there and nothing is chosen", async () =>
  {
    const { fileChanges } = PanelHarness.install([
      PanelHarness.document({ modes: ["diff"], kind: { kind: "text" } }),
    ])
    // A listing that worked and offers no baseline for this file: nothing to choose, and nothing
    // wrong either.
    fileChanges.list.mockResolvedValue({
      ok: true,
      value: {
        ok: true,
        value: {
          snapshotId: "snapshot-1",
          sessionId: "session-1",
          createdAt: 1,
          vcs: { vcsId: null, available: [] },
          defaultBaseline: null,
          entries: [],
          history: { groups: [], nextCursor: null },
          warnings: [],
        },
      },
    } as never)

    render(<FileViewerPanel {...PanelHarness.props(PanelHarness.workspaceParams())} />)

    expect(await screen.findByText("Select a diff baseline.")).toBeInTheDocument()
  })

  it("releases the document it was holding when the layout points it at another one", async () =>
  {
    const { fileViewer } = PanelHarness.install([
      PanelHarness.document(),
      PanelHarness.document({
        documentId: "document-2",
        name: "b.ts",
        path: "C:/work/b.ts",
        source: { kind: "workspace", sessionId: "session-1", path: "C:/work/b.ts" },
      }),
    ])
    const view = render(
      <FileViewerPanel {...PanelHarness.props(PanelHarness.workspaceParams())} />,
    )
    await screen.findByText("export const answer = 42")

    view.rerender(
      <FileViewerPanel {...PanelHarness.props(PanelHarness.workspaceParams("C:/work/b.ts"))} />,
    )

    await waitFor(() => expect(fileViewer.release).toHaveBeenCalledWith("document-1"))
    expect(fileViewer.restore).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(fileViewer.text).toHaveBeenLastCalledWith("document-2"))

    view.unmount()
    expect(fileViewer.release).toHaveBeenCalledWith("document-2")
  })

  it("keeps newer live parameters when an explorer open finishes before React rerenders", async () =>
  {
    const opened = PanelHarness.document({
      documentId: "document-2",
      documentKey: "key-2",
      name: "b.ts",
      path: "C:/work/b.ts",
      source: { kind: "workspace", sessionId: "session-1", path: "C:/work/b.ts" },
    })
    const { fileViewer } = PanelHarness.install()
    let finish = (): void => undefined
    fileViewer.openEntry.mockImplementationOnce(() => new Promise((resolve) =>
    {
      finish = () => resolve({ ok: true, value: { ok: true, value: opened } })
    }))
    const panel = PanelHarness.panel({
      ...PanelHarness.workspaceParams(),
      sidebar: { visible: true, width: 440, activeView: "directoryExplorer" },
    })
    render(<FileViewerPanel {...panel.props} />)
    fireEvent.click(await screen.findByRole("button", { name: /b\.ts/ }))

    act(() => panel.emit({ newerParameter: "keep-me" }))
    await act(() => Promise.resolve(finish()))

    await waitFor(() => expect(panel.updateParameters).toHaveBeenCalled())
    expect(panel.updateParameters).toHaveBeenLastCalledWith(expect.objectContaining({
      newerParameter: "keep-me",
      source: opened.source,
    }))
  })

  it("goes Back to the document File Tools replaced and Forward again, each where the reader left it", async () =>
  {
    const opened = PanelHarness.document({
      documentId: "document-2", documentKey: "key-2", name: "b.ts", path: "C:/work/b.ts",
      source: { kind: "workspace", sessionId: "session-1", path: "C:/work/b.ts" },
    })
    const { fileViewer } = PanelHarness.install([PanelHarness.document(), PanelHarness.document({ documentId: "document-3" }),
      { ...opened, documentId: "document-4" }])
    fileViewer.openEntry.mockResolvedValueOnce({ ok: true, value: { ok: true, value: opened } })
    const panel = PanelHarness.panel({
      ...PanelHarness.workspaceParams(),
      sidebar: { visible: true, width: 440, activeView: "directoryExplorer" },
    })
    const view = render(<FileViewerPanel {...panel.props} />)
    const lastWrite = () => panel.updateParameters.mock.lastCall![0] as Record<string, unknown>
    await screen.findByText("export const answer = 42")
    const bodyOf = () => view.container.querySelector<HTMLElement>(".file-viewer-body")!
    bodyOf().scrollTop = 640
    expect(screen.queryByRole("button", { name: "Back to previous document" })).toBeNull()

    fireEvent.click(await screen.findByRole("button", { name: /b\.ts/ }))
    await waitFor(() => expect(panel.updateParameters).toHaveBeenCalled())
    expect(lastWrite()).toMatchObject({ source: opened.source, forward: [],
      history: [{ source: PanelHarness.document().source, restoreScroll: { documentKey: "key-1", scrollTop: 640 } }] })

    view.rerender(<FileViewerPanel {...panel.props} params={lastWrite()} />)
    const back = await screen.findByRole("button", { name: "Back to previous document" })
    expect(back).toHaveAttribute("title", "Back to C:/work/a.ts")
    bodyOf().scrollTop = 120
    // The mouse button reaches the panel through the registry, the same step as the toolbar button.
    act(() => panel.history.step("panel-1", "back"))
    expect(lastWrite()).toMatchObject({ source: PanelHarness.document().source, history: [],
      forward: [{ source: opened.source, restoreScroll: { documentKey: "key-2", scrollTop: 120 } }],
      restoreScroll: { documentKey: "key-1", scrollTop: 640 } })

    view.rerender(<FileViewerPanel {...panel.props} params={lastWrite()} />)
    await waitFor(() => expect(fileViewer.text).toHaveBeenLastCalledWith("document-3"))
    await waitFor(() => expect(bodyOf().scrollTop).toBe(640))
    expect(screen.queryByRole("button", { name: "Back to previous document" })).toBeNull()

    act(() => panel.history.step("panel-1", "forward"))
    expect(lastWrite()).toMatchObject({ source: opened.source, forward: [],
      restoreScroll: { documentKey: "key-2", scrollTop: 120 } })
    view.rerender(<FileViewerPanel {...panel.props} params={lastWrite()} />)
    await waitFor(() => expect(fileViewer.text).toHaveBeenLastCalledWith("document-4"))
    await waitFor(() => expect(bodyOf().scrollTop).toBe(120))
  })

  it("persists scroll offset in panel parameters so a remount restores where the reader was", async () =>
  {
    const first = PanelHarness.document()
    const second = PanelHarness.document({ documentId: "document-2" })
    const { fileViewer } = PanelHarness.install([first, second])
    const panel = PanelHarness.panel(PanelHarness.workspaceParams())
    const view = render(<FileViewerPanel {...panel.props} />)
    await screen.findByText("export const answer = 42")
    const body = view.container.querySelector<HTMLElement>(".file-viewer-body")!
    body.scrollTop = 540
    fireEvent.scroll(body)
    fireEvent(body, new Event("scrollend"))

    await waitFor(() => expect(panel.updateParameters).toHaveBeenCalledWith(expect.objectContaining({
      restoreScroll: { documentKey: "key-1", scrollTop: 540 },
    })))
    const saved = panel.updateParameters.mock.lastCall![0] as Record<string, unknown>
    view.unmount()

    const reopened = render(<FileViewerPanel {...PanelHarness.props(saved)} />)
    await waitFor(() => expect(fileViewer.text).toHaveBeenLastCalledWith("document-2"))
    const reopenedBody = reopened.container.querySelector<HTMLElement>(".file-viewer-body")!
    await waitFor(() => expect(reopenedBody.scrollTop).toBe(540))
  })

  it("scrolls the standalone viewer body with PageDown, PageUp, Home and End", async () =>
  {
    PanelHarness.install()
    const view = render(<FileViewerPanel {...PanelHarness.props(PanelHarness.workspaceParams())} />)
    await screen.findByText("export const answer = 42")
    const viewer = screen.getByLabelText("File viewer")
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
  })
})
