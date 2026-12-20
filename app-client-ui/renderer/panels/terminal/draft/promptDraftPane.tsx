import { useState } from "react"

import { ErrorText } from "../../../../shared/errorText"
import { FileViewerPrompts } from "../../../fileViewer/fileViewerPrompts"
import { PromptDraftBuffer } from "./promptDraftBuffer"

import "./promptDraftPane.css"

export class PromptDraftCaret
{
  /** Whether `element` (the focused one) is inside a prompt draft. */
  static within(element: Element | null): boolean
  {
    return (element?.closest(".prompt-draft") ?? null) !== null
  }
}

/**
 * One large editor for writing the next prompt beside the terminal, and `Send to prompt`, which
 * pastes the whole draft into the agent's prompt without Enter. The panel decides whether and how
 * it is pasted; the pane keeps the text and clears it only after an accepted paste.
 */
export function PromptDraftPane(props: {
  ref?: React.Ref<HTMLTextAreaElement>
  sessionId: string
  /** Why Send cannot paste now, or null. */
  sendRefusal: string | null
  /** Pastes the prompt; null when it was written, else the sentence to show. */
  onSend: (prompt: string) => string | null
}): React.JSX.Element
{
  const { sessionId, sendRefusal, onSend } = props
  const [text, setText] = useState(() => PromptDraftBuffer.read(sessionId))
  const [notice, setNotice] = useState<string | null>(null)
  const prompt = FileViewerPrompts.clean(text).trim()

  const keep = (value: string): void =>
  {
    setText(value)
    try
    {
      PromptDraftBuffer.write(sessionId, value)
      setNotice(null)
    }
    catch (error) { setNotice(`The draft is not saved on this computer: ${ErrorText.of(error)}`) }
  }
  const send = (): void =>
  {
    if (prompt === "" || sendRefusal !== null) return
    const refusal = onSend(prompt)
    if (refusal === null) keep("")
    else setNotice(refusal)
  }

  const lines = text === "" ? 0 : text.split("\n").length
  return (
    <div className="prompt-draft">
      <textarea
        ref={props.ref}
        className="prompt-draft__text"
        aria-label="Prompt draft"
        value={text}
        maxLength={PromptDraftBuffer.charactersMaxConst}
        spellCheck={false}
        placeholder="Write the next prompt here. Send to prompt pastes it into the agent's prompt without Enter."
        onChange={(event) => keep(event.target.value)}
        onKeyDown={(event) =>
        {
          if (event.key !== "Enter" || !event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return
          event.preventDefault()
          send()
        }}
      />
      <div className="prompt-draft__footer">
        <span className="prompt-draft__count">{`${lines} ${lines === 1 ? "line" : "lines"} · ${text.length} characters`}</span>
        {notice !== null && <span className="prompt-draft__notice" role="status">{notice}</span>}
        <button
          type="button"
          className="prompt-draft__send"
          disabled={prompt === "" || sendRefusal !== null}
          title={sendRefusal ?? "Paste the draft into the prompt without Enter, then clear it (Ctrl+Enter)"}
          onClick={send}
        >
          Send to prompt
        </button>
      </div>
    </div>
  )
}
