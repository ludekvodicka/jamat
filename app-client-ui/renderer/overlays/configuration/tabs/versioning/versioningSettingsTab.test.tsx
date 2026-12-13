import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AppClientUiBridge } from "../../../../../shared/appClientUiIpc"
import { VersioningSettingsTab } from "./versioningSettingsTab"
import { ControlBridgeFixture } from "../../../../ipc/fixtures/controlBridgeFixture"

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

  function saveButton(view: ReturnType<typeof render>): HTMLButtonElement
  {
    return view.getByRole("button", { name: "Save" }) as HTMLButtonElement
  }

  it("draws the four unified sections with one sticky Save bar", async () =>
  {
    const { view } = await mount()
    const titles = [...view.container.querySelectorAll(".jamat-configuration__section-title")]
      .map((node) => node.textContent)

    expect(titles).toEqual(["Version control", "Commit dialog", "External diff viewer", "Finish commit commands"])
    expect(selectsOf(view.container).map((select) => select.value)).toEqual(["git", "svn"])
    expect(view.getAllByRole("button", { name: "Save" })).toHaveLength(1)
  })

  it("saves the Finish commit commands, refuses an empty one and resets to the default words", async () =>
  {
    const { view, saved } = await mount()
    const svn = view.getByLabelText("SVN") as HTMLInputElement
    expect(svn.value).toBe("Commit this session's changes to SVN.")
    fireEvent.change(svn, { target: { value: "" } })
    expect(saveButton(view).disabled).toBe(true)
    fireEvent.change(svn, { target: { value: "/commit-svn" } })
    fireEvent.change(view.getByLabelText("Git"), { target: { value: "/commit-git" } })
    await act(() => { fireEvent.click(saveButton(view)); return Promise.resolve() })
    expect(saved).toEqual([expect.objectContaining({ finishCommitCommands: { svn: "/commit-svn", git: "/commit-git" } })])
    fireEvent.click(view.getByRole("button", { name: "Reset to defaults" }))
    expect((view.getByLabelText("SVN") as HTMLInputElement).value).toBe("Commit this session's changes to SVN.")
  })

  it("saves commit activation and preserves return preference while activation is disabled", async () =>
  {
    const { view, saved, onDirtyChange } = await mount()
    const activate = view.getByLabelText("Activate session when an agent opens a commit dialog")
    const returning = view.getByLabelText("Return to the previous session after the commit")
    expect(returning).toBeChecked()
    expect(returning).toBeEnabled()
    fireEvent.click(returning)
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    fireEvent.click(activate)
    expect(returning).toBeDisabled()
    expect(returning).not.toBeChecked()
    await act(() => { fireEvent.click(saveButton(view)); return Promise.resolve() })
    expect(saved).toEqual([expect.objectContaining({ activateSessionOnCommit: false, returnToPreviousSessionAfterCommit: false })])
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    fireEvent.click(view.getByRole("button", { name: "Reset to defaults" }))
    expect(activate).toBeChecked()
    expect(returning).toBeChecked()
    expect(returning).toBeEnabled()
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  })

  it("saves the return window and disables it when returning is off", async () =>
  {
    const { view, saved } = await mount()
    const within = view.getByLabelText("Only within opening window")
    expect(within).toHaveValue(30)

    fireEvent.change(within, { target: { value: "20" } })
    await act(() => { fireEvent.click(saveButton(view)); return Promise.resolve() })

    expect(saved).toEqual([expect.objectContaining({ returnToPreviousSessionWithinMinutes: 20 })])
    fireEvent.click(view.getByLabelText("Return to the previous session after the commit"))
    expect(within).toBeDisabled()
    fireEvent.click(view.getByRole("button", { name: "Reset to defaults" }))
    expect(within).toHaveValue(30)
    expect(within).toBeEnabled()
  })

  it("defaults closing on and saves it independently of activation", async () =>
  {
    const { view, saved, onDirtyChange } = await mount()
    const toggle = view.getByLabelText("Close commit dialog after a successful commit")
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    await act(() => { fireEvent.click(saveButton(view)); return Promise.resolve() })
    expect(saved).toEqual([expect.objectContaining({ closeCommitOnSuccess: false })])
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
    expect(view.getByLabelText("Activate session when an agent opens a commit dialog")).toBeChecked()
  })

  it("saves both versioning and fileChanges sections together from the single Save button", async () =>
  {
    const { onDirtyChange, saved, view } = await mount()
    const [mode, vcs] = selectsOf(view.container)

    fireEvent.change(mode, { target: { value: "checkpoints" } })
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
    fireEvent.change(vcs, { target: { value: "git" } })
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)

    await act(() => { fireEvent.click(saveButton(view)); return Promise.resolve() })
    expect(saved).toEqual([
      { mode: "checkpoints", diffTool: { kind: "internal" } },
      { primaryVcs: "git" },
    ])
    expect(onDirtyChange).toHaveBeenLastCalledWith(false)
  })
})
