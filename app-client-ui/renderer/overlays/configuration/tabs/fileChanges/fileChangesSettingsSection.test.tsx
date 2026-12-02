import { act, cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { AppClientUiBridge } from "../../../../../shared/appClientUiIpc"
import { FileChangesSettingsSection } from "./fileChangesSettingsSection"
import { ControlBridgeFixture } from "../../../../ipc/fixtures/controlBridgeFixture"

describe("app-client-ui/renderer/overlays/configuration/tabs/fileChanges/fileChangesSettingsSection", () =>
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
    ;(window as unknown as { appClient: BridgeStub }).appClient = {
      control: ControlBridgeFixture.routes({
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
    const view = render(<FileChangesSettingsSection onDirtyChange={onDirtyChange} />)
    await act(() => Promise.resolve(Promise.resolve()))
    return { onDirtyChange, saved, view }
  }

  it("loads the stored VCS and saves an explicit replacement", async () =>
  {
    const { onDirtyChange, saved, view } = await mount()
    const select = view.container.querySelector("select")!
    expect(select.value).toBe("svn")

    fireEvent.change(select, { target: { value: "git" } })
    expect(onDirtyChange).toHaveBeenCalledWith(true)
    await act(() => { fireEvent.click(view.getByText("Save")); return Promise.resolve() })

    expect(saved).toEqual([{ primaryVcs: "git" }])
    expect(onDirtyChange.mock.calls).toEqual([[true], [false]])
  })

  it("resets SVN to the Git default without saving immediately", async () =>
  {
    const { saved, view } = await mount()
    const select = view.container.querySelector("select")!
    fireEvent.click(view.getByText("Reset to default"))
    expect(select.value).toBe("git")
    expect(saved).toEqual([])
  })
})
