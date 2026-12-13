import { useCallback, useEffect, useRef, useSyncExternalStore } from "react"
import { createPortal } from "react-dom"

import type { UnsavedEditsRegistry } from "./unsavedEditsRegistry"
import "./fileViewerEditor.css"

export function UnsavedChangesDialog(props: {
  registry: UnsavedEditsRegistry
}): React.JSX.Element | null
{
  const prompt = useSyncExternalStore(
    useCallback((listener) => props.registry.subscribePrompt(listener), [props.registry]),
    useCallback(() => props.registry.currentPrompt(), [props.registry]),
  )
  const cardRef = useRef<HTMLDivElement | null>(null)

  useEffect(() =>
  {
    if (prompt !== null) cardRef.current?.focus()
  }, [prompt?.title])

  if (prompt === null) return null

  return createPortal(
    <div
      className="file-viewer-unsaved-scrim"
      onMouseDown={(event) =>
      {
        if (event.target === event.currentTarget && !prompt.saving) prompt.choose("stay")
      }}
    >
      <div
        className="file-viewer-unsaved-card"
        role="dialog"
        aria-modal="true"
        aria-label="Unsaved changes"
        tabIndex={-1}
        ref={cardRef}
        onKeyDown={(event) =>
        {
          event.stopPropagation()
          if (event.key !== "Escape" || prompt.saving) return
          event.preventDefault()
          prompt.choose("stay")
        }}
      >
        <h2 className="file-viewer-unsaved-title">Unsaved changes</h2>
        <p className="file-viewer-unsaved-body">
          <strong>{prompt.title}</strong> has unsaved edits. Save your changes before leaving?
        </p>
        <div className="file-viewer-unsaved-actions">
          <button
            type="button"
            className="file-viewer-editor-save"
            disabled={prompt.saving}
            onClick={() => prompt.choose("save")}
          >
            {prompt.saving ? "Saving…" : "Save"}
          </button>
          <button
            type="button"
            className="file-viewer-unsaved-discard"
            disabled={prompt.saving}
            onClick={() => prompt.choose("discard")}
          >
            Discard
          </button>
          <button
            type="button"
            disabled={prompt.saving}
            onClick={() => prompt.choose("stay")}
          >
            Stay
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
