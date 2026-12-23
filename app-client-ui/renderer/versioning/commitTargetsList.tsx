import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"

import type { FileChangeEntry, FileChangesWorkingTreeSnapshot } from "../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"
import type { CommitMessageSource } from "../../../lib-orchestrator/svn/svnCommitMessageCheck"
import { VersioningRevert } from "../../shared/versioningCommit"
import { FileChangesStatusMark } from "../fileViewer/fileChangesStatusMark"
import { FilePropertyChanges } from "../fileViewer/filePropertyChanges"
import { ContextMenu, type ContextMenuPosition } from "../widgets/contextMenu"

import { CommitTargets } from "../../shared/commitTargets"
import { CommitMessageProvenance } from "./commitMessageBox"

export interface CommitRepositoryMessageItem {
  root: string
  displayPath: string
  repositoryName: string
  source: CommitMessageSource
  messageAt?: number
  expectedPrefix: string
  value: string
  findings: readonly { id: string; text: string }[]
  disabled: boolean
  open: boolean
  onToggle: (open: boolean) => void
  onChange: (message: string) => void
  /** The commit actions of this repository's proposal, drawn under its message. */
  actions?: React.ReactNode
}

const normalizePath = (value: string): string => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
const firstLineOf = (value: string): string => value.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? ""
const changedByLabelOf = (actor: "helper" | "merger"): string =>
{
  switch (actor)
  {
    case "helper": return "changed by Fix with helper"
    case "merger": return "changed by merger"
    default: throw new Error(`Unknown review file actor: ${JSON.stringify(actor satisfies never)}`)
  }
}

class CommitTargetsListConst
{
  static readonly virtualizeThreshold = 100
  static readonly estimatedRowHeightPx = 22
  static readonly overscanRows = 20
  static readonly fallbackViewportPx = 600
}

function VirtualizedTargetRows(props: {
  entries: readonly FileChangeEntry[]
  scrollContainerRef: React.RefObject<HTMLDivElement | null>
  renderRow: (entry: FileChangeEntry, index: number) => React.JSX.Element
}): React.JSX.Element
{
  const listRef = useRef<HTMLDivElement>(null)
  const rowHeightRef = useRef(CommitTargetsListConst.estimatedRowHeightPx)
  const shouldVirtualize = props.entries.length > CommitTargetsListConst.virtualizeThreshold
  const [range, setRange] = useState<{ start: number; end: number }>(() => ({
    start: 0,
    end: Math.min(
      props.entries.length,
      Math.ceil(CommitTargetsListConst.fallbackViewportPx / CommitTargetsListConst.estimatedRowHeightPx) + CommitTargetsListConst.overscanRows * 2,
    ),
  }))

  const recompute = useCallback((): void =>
  {
    if (!shouldVirtualize) return
    const container = props.scrollContainerRef.current
    const list = listRef.current
    const firstRow = list?.querySelector<HTMLElement>(".commit-target")
    const measured = firstRow?.getBoundingClientRect().height ?? 0
    if (measured > 0) rowHeightRef.current = measured
    const rowHeight = rowHeightRef.current
    const viewportHeight = container !== null && container.clientHeight > 0
      ? container.clientHeight
      : CommitTargetsListConst.fallbackViewportPx
    let relativeTop = 0
    if (container !== null)
    {
      if (list !== null)
      {
        const offset = list.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
        relativeTop = Math.max(0, container.scrollTop - offset)
      }
      else relativeTop = container.scrollTop
    }
    const start = Math.max(0, Math.floor(relativeTop / rowHeight) - CommitTargetsListConst.overscanRows)
    const end = Math.min(props.entries.length, Math.ceil((relativeTop + viewportHeight) / rowHeight) + CommitTargetsListConst.overscanRows)
    setRange((previous) => previous.start === start && previous.end === end ? previous : { start, end })
  }, [props.entries.length, props.scrollContainerRef, shouldVirtualize])

  useEffect(() =>
  {
    if (!shouldVirtualize) return
    recompute()
    const container = props.scrollContainerRef.current
    if (container === null) return
    const onScroll = (): void => recompute()
    container.addEventListener("scroll", onScroll, { passive: true })
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== "undefined")
    {
      observer = new ResizeObserver(() => recompute())
      observer.observe(container)
    }
    return () =>
    {
      container.removeEventListener("scroll", onScroll)
      observer?.disconnect()
    }
  }, [props.scrollContainerRef, recompute, shouldVirtualize])

  if (!shouldVirtualize) return <>{props.entries.map((entry, index) => props.renderRow(entry, index))}</>
  const start = Math.min(range.start, props.entries.length)
  const end = Math.min(Math.max(range.end, start), props.entries.length)
  const rowHeight = rowHeightRef.current
  const topHeight = start * rowHeight
  const bottomHeight = (props.entries.length - end) * rowHeight
  return <div ref={listRef}>
    {topHeight > 0 && <div className="commit-target-spacer" style={{ height: topHeight }} aria-hidden="true" />}
    {props.entries.slice(start, end).map((entry, offset) => props.renderRow(entry, start + offset))}
    {bottomHeight > 0 && <div className="commit-target-spacer" style={{ height: bottomHeight }} aria-hidden="true" />}
  </div>
}

