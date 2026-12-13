import { Fragment, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import type { RemoteConnectionsSnapshot } from "../../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import { SessionWorkspaceTargets, type SessionFilePorts } from "../../../shared/sessionWorkspace"
import { TerminalTargetCodec } from "../../../shared/terminalTarget"
import type { AppClientUiBridge } from "../../../shared/appClientUiIpc"
import { useHasDirtyEdits } from "../../fileViewer/unsavedEditsRegistry"
import type { SnapshotStore } from "../../ipc/snapshotStore"
import { SessionWorkspaceProviders } from "./sessionWorkspaceProviders"

export function SessionContentPanel(props: {
  params: Record<string, unknown>
  remote: SnapshotStore<RemoteConnectionsSnapshot>
  panelId?: string
  children: (files: SessionFilePorts, changes: AppClientUiBridge["fileChanges"] | null) => React.ReactNode
}): React.JSX.Element
{
  const target = SessionWorkspaceTargets.panel(props.params)
  const key = TerminalTargetCodec.key(target)
  const workspace = useMemo(() => SessionWorkspaceProviders.forTarget(target, props.remote), [key, props.remote])
  useEffect(() => workspace.start(), [workspace])
  const revision = useSyncExternalStore(useCallback((changed) => workspace.subscribe(changed), [workspace]), useCallback(() => workspace.contentRevision(), [workspace]))
  const hasDirty = useHasDirtyEdits({ panelId: props.panelId })
  const dirty = props.panelId !== undefined && hasDirty
  const held = useRef<{
    key: string
    revision: number
    files: SessionFilePorts | null
    changes: AppClientUiBridge["fileChanges"] | null
  }>({ key, revision, files: workspace.files, changes: workspace.changes })
  if (!dirty || held.current.key !== key)
    held.current = { key, revision, files: workspace.files, changes: workspace.changes }
  const effectiveRevision = dirty ? held.current.revision : revision
  const effectiveFiles = dirty ? held.current.files : workspace.files
  const effectiveChanges = dirty ? held.current.changes : workspace.changes
  return effectiveFiles
    ? <Fragment key={`${key}:${effectiveRevision}`}>{props.children(effectiveFiles, effectiveChanges)}</Fragment>
    : <p>This peer does not support source files.</p>
}
