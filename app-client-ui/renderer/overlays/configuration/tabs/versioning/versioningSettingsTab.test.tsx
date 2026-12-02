import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AppClientUiBridge } from "../../../../../shared/appClientUiIpc"
import { VersioningSettingsTab } from "./versioningSettingsTab"
import { ControlBridgeFixture } from "../../../../ipc/fixtures/controlBridgeFixture"

/**
 * The tab is a composition and nothing else: what each section DOES is its own test's business, and
 * what is checked here is that both are on screen and that the one dirty answer the window gets is
 * the two of them together.
 */
describe("app-client-ui/renderer/overlays/configuration/tabs/versioning/versioningSettingsTab", () =>
{
  type BridgeStub = Pick<AppClientUiBridge, "control">

  afterEach(() =>
  {
    cleanup()
    delete (window as unknown as { appClient?: unknown }).appClient
  })

  async function mount()
  {
    const saved: unknown[] = []
    const fields: unknown[] = []
    ;(window as unknown as { appClient: BridgeStub }).appClient = {
      control: ControlBridgeFixture.routes({
        "versioningSettings.get": { value: () => Promise.resolve({ ok: true, value: { mode: "git", diffTool: { kind: "internal" } } }) },
        "versioningSettings.save": {
          library: (body: { value: unknown; field?: unknown }) =>
          {
            saved.push(body.value)
            fields.push(body.field)
            return Promise.resolve({ ok: true, value: { ok: true } })
          },
        },
        "fileChangesSettings.get": { value: () => Promise.resolve({ ok: true, value: { primaryVcs: "svn" } }) },
        "fileChangesSettings.save": {
          library: (body: { value: unknown }) =>
          {
            saved.push(body.value)
            return Promise.resolve({ ok: true, value: { ok: true } })
          },
        },
      }),
    }
    const onDirtyChange = vi.fn()
    const view = render(<VersioningSettingsTab onDirtyChange={onDirtyChange} />)
    await act(() => Promise.resolve(Promise.resolve()))
    return { onDirtyChange, saved, fields, view }
  }

  function selectsOf(container: HTMLElement): HTMLSelectElement[]
  {
    return [...container.querySelectorAll("select")]
  }

  it("draws both sections, each with its own writer and its own Save", async () =>
  {
    const { view } = await mount()
    const titles = [...view.container.querySelectorAll(".jamat-configuration__section-title")]
      .map((node) => node.textContent)

    expect(titles).toEqual(["AI versioning", "Commit review", "Commit completion", "External diff viewer", "File changes", "Finish commit commands"])
    expect(selectsOf(view.container).map((select) => select.value)).toEqual(["git", "svn"])
    expect(view.getAllByText("Save")).toHaveLength(6)
  })

  it("saves the Finish commit commands, refuses an empty one and resets to the default words", async () =>
  {
    const { view, saved } = await mount()
    const svn = view.getByLabelText("SVN") as HTMLInputElement
    expect(svn.value).toBe("Commit this session's changes to SVN.")
    const save = (): HTMLButtonElement => view.getAllByText("Save")[5] as HTMLButtonElement
    fireEvent.change(svn, { target: { value: "" } })
    expect(save().disabled).toBe(true)
    fireEvent.change(svn, { target: { value: "/commit-svn" } })
    fireEvent.change(view.getByLabelText("Git"), { target: { value: "/commit-git" } })
    await act(() => { fireEvent.click(save()); return Promise.resolve() })
    expect(saved).toEqual([expect.objectContaining({ finishCommitCommands: { svn: "/commit-svn", git: "/commit-git" } })])
    fireEvent.click(view.getAllByText("Reset to default").at(-1)!)
    expect((view.getByLabelText("SVN") as HTMLInputElement).value).toBe("Commit this session's changes to SVN.")
  })

  it("saves and resets commit activation independently", async () =>
  {
    const { view, saved, onDirtyChange } = await mount()
    const toggle = view.getByLabelText("Activate session when an agent opens a commit dialog")
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    await act(() => { fireEvent.click(view.getAllByText("Save")[1]); return Promise.resolve() })
    expect(saved).toEqual([expect.objectContaining({ activateSessionOnCommit: false })])
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    fireEvent.click(view.getAllByText("Reset to default")[1])
    expect(toggle).toBeChecked()
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  })

  it("saves both review options together and preserves return preference while activation is disabled", async () =>
  {
    const { view, saved, fields, onDirtyChange } = await mount()
    const activate = view.getByLabelText("Activate session when an agent opens a commit dialog")
    const returning = view.getByLabelText("Return to the previous session after the commit")
    expect(returning).toBeChecked()
    expect(returning).toBeEnabled()
    fireEvent.click(returning)
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    fireEvent.click(activate)
    expect(returning).toBeDisabled()
    expect(returning).not.toBeChecked()
    await act(() => { fireEvent.click(view.getAllByText("Save")[1]); return Promise.resolve() })
    expect(fields).toEqual(["commitReview"])
    expect(saved).toEqual([expect.objectContaining({ activateSessionOnCommit: false, returnToPreviousSessionAfterCommit: false })])
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    fireEvent.click(view.getAllByText("Reset to default")[1])
    expect(activate).toBeChecked()
    expect(returning).toBeChecked()
    expect(returning).toBeEnabled()
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  })

  /** The window travels with the two switches it qualifies, and dies with either of them. */
  it("saves the return window with the review switches and greys it out when returning is off", async () =>
  {
    const { view, saved } = await mount()
    const within = view.getByLabelText(/Only within/)
    expect(within).toHaveValue(5)

    fireEvent.change(within, { target: { value: "20" } })
    await act(() => { fireEvent.click(view.getAllByText("Save")[1]); return Promise.resolve() })

    expect(saved).toEqual([expect.objectContaining({ returnToPreviousSessionWithinMinutes: 20 })])
    fireEvent.click(view.getByLabelText("Return to the previous session after the commit"))
    expect(within).toBeDisabled()
    fireEvent.click(view.getAllByText("Reset to default")[1])
    expect(within).toHaveValue(5)
    expect(within).toBeEnabled()
  })

  it("defaults closing on and saves or resets it independently of activation", async () =>
  {
    const { view, saved, onDirtyChange } = await mount()
    const toggle = view.getByLabelText("Close commit dialog after a successful commit")
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    await act(() => { fireEvent.click(view.getAllByText("Save")[2]); return Promise.resolve() })
    expect(saved).toEqual([expect.objectContaining({ closeCommitOnSuccess: false })])
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    expect(view.getByLabelText("Activate session when an agent opens a commit dialog")).toBeChecked()
    fireEvent.click(view.getAllByText("Reset to default")[2])
    expect(toggle).toBeChecked()
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  })

  /*
   * The reason the tab holds the flag rather than forwarding whichever section spoke last: saving one
   * of them must not tell the window the tab is clean while the other still holds an edit.
   */
  it("stays dirty while either section holds an unsaved edit", async () =>
  {
    const { onDirtyChange, saved, view } = await mount()
    const [mode, vcs] = selectsOf(view.container)

    fireEvent.change(mode, { target: { value: "checkpoints" } })
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    fireEvent.change(vcs, { target: { value: "git" } })
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)

    // The first section's own Save, which leaves the second one's edit exactly where it was.
    await act(() => { fireEvent.click(view.getAllByText("Save")[0]); return Promise.resolve() })
    expect(saved).toEqual([{ mode: "checkpoints", diffTool: { kind: "internal" } }])
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)

    await act(() => { fireEvent.click(view.getAllByText("Save")[4]); return Promise.resolve() })
    expect(saved).toEqual([{ mode: "checkpoints", diffTool: { kind: "internal" } }, { primaryVcs: "git" }])
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  })
})