export const CommitTargetsList = memo(function CommitTargetsList(props: {
  snapshot: FileChangesWorkingTreeSnapshot
  checked: ReadonlySet<string>
  disabled: boolean
  scopeRoot?: string
  scopeTooltip?: string
  onChange: (ids: ReadonlySet<string>) => void
  onOpen: (entry: FileChangeEntry) => void
  onMenuOpen: () => void
  onOpenExternal: ((entry: FileChangeEntry) => void) | null
  onRevert: (entry: FileChangeEntry) => void
  onOpenSeparately: (scopeRoot: string) => void
  separateMessages?: boolean
  repositoryMessages?: readonly CommitRepositoryMessageItem[]
  /** The selection is the verified change set: rows show it and take no click; no bulk or group toggle, no Commit separately. */
  selectionLocked?: boolean
  /** Attribution of worktree-relative `/` paths touched by a Finish helper or conflict merger (WS-CHK-06, V12). */
  changedBy?: Readonly<Record<string, "helper" | "merger">>
}): React.JSX.Element
{
  const element = useRef<HTMLDivElement>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ path: string; position: ContextMenuPosition } | null>(null)
  const [propertiesPath, setPropertiesPath] = useState<string | null>(null)
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({})
  const externalOf = useMemo(() => CommitTargets.externalRootMap(props.snapshot.externalRoots), [props.snapshot.externalRoots])
  const entries = useMemo(() => [...props.snapshot.entries].sort((left, right) => CommitTargets.byPath(left, right)), [props.snapshot.entries])
  const conventions = useMemo(() => FileChangesStatusMark.ofSource(props.snapshot.source.selected), [props.snapshot.source.selected])
  const mainEntries = useMemo(() => entries.filter((entry) => !externalOf.has(entry.fileId)), [entries, externalOf])
  const entryByPath = useMemo(() => new Map(entries.map((entry) => [entry.path, entry])), [entries])
  const changedByLookup = useMemo(() =>
  {
    if (props.changedBy === undefined) return null
    const map = new Map<string, "helper" | "merger">()
    for (const [key, value] of Object.entries(props.changedBy))
      map.set(normalizePath(key), value)
    return map
  }, [props.changedBy])
  const normalizedScopeRoot = useMemo(() => props.scopeRoot === undefined ? null : normalizePath(props.scopeRoot), [props.scopeRoot])
  const changedByOf = (entry: FileChangeEntry): "helper" | "merger" | undefined =>
  {
    if (changedByLookup === null) return undefined
    const direct = changedByLookup.get(normalizePath(entry.displayPath || "."))
    if (direct !== undefined) return direct
    if (normalizedScopeRoot !== null)
    {
      const normalized = normalizePath(entry.path)
      if (normalized.startsWith(`${normalizedScopeRoot}/`))
        return changedByLookup.get(normalized.slice(normalizedScopeRoot.length + 1))
    }
    return undefined
  }
  const targetsIndex = useMemo(() => CommitTargets.index(entries), [entries])
  const requiredParents = useMemo(() => targetsIndex.requiredParents(props.checked), [targetsIndex, props.checked])
  const movedSources = useMemo(() => targetsIndex.movedSources(props.checked), [targetsIndex, props.checked])
  const menuEntry = menu === null ? undefined : entryByPath.get(menu.path)
  const propertiesCandidate = propertiesPath === null ? undefined : entryByPath.get(propertiesPath)
  const propertiesEntry = propertiesCandidate?.properties !== undefined ? propertiesCandidate : undefined
  const activePath = selectedPath !== null && entryByPath.has(selectedPath) ? selectedPath : mainEntries[0]?.path ?? entries[0]?.path
  const change = (entry: FileChangeEntry, checked: boolean): void =>
  {
    const next = new Set(props.checked)
    if (checked) next.add(entry.fileId)
    else next.delete(entry.fileId)
    props.onChange(next)
  }
  const open = (entry: FileChangeEntry): void =>
  {
    if (!props.disabled && entry.nodeKind === "file") props.onOpen(entry)
  }
  // The scope directory's own row, a property change of the folder under review, has no relative path.
  const nameOf = (entry: FileChangeEntry): string => entry.displayPath === "" ? "." : `${entry.displayPath}${entry.nodeKind === "directory" ? "/" : ""}`
  const row = (entry: FileChangeEntry, index: number): React.JSX.Element =>
  {
    const name = nameOf(entry)
    const changedBy = changedByOf(entry)
    const requiredParent = requiredParents.has(entry.fileId)
    const movedTo = movedSources.get(entry.fileId)
    const moveSource = targetsIndex.moveSource(entry)
    const bringsSource = moveSource !== null && movedSources.get(moveSource.fileId) === entry
    const carrier = targetsIndex.carrier(entry)
    const removedBy = targetsIndex.removedBy(entry)
    const hint = entry.carriedItems !== undefined ? `Copied whole: its ${entry.carriedItems} items commit with this directory and are not listed`
      : movedTo !== undefined ? `Deleted with its move to ${nameOf(movedTo)}: SVN commits a move only with both sides`
      : requiredParent ? "Required parent directory"
      : bringsSource ? `Commits with the deletion of ${nameOf(moveSource)}: SVN commits a move only with both sides`
      : carrier !== null ? `Commits with ${carrier.displayPath}/, which was copied whole`
      : removedBy !== null ? `Stays on disk unversioned: this commit deletes ${removedBy.displayPath}/`
      : entry.status === "untracked" && entry.nodeKind === "directory" ? "Adds this directory only; select its files individually"
      : entry.status === "modified" && entry.nodeKind === "directory" ? "Commits directory properties only; select its files individually" : null
    return <div key={entry.path} role="row" aria-rowindex={index + 1} aria-selected={entry.path === selectedPath}
      className="commit-target" tabIndex={entry.path === activePath ? 0 : -1}
      title={entry.path} onFocus={() => setSelectedPath(entry.path)}
      onClick={(event) => { setSelectedPath(entry.path); if (!(event.target instanceof HTMLInputElement)) event.currentTarget.focus() }}
      onDoubleClick={(event) =>
      {
        if (event.target instanceof HTMLInputElement) return
        // A directory has no content diff, so its properties are what there is to show.
        if (entry.nodeKind !== "file" && entry.properties !== undefined) setPropertiesPath(entry.path)
        else open(entry)
      }}
      onContextMenu={(event) =>
      {
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.focus()
        setSelectedPath(entry.path)
        props.onMenuOpen()
        setMenu({ path: entry.path, position: { x: event.clientX, y: event.clientY } })
      }}
      onKeyDown={(event) =>
      {
        if (event.target !== event.currentTarget) return
        if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End")
        {
          event.preventDefault()
          event.stopPropagation()
          const rows = [...(element.current?.querySelectorAll<HTMLElement>(".commit-target") ?? [])]
          const currentIndex = rows.indexOf(event.currentTarget)
          const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
            : Math.max(0, Math.min(rows.length - 1, currentIndex + (event.key === "ArrowDown" ? 1 : -1)))
          rows[next]?.focus()
        }
        else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
        {
          event.preventDefault()
          event.stopPropagation()
          const box = event.currentTarget.getBoundingClientRect()
          props.onMenuOpen()
          setMenu({ path: entry.path, position: { x: box.left, y: box.bottom } })
        }
      }}>
      <span role="gridcell"><input type="checkbox" aria-label={`Include ${entry.displayPath || "."}`}
        checked={requiredParent || movedTo !== undefined || props.checked.has(carrier?.fileId ?? entry.fileId)}
        disabled={props.disabled || props.selectionLocked === true || CommitTargets.blocked(entry) || requiredParent || movedTo !== undefined || carrier !== null || removedBy !== null}
        onChange={(event) => change(entry, event.target.checked)} /></span>
      <span role="gridcell" className={`file-tools-status file-tools-status--${entry.status}`} title={entry.status} aria-label={entry.status}>{FileChangesStatusMark.of(entry.status, conventions)}</span>
      <span role="gridcell" className={`commit-target-path commit-target-path--${entry.status}`}>{name}
        {entry.origin === "setup" && <span className="commit-target-previous"> (setup)</span>}
        {changedBy !== undefined && <span className="commit-target-previous" data-wt-changed-by={changedBy}> ({changedByLabelOf(changedBy)})</span>}
        {entry.carriedItems !== undefined && <span className="commit-target-previous"> ({entry.carriedItems} items)</span>}
        {entry.previousDisplayPath !== null && <span className="commit-target-previous"> ({entry.status === "renamed" ? "from" : "moved from"} {entry.previousDisplayPath})</span>}
        {entry.properties !== undefined && <span className="commit-target-previous" title="Properties changed" aria-label="Properties changed"> (properties)</span>}
        {hint !== null && <span className="commit-target-hint" title={hint} aria-label={hint}>ⓘ</span>}
      </span>
    </div>
  }
  const eligible = useMemo(() => CommitTargets.eligible(props.snapshot), [props.snapshot])
  const eligibleIds = useMemo(() => new Set(eligible.map((entry) => entry.fileId)), [eligible])
  const allChecked = useMemo(() => eligible.length > 0 && eligible.every((entry) => props.checked.has(entry.fileId)), [eligible, props.checked])
  const someChecked = useMemo(() => eligible.some((entry) => props.checked.has(entry.fileId)), [eligible, props.checked])
  const selectedTotal = useMemo(() => entries.reduce((count, entry) => count + (props.checked.has(entry.fileId) || requiredParents.has(entry.fileId) || movedSources.has(entry.fileId) ? 1 : 0), 0), [entries, props.checked, requiredParents, movedSources])
  const selectAll = (): void => props.onChange(new Set(eligible.map((entry) => entry.fileId)))
  const selectNone = (): void => props.onChange(new Set())

  interface RenderGroup {
    key: string
    displayPath: string
    rootPath?: string
    isExternal: boolean
    externalFileIdSet?: ReadonlySet<string>
    entries: FileChangeEntry[]
    repoMessage?: CommitRepositoryMessageItem
  }

  const groups = useMemo((): RenderGroup[] =>
  {
    const remainingMessages = [...(props.repositoryMessages ?? [])]
    const takeMessage = (rootPath: string | undefined, displayPath: string): CommitRepositoryMessageItem | undefined =>
    {
      const normalizedRoot = rootPath === undefined ? null : normalizePath(rootPath)
      const normalizedDisplay = normalizePath(displayPath)
      const index = remainingMessages.findIndex((item) =>
        (normalizedRoot !== null && normalizePath(item.root) === normalizedRoot)
        || normalizePath(item.displayPath) === normalizedDisplay)
      return index === -1 ? undefined : remainingMessages.splice(index, 1)[0]
    }
    const byExternalRoot = new Map<FileChangesWorkingTreeSnapshot["externalRoots"][number], FileChangeEntry[]>()
    for (const entry of entries)
    {
      const root = externalOf.get(entry.fileId)
      if (root === undefined) continue
      const list = byExternalRoot.get(root)
      if (list === undefined) byExternalRoot.set(root, [entry])
      else list.push(entry)
    }
    const built: RenderGroup[] = []
    const mainMessage = takeMessage(props.scopeRoot, "")
    if (mainEntries.length > 0 || mainMessage !== undefined || props.snapshot.externalRoots.length === 0)
    {
      built.push({
        key: "main",
        displayPath: "",
        rootPath: props.scopeRoot,
        isExternal: false,
        entries: mainEntries,
        repoMessage: mainMessage,
      })
    }
    for (const root of [...props.snapshot.externalRoots].sort((left, right) => CommitTargets.byPath(left, right)))
    {
      const changes = byExternalRoot.get(root) ?? []
      const repoMessage = takeMessage(root.path, root.displayPath)
      if (changes.length === 0 && repoMessage === undefined) continue
      built.push({
        key: `ext:${root.path}`,
        displayPath: root.displayPath,
        rootPath: root.path,
        isExternal: true,
        externalFileIdSet: new Set(root.fileIds),
        entries: changes,
        repoMessage,
      })
    }
    for (const extra of [...remainingMessages].sort((left, right) => CommitTargets.byPath(left, right)))
    {
      built.push({
        key: `repo:${extra.root}`,
        displayPath: extra.displayPath,
        rootPath: extra.root,
        isExternal: extra.displayPath !== "",
        entries: [],
        repoMessage: extra,
      })
    }
    built.sort((left, right) => CommitTargets.byPath(left, right))
    return built
  }, [entries, externalOf, mainEntries, props.repositoryMessages, props.scopeRoot, props.snapshot.externalRoots])

  const groupedView = groups.length > 1 || groups.some((group) => group.isExternal || group.repoMessage !== undefined)
  const hasExternals = externalOf.size > 0 || (props.repositoryMessages?.length ?? 0) > 1
  const groupCount = props.repositoryMessages?.length ?? groups.length
  const groupNote = `${props.separateMessages ? "Each repository has its own message." : "One message for all selected groups."} Each group is committed separately.`

  const toggleGroupSelection = (group: RenderGroup, check: boolean): void =>
  {
    const groupEligible = group.entries.filter((entry) => eligibleIds.has(entry.fileId))
    const next = new Set(props.checked)
    for (const entry of groupEligible)
    {
      if (check) next.add(entry.fileId)
      else next.delete(entry.fileId)
    }
    props.onChange(next)
  }

  return <div className="commit-targets">
    <div className="commit-selection">
      {props.selectionLocked !== true && <>
        {groupedView && <input type="checkbox" aria-label="Include all" checked={allChecked}
          ref={(input) => { if (input) input.indeterminate = someChecked && !allChecked }}
          disabled={props.disabled || eligible.length === 0}
          onChange={() => allChecked ? selectNone() : selectAll()} />}
        <button type="button" disabled={props.disabled} onClick={selectAll}>Select all</button>
        <button type="button" disabled={props.disabled} onClick={selectNone}>Select none</button>
      </>}
      <span className="commit-selection-count">{selectedTotal} selected</span>
      {props.selectionLocked === true && <span className="commit-selection-locked">Whole tested set (locked)</span>}
      {props.scopeRoot !== undefined && <span className="commit-scope" title={props.scopeTooltip ?? props.scopeRoot}>{props.scopeRoot}</span>}
      {hasExternals && <span className="commit-groups-note" title={groupNote}>
        {props.separateMessages ? `${groupCount} ${groupCount === 1 ? "repository" : "repositories"} · separate commits` : "One message · separate commits"}
      </span>}
    </div>
    {groupedView ? <div className="commit-groups" ref={element} role="grid" aria-label="Commit files" aria-rowcount={entries.length}>
      {groups.map((group) =>
      {
        const groupEligible = group.entries.filter((entry) => eligibleIds.has(entry.fileId))
        const groupAllChecked = groupEligible.length > 0 && groupEligible.every((entry) => props.checked.has(entry.fileId))
        const groupSomeChecked = groupEligible.some((entry) => props.checked.has(entry.fileId))
        const groupSelected = group.entries.reduce((count, entry) => count + (props.checked.has(entry.fileId) || requiredParents.has(entry.fileId) || movedSources.has(entry.fileId) ? 1 : 0), 0)
        const filesCollapsed = collapsedFiles[group.key] === true
        const repo = group.repoMessage
        const mount = group.displayPath || "."
        const mountLabel = group.displayPath === "" ? "Project files (.)" : `External: ${group.displayPath}`
        const preview = repo === undefined ? "" : firstLineOf(repo.value)
        return <div key={group.key} role="rowgroup" className={`commit-group${group.isExternal ? " commit-external" : ""}${repo !== undefined ? " session-actions__repository" : ""}`}>
          <div className="commit-group-header">
            {props.selectionLocked !== true && group.entries.length > 0 && <input type="checkbox" aria-label={`Include all in ${repo?.repositoryName ?? mountLabel}`}
              checked={groupAllChecked}
              ref={(input) => { if (input) input.indeterminate = groupSomeChecked && !groupAllChecked }}
              disabled={props.disabled || groupEligible.length === 0}
              onChange={() => toggleGroupSelection(group, !groupAllChecked)} />}
            {repo !== undefined ? <>
              <strong className="commit-group-name">{repo.repositoryName}</strong>
              <span className="commit-group-mount" title={repo.root}>{mountLabel}</span>
            </> : <strong className="commit-group-name">{mountLabel}</strong>}
            {group.entries.length > 0 && <span className="commit-group-count">{groupSelected} / {group.entries.length} selected</span>}
            {props.selectionLocked !== true && group.isExternal && !props.separateMessages && group.rootPath !== undefined && group.externalFileIdSet !== undefined && <button type="button"
              disabled={props.disabled} title="Move this group to a separate tab for a different commit message"
              onClick={() =>
              {
                props.onChange(new Set([...props.checked].filter((id) => !group.externalFileIdSet!.has(id))))
                props.onOpenSeparately(group.rootPath!)
              }}>Commit separately</button>}
            {group.entries.length > 0 && <button type="button" className="commit-group-files-toggle" aria-expanded={!filesCollapsed}
              onClick={() => setCollapsedFiles((held) => ({ ...held, [group.key]: !filesCollapsed }))}>
              {filesCollapsed ? `▸ Files (${group.entries.length})` : "▾ Files"}
            </button>}
          </div>
          {repo !== undefined && <>
            <details className="commit-group-message" open={repo.open}
              onToggle={(event) =>
              {
                const next = event.currentTarget.open
                repo.onToggle(next)
              }}>
              <summary className="commit-group-message-summary">
                {repo.open ? <span className="commit-group-message-title">Commit message</span>
                  : <span className="commit-group-message-preview" title={repo.value}>{preview || `${repo.expectedPrefix} (empty)`}</span>}
                <span className="commit-group-message-source" data-message-source={repo.source}>
                  {CommitMessageProvenance.labelOf(repo.source, repo.messageAt)}</span>
                <span className="commit-group-message-action">{repo.open ? "Hide" : "Edit"}</span>
              </summary>
              <div className="commit-group-message-body">
                <textarea aria-label={`Commit message ${repo.repositoryName} (${mount})`} disabled={repo.disabled}
                  value={repo.value} placeholder={`${repo.expectedPrefix} Describe the change`}
                  onChange={(event) => repo.onChange(event.target.value)} />
              </div>
            </details>
            {repo.findings.map((finding) => <p key={finding.id} className="commit-warning commit-group-finding" role="status">{finding.text}</p>)}
            {repo.actions}
          </>}
          {!filesCollapsed && group.entries.length > 0 && <div className="commit-group-files">
            <VirtualizedTargetRows entries={group.entries} scrollContainerRef={element} renderRow={row} />
          </div>}
        </div>
      })}
    </div> : <div className="commit-files" ref={element} role="grid" aria-label="Commit files" aria-rowcount={mainEntries.length}>
      <div role="row" className="commit-files-heading"><span role="columnheader" aria-label="Include">
        {props.selectionLocked !== true && <input type="checkbox" aria-label="Include all" checked={allChecked}
          ref={(input) => { if (input) input.indeterminate = someChecked && !allChecked }}
          disabled={props.disabled || eligible.length === 0}
          onChange={() => allChecked ? selectNone() : selectAll()} />}</span><span role="columnheader" aria-label="Status" /><span role="columnheader">Path</span></div>
      <div role="rowgroup"><VirtualizedTargetRows entries={mainEntries} scrollContainerRef={element} renderRow={row} /></div>
    </div>}
    {propertiesEntry?.properties !== undefined && <FilePropertyChanges properties={propertiesEntry.properties}
      label={`Property changes of ${nameOf(propertiesEntry)}`} onClose={() => setPropertiesPath(null)} />}
    {menu !== null && menuEntry !== undefined && <ContextMenu position={menu.position} ariaLabel={`Actions for ${menuEntry.displayPath}`}
      items={[
        { key: "diff", label: "Show diff", disabled: props.disabled || menuEntry.nodeKind !== "file", onSelect: () => open(menuEntry) },
        ...(props.onOpenExternal === null ? [] : [{ key: "external-diff", label: "Show external diff",
          disabled: props.disabled || menuEntry.nodeKind !== "file", onSelect: () => props.onOpenExternal?.(menuEntry) }]),
        { key: "properties", label: "Show property changes", disabled: menuEntry.properties === undefined, onSelect: () => setPropertiesPath(menuEntry.path) },
        { kind: "separator", key: "changes" },
        { key: "revert", label: "Revert…", disabled: props.disabled || externalOf.has(menuEntry.fileId) || !VersioningRevert.allows(menuEntry), onSelect: () => props.onRevert(menuEntry) },
      ]}
      onClose={() => setMenu(null)} />}
  </div>
})
