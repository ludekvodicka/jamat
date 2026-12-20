import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { PromptDraftBuffer } from "./promptDraftBuffer"
import { PromptDraftCaret, PromptDraftPane } from "./promptDraftPane"

describe("app-client-ui/renderer/panels/terminal/draft/promptDraftPane", () =>
{
  beforeEach(() => localStorage.clear())
  afterEach(() =>
  {
    cleanup()
    localStorage.clear()
  })

  function editor(): HTMLTextAreaElement
  {
    return screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Prompt draft" })
  }

  it("restores the stored draft of its session and keeps every edit", () =>
  {
    PromptDraftBuffer.write("s1", "first answer")
    render(<PromptDraftPane sessionId="s1" sendRefusal={null} onSend={vi.fn(() => null)} />)

    expect(editor().value).toBe("first answer")
    fireEvent.change(editor(), { target: { value: "first answer\nsecond line" } })

    expect(PromptDraftBuffer.read("s1")).toBe("first answer\nsecond line")
    expect(PromptDraftBuffer.read("s2")).toBe("")
    expect(screen.getByText("2 lines · 24 characters")).toBeTruthy()
  })

  it("sends the trimmed draft without control characters and clears it after an accepted paste", () =>
  {
    const onSend = vi.fn(() => null)
    render(<PromptDraftPane sessionId="s1" sendRefusal={null} onSend={onSend} />)
    fireEvent.change(editor(), { target: { value: "\n  answer one\x1b[201~\n\nanswer two  \n" } })
    fireEvent.click(screen.getByRole("button", { name: "Send to prompt" }))

    expect(onSend).toHaveBeenCalledWith("answer one[201~\n\nanswer two")
    expect(editor().value).toBe("")
    expect(localStorage.getItem("prompt-draft:s1")).toBeNull()
  })

  it("keeps the draft and shows the refusal when the paste is refused", () =>
  {
    render(<PromptDraftPane sessionId="s1" sendRefusal={null} onSend={() => "Nothing was inserted into session s1: the agent is waiting for a choice or permission."} />)
    fireEvent.change(editor(), { target: { value: "answer" } })
    fireEvent.keyDown(editor(), { key: "Enter", ctrlKey: true })

    expect(editor().value).toBe("answer")
    expect(PromptDraftBuffer.read("s1")).toBe("answer")
    expect(screen.getByRole("status").textContent).toContain("waiting for a choice")
  })

  it("does not send an empty draft, a draft the terminal cannot take, or on a plain Enter", () =>
  {
    const onSend = vi.fn(() => null)
    const { rerender } = render(<PromptDraftPane sessionId="s1" sendRefusal={null} onSend={onSend} />)
    const send = screen.getByRole<HTMLButtonElement>("button", { name: "Send to prompt" })

    expect(send.disabled).toBe(true)
    fireEvent.change(editor(), { target: { value: "answer" } })
    fireEvent.keyDown(editor(), { key: "Enter" })
    expect(send.disabled).toBe(false)

    rerender(<PromptDraftPane sessionId="s1" sendRefusal="The terminal does not accept input." onSend={onSend} />)
    fireEvent.keyDown(editor(), { key: "Enter", ctrlKey: true })

    expect(send.disabled).toBe(true)
    expect(send.title).toBe("The terminal does not accept input.")
    expect(onSend).not.toHaveBeenCalled()
  })

  it("tells whether the focused element is inside a draft", () =>
  {
    render(<PromptDraftPane sessionId="s1" sendRefusal={null} onSend={vi.fn(() => null)} />)

    expect(PromptDraftCaret.within(editor())).toBe(true)
    expect(PromptDraftCaret.within(screen.getByRole("button", { name: "Send to prompt" }))).toBe(true)
    expect(PromptDraftCaret.within(document.body)).toBe(false)
    expect(PromptDraftCaret.within(null)).toBe(false)
  })

  it("keeps the text on screen and says so when the storage refuses a write", () =>
  {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota exceeded") })
    try
    {
      render(<PromptDraftPane sessionId="s1" sendRefusal={null} onSend={vi.fn(() => null)} />)
      fireEvent.change(editor(), { target: { value: "answer" } })

      expect(editor().value).toBe("answer")
      expect(screen.getByRole("status").textContent).toBe("The draft is not saved on this computer: quota exceeded")
    }
    finally { setItem.mockRestore() }
  })
})
