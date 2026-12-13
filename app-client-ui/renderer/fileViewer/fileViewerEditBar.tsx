import type { FileViewerEditState } from "./fileViewerEdit"

export function FileViewerEditBar(props: {
  state: Exclude<FileViewerEditState, { kind: "viewing" }>
  dirty: boolean
  onSave: () => void
  onCancel: () => void
  onOverwrite: (currentVersion: string) => void
  onDiscardAndReload: () => void
  onKeepEditing: () => void
}): React.JSX.Element
{
  const saving = props.state.kind === "saving"
  return (
    <>
      <div className="file-viewer-editor-bar" role="toolbar" aria-label="Editor actions">
        <button
          type="button"
          className="file-viewer-editor-save"
          disabled={saving}
          title="Save changes (Ctrl+S)"
          onClick={props.onSave}
        >
          {saving ? "Saving…" : "Save"}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={props.onCancel}
        >
          Cancel
        </button>
        {props.dirty && <span className="file-viewer-editor-dirty">Unsaved changes</span>}
        {props.state.diskNote === "changed" && (
          <span className="file-viewer-editor-disk-note" role="status">Changed on disk</span>
        )}
        {props.state.diskNote === "deleted" && (
          <span className="file-viewer-editor-disk-note" role="status">Deleted on disk</span>
        )}
        {props.state.kind === "editing" && props.state.error && (
          <span className="file-viewer-error" role="alert">{props.state.error}</span>
        )}
      </div>
      {props.state.kind === "conflict" && (
        <div className="file-viewer-editor-conflict" role="alert">
          <span>
            {props.state.diskNote === "deleted"
              ? "The file was deleted on disk"
              : "The file changed on disk"}
          </span>
          {props.state.diskNote !== "deleted" && (
            <button
              type="button"
              className="file-viewer-editor-overwrite"
              onClick={() => props.onOverwrite(props.state.kind === "conflict" ? props.state.currentVersion : "")}
            >
              Overwrite
            </button>
          )}
          <button type="button" onClick={props.onDiscardAndReload}>Discard mine and reload</button>
          <button type="button" onClick={props.onKeepEditing}>Keep editing</button>
        </div>
      )}
    </>
  )
}
