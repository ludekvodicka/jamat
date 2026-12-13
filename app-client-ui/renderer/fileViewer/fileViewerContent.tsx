import type { SessionFilePorts } from "../../shared/sessionWorkspace"
import { MarkdownTaskLines } from "../../../lib-orchestrator/fileViewer/markdownTaskLines"
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"

import type { FileDiffResult } from "../../../lib-orchestrator/fileChangesManager/fileChangesManagerApi.types"
import type {
  FileViewerDocument,
  FileViewerDocumentSource,
  FileViewerLocation,
  FileViewerTextResult,
  FileViewerViewMode,
} from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import {
  MdExtRenderer,
  MdExtSecurity,
  useHighlightedHtml,
  type MdExtFileText,
  type MdExtInteraction,
} from "../../../mdext-renderer/renderer"
import { FileViewerProtocolUrl } from "../../shared/fileViewerProtocol"
import { ErrorText } from "../../shared/errorText"
import { FileDiffView } from "./fileDiffView"
import { FilePropertyChanges } from "./filePropertyChanges"
import { FileHexView } from "./fileHexView"
import { FileHtmlView } from "./fileHtmlView"
import { FileViewerPath } from "./fileViewerPath"
import { FileImageSurface } from "./fileImageSurface"
import { FileViewerPrompts } from "./fileViewerPrompts"
import { FileViewerChecklistStrip } from "./fileViewerChecklistStrip"
import { useFileViewerEdit, type FileViewerDiskNote } from "./fileViewerEdit"
import { FileViewerEditBar } from "./fileViewerEditBar"
import { useUnsavedEditsRegistry } from "./unsavedEditsRegistry"
import type { PromptInsertMode, PromptInsertTarget } from "../shell/terminalInputRegistry"

const FileViewerEditorLazy = lazy(() => import("./fileViewerEditor"))

/** Why there is no diff yet, in the three ways that are not the same thing. */
export interface FileViewerBaselineState {
  /** The change list refused; there is nothing to choose from and this says why. */
  error: string | null
  loading: boolean
  /** Whether a baseline has been picked at all. */
  chosen: boolean
}

export function FileViewerContent(props: {
  ports: SessionFilePorts["viewer"]
  document: FileViewerDocument
  mode: FileViewerViewMode
  text: FileViewerTextResult | null
  textReady?: boolean
  diff: FileDiffResult | null
  baselines: FileViewerBaselineState
  wrapLines?: boolean
  location?: FileViewerLocation
  onOpenSource: (source: FileViewerDocumentSource) => void
  onReload?: () => void
  insertPrompt?: PromptInsertTarget
  /**
   * Where the checklist's send button goes: the viewer's toolbar. Null while that toolbar is not
   * mounted yet; absent where the content stands alone, which draws it above the document instead.
   */
  toolbarSlot?: HTMLElement | null
  panelId?: string
  diskNote?: FileViewerDiskNote
  editDisabledReason?: string
  onEditingChange?: (editing: boolean) => void
  onSaved?: (text: string, contentVersion: string, size: number, activeLine?: number) => void
}): React.JSX.Element
{
  const [exportError, setExportError] = useState<string | null>(null)
  const [promptError, setPromptError] = useState<string | null>(null)
  const [scriptsAllowedKey, setScriptsAllowedKey] = useState<string | null>(null)
  const allowHtmlScripts = scriptsAllowedKey === props.document.documentKey
  const setAllowHtmlScripts = useCallback((allow: boolean): void =>
  {
    setScriptsAllowedKey(allow ? props.document.documentKey : null)
  }, [props.document.documentKey])
  const unsavedEdits = useUnsavedEditsRegistry()
  const editDisabledReason = props.editDisabledReason
    ?? props.ports.saveDisabledReason
    ?? (props.ports.saveLimitBytes !== undefined
      && props.document.size !== null
      && props.document.size > props.ports.saveLimitBytes
      ? `File exceeds the ${Math.round(props.ports.saveLimitBytes / 1024)} KiB edit limit`
      : undefined)
  const edit = useFileViewerEdit({
    document: props.document,
    mode: props.mode,
    text: props.text,
    textReady: props.textReady !== false,
    ports: props.ports,
    panelId: props.panelId,
    unsavedEdits,
    diskNote: props.diskNote,
    editDisabledReason,
    onEditingChange: props.onEditingChange,
    onReload: props.onReload,
    onSaved: props.onSaved,
  })
  const tasks = useFileViewerTasks(props.document, edit.text, props.ports, props.onReload, props.textReady !== false)
  const insertPrompt = props.insertPrompt
  const currentInsert = useRef(insertPrompt)
  useLayoutEffect(() => { currentInsert.current = insertPrompt }, [insertPrompt])
  const sessionId = props.document.source.sessionId
  const insert = useCallback((text: string, mode: PromptInsertMode): void =>
  {
    if (!currentInsert.current) return
    const answer = currentInsert.current(text, mode)
    setPromptError(answer.ok ? null : FileViewerPrompts.refusal(sessionId, answer.reason))
  }, [sessionId])
  useEffect(() => setPromptError(null), [props.document.documentId])
  const source = tasks.text?.ok && tasks.text.kind === "text" ? tasks.text.text : null
  const askAbout = useMemo(() => insertPrompt && source !== null ? (line: number): void =>
  {
    const item = MarkdownTaskLines.parse(source).find((item) => item.line === line)
    if (item) insert(FileViewerPrompts.askItem(props.document.path, item), "insert")
  } : undefined, [insertPrompt, insert, source, props.document.path])
  const interaction = useMemo(() => tasks.interaction ? { ...tasks.interaction, askAbout } : undefined, [tasks.interaction, askAbout])
  const onAskSelection = insertPrompt && props.textReady !== false && props.mode === "rendered"
    && props.document.kind.kind === "markdown" && source !== null
    ? (line: number, selection: string): void => insert(FileViewerPrompts.askSelection(
      props.document.path, line, MarkdownTaskLines.headingAt(source, line), selection), "insert")
    : undefined
  const items = useMemo(() => source === null ? [] : MarkdownTaskLines.parse(source), [source])
  const sendResults = (mode: PromptInsertMode): void =>
  {
    void tasks.settled().then((confirmedText) =>
    {
      if (confirmedText !== null)
        insert(FileViewerPrompts.results(props.document.path, MarkdownTaskLines.parse(confirmedText)), mode)
    })
  }
  const checklist = props.mode === "rendered" && tasks.interaction && items.length > 0 ? <FileViewerChecklistStrip
    done={items.filter((item) => item.checked).length} total={items.length}
    onSend={insertPrompt && props.textReady !== false ? sendResults : undefined}
    unavailable={!insertPrompt ? FileViewerPrompts.unavailable(sessionId)
      : props.textReady === false ? "Waiting for the current document to load." : undefined} /> : null
  const htmlScriptsToggle = props.mode === "rendered" && props.document.kind.kind === "html" && source !== null ? (
    <button
      type="button"
      className="file-viewer-html-scripts"
      aria-pressed={allowHtmlScripts}
      title={allowHtmlScripts
        ? "Inline scripts are running in a sandboxed offline frame; press to disable scripts"
        : "Run inline scripts in a sandboxed offline frame with no network or app access"}
      onClick={() => setAllowHtmlScripts(!allowHtmlScripts)}
    >
      Allow scripts
    </button>
  ) : null
  const editButton = edit.state.kind === "viewing" && edit.availability.kind !== "hidden" ? (
    <button
      type="button"
      className="file-viewer-edit-button"
      disabled={edit.availability.kind === "disabled"}
      title={edit.availability.kind === "disabled" ? edit.availability.reason : "Edit this file"}
      onClick={edit.start}
    >
      Edit
    </button>
  ) : null
  if (edit.state.kind !== "viewing")
  {
    const editState = edit.state
    return (
      <div className="file-viewer-editor-surface">
        <FileViewerEditBar
          state={editState}
          dirty={edit.dirty}
          onSave={() => { void edit.save() }}
          onCancel={() => { void edit.cancel() }}
          onOverwrite={(currentVersion) => { void edit.overwrite(currentVersion) }}
          onDiscardAndReload={edit.discardAndReload}
          onKeepEditing={edit.keepEditing}
        />
        <Suspense fallback={<p className="file-viewer-note">Loading editor...</p>}>
          <FileViewerEditorLazy
            initialText={editState.initial}
            language={FileViewerText.language(props.document)}
            fileName={props.document.name}
            wrapLines={props.wrapLines}
            readOnly={editState.kind === "saving"}
            onChange={edit.change}
            onSave={() => { void edit.save() }}
            onActiveLineChange={edit.setActiveLine}
          />
        </Suspense>
      </div>
    )
  }
  let content: React.JSX.Element
  if (props.mode === "hex") content = <FileHexView ports={props.ports} documentId={props.document.documentId} />
  else if (props.mode === "preview") content = <FileMediaPreview ports={props.ports} document={props.document} />
  else if (props.mode === "diff")
    content = (
      <FileDiffContent
        document={props.document}
        text={tasks.text}
        diff={props.diff}
        baselines={props.baselines}
        wrapLines={props.wrapLines}
      />
    )
  else if (props.mode === "raw")
    content = <FileRawContent result={tasks.text} location={props.location} />
  else if (props.mode === "rendered")
    content = (
      <FileRenderedContent ports={props.ports}
        document={props.document}
        result={tasks.text}
        interaction={interaction}
        location={props.location}
        onOpenSource={props.onOpenSource}
        allowHtmlScripts={allowHtmlScripts}
        onAllowHtmlScriptsChange={setAllowHtmlScripts}
      />
    )
  else throw new Error(`Unknown file viewer mode: ${JSON.stringify(props.mode)}`)
  // Always wrapped: the first saved scroll offset clears the location, and a wrapper that came and
  // went with it would unmount the whole document under the reader.
  const displayed = <FileViewerLineReveal location={props.location}>{content}</FileViewerLineReveal>
  return <>{props.ports.exportFile && <button type="button" onClick={() =>
  {
    void props.ports.exportFile!(props.document.documentId, props.document.name).then((answer) => setExportError(answer.ok ? null : answer.error))
  }}>Save copy…</button>}{exportError && <p role="alert">{exportError}</p>}
    {tasks.error && <p className="file-viewer-error" role="alert">{tasks.error}</p>}
    {promptError && <p className="file-viewer-error" role="alert">{promptError}</p>}
    {checklist && (props.toolbarSlot === undefined ? checklist : props.toolbarSlot && createPortal(checklist, props.toolbarSlot))}
    {editButton && (props.toolbarSlot === undefined ? editButton : props.toolbarSlot && createPortal(editButton, props.toolbarSlot))}
    {htmlScriptsToggle && (props.toolbarSlot === undefined ? htmlScriptsToggle : props.toolbarSlot && createPortal(htmlScriptsToggle, props.toolbarSlot))}
    <FileImageSurface key={props.document.documentId} name={props.document.name} onAskSelection={onAskSelection}>
      {displayed}
    </FileImageSurface></>
}

function useFileViewerTasks(
  document: FileViewerDocument,
  result: FileViewerTextResult | null,
  ports: SessionFilePorts["viewer"],
  reload: (() => void) | undefined,
  textReady: boolean,
): { text: FileViewerTextResult | null; interaction?: MdExtInteraction; error: string | null; settled: () => Promise<string | null> }
{
  const [confirmed, setConfirmed] = useState<{ documentId: string; base: typeof result; value: FileViewerTextResult } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  const pending = useRef<Promise<string | null> | null>(null)
  const ready = useRef(textReady)
  const text = confirmed?.documentId === document.documentId && confirmed.base === result ? confirmed.value : result
  useLayoutEffect(() => { ready.current = textReady }, [textReady])
  useLayoutEffect(() =>
  {
    generation.current++
    pending.current = null
    setBusy(false)
    setError(null)
    return () => { generation.current++ }
  }, [document.documentId, result, ports])
  const toggleTask = useCallback((line: number, checked: boolean): void =>
  {
    if (!textReady || pending.current || !ports.toggleTask || !text?.ok || text.kind !== "text") return
    const current = generation.current
    const source = text.text
    setBusy(true)
    setError(null)
    pending.current = ports.toggleTask({ documentId: document.documentId, line, checked, contentVersion: text.contentVersion })
      .then((answer) =>
      {
        if (current !== generation.current) return null
        if (!answer.ok) setError(answer.error)
        else if (!answer.value.ok)
        {
          if (answer.value.code === "document-changed")
          {
            reload?.()
            return null
          }
          else setError(answer.value.detail)
        }
        else
        {
          const changed = MarkdownTaskLines.flip(source, line, checked)
          if (changed !== null)
            setConfirmed({ documentId: document.documentId, base: result,
              value: { ok: true, kind: "text", text: changed, contentVersion: answer.value.value.contentVersion } })
          return changed
        }
        return source
      }).catch((reason: unknown) =>
      {
        if (current === generation.current) setError(ErrorText.of(reason))
        return null
      }).finally(() =>
      {
        if (current !== generation.current) return
        pending.current = null
        setBusy(false)
      })
  }, [document.documentId, ports, reload, result, text, textReady])
  const allowed = document.kind.kind === "markdown" && document.source.kind !== "scriptLog"
    && ports.toggleTask !== undefined && text?.ok && text.kind === "text" && MarkdownTaskLines.interactive(text.text)
  const interaction = useMemo(() => allowed ? { enabled: textReady && !busy, toggleTask } : undefined, [allowed, busy, toggleTask, textReady])
  const settled = async (): Promise<string | null> =>
  {
    const current = generation.current
    const value = await (pending.current ?? (text?.ok && text.kind === "text" ? text.text : null))
    return current === generation.current && ready.current ? value : null
  }
  return { text, interaction, error, settled }
}

function FileRenderedContent(props: {
  ports: SessionFilePorts["viewer"]
  document: FileViewerDocument
  result: FileViewerTextResult | null
  location?: FileViewerLocation
  onOpenSource: (source: FileViewerDocumentSource) => void
  interaction?: MdExtInteraction
  allowHtmlScripts: boolean
  onAllowHtmlScriptsChange: (allow: boolean) => void
}): React.JSX.Element
{
  /*
   * Both of these are memoised, and above the early return, because react-markdown takes the
   * `components` object as the element TYPE of every node it draws. A new identity there is not a
   * re-render, it is an unmount and a fresh mount of the whole document: every diagram runs its
   * engine again, every code fence loses its highlighting, and every image asks for a new resource
   * grant out of a store that holds 512 and is shared by every window - so a handful of renders
   * evicted grants a video in another window was still streaming from.
   *
   * The renders are not rare. Dragging the sidebar splitter commits one per pointer move.
   */
  const documentId = props.document.documentId
  const drag = useFileViewerImageDrag(documentId, props.ports)
  const documentPath = props.document.path
  const documentSource = props.document.source
  // Read through a ref, so no caller can remount the document by handing over a new function: the
  // split parses its items again on every saved scroll offset.
  const onOpenSource = useRef(props.onOpenSource)
  useLayoutEffect(() => { onOpenSource.current = props.onOpenSource })
  const resolveImage = useCallback(async (reference: string): Promise<string | null> =>
  {
    const answer = await props.ports.relativeResource(documentId, reference)
    return answer.ok && answer.value.ok
      ? FileViewerProtocolUrl.resource(answer.value.value.resourceId)
      : null
  }, [documentId, props.ports])
  const resolveText = useCallback(async (reference: string): Promise<MdExtFileText> =>
  {
    const answer = await props.ports.relativeText(documentId, reference)
    if (!answer.ok) return { ok: false, detail: answer.error }
    return answer.value.ok ? { ok: true, text: answer.value.value.text } : { ok: false, detail: answer.value.detail }
  }, [documentId, props.ports])
  const onLink = useCallback((reference: string): void =>
  {
    if (reference.startsWith("#"))
    {
      document.getElementById(reference.slice(1))?.scrollIntoView({ block: "start" })
      return
    }
    if (/^https?:/i.test(reference))
    {
      void props.ports.openExternal(reference)
      return
    }
    const path = FileViewerPath.resolve(documentPath, reference)
    onOpenSource.current({ ...documentSource, path })
  }, [documentPath, documentSource, props.ports])
  const text = FileViewerText.value(props.result)
  if (!text.ok) return <p className={text.error ? "file-viewer-error" : "file-viewer-note"}>{text.detail}</p>
  const source = FileViewerText.withoutBom(text.value)
  const kind = props.document.kind
  if (kind.kind === "markdown")
    return <MdExtRenderer source={source} resolveImage={resolveImage} resolveText={resolveText} onLink={onLink} interaction={props.interaction} />
  if (kind.kind === "html")
    return (
      <FileHtmlView ports={props.ports}
        documentId={props.document.documentId}
        name={props.document.name}
        source={source}
        allowScripts={props.allowHtmlScripts}
        onAllowScriptsChange={props.onAllowHtmlScriptsChange}
      />
    )
  if (kind.kind === "code")
    return <FileHighlightedCode source={source} language={kind.language} location={props.location} />
  if (kind.kind === "svg")
    return (
      <>
        {drag.error}
        <div
          className="file-viewer-svg"
          role="img"
          aria-label={props.document.name}
          draggable
          title="Drag image to another application"
          onDragStart={drag.onDragStart}
          dangerouslySetInnerHTML={{ __html: MdExtSecurity.svg(source) }}
        />
      </>
    )
  if (kind.kind === "text")
    return props.location === undefined
      ? <pre className="file-viewer-raw">{source}</pre>
      : <FileSourceLines source={source} className="file-viewer-raw" />
  throw new Error(`Document cannot use rendered mode: ${JSON.stringify(kind)}`)
}

function FileHighlightedCode(props: {
  source: string
  language: string
  location?: FileViewerLocation
}): React.JSX.Element
{
  const html = useHighlightedHtml(props.source, props.language)
  const inner = useMemo(() => html === null ? null : { __html: html }, [html])
  return inner === null
    ? props.location === undefined
      ? <pre className="file-viewer-raw">{props.source}</pre>
      : <FileSourceLines source={props.source} className="file-viewer-raw" />
    : <div className="file-viewer-code" dangerouslySetInnerHTML={inner} />
}

function FileRawContent(props: {
  result: FileViewerTextResult | null
  location?: FileViewerLocation
}): React.JSX.Element
{
  const text = FileViewerText.value(props.result)
  return text.ok
    ? props.location === undefined
      ? <pre className="file-viewer-raw">{text.value}</pre>
      : <FileSourceLines source={text.value} className="file-viewer-raw" />
    : <p className={text.error ? "file-viewer-error" : "file-viewer-note"}>{text.detail}</p>
}

function FileSourceLines(props: { source: string; className: string }): React.JSX.Element
{
  return (
    <pre className={`${props.className} file-viewer-source-lines`}>
      {props.source.split("\n").map((sourceLine, index) =>
      {
        const line = sourceLine.endsWith("\r") ? sourceLine.slice(0, -1) : sourceLine
        return <span key={index} data-file-line={index + 1}>{line}</span>
      })}
    </pre>
  )
}

function FileViewerLineReveal(props: {
  location: FileViewerLocation | undefined
  children: React.ReactNode
}): React.JSX.Element
{
  const root = useRef<HTMLDivElement>(null)

  useEffect(() =>
  {
    const container = root.current
    const location = props.location
    if (container === null || location === undefined) return
    let targets: HTMLElement[] = []
    let timer: number | null = null
    const clear = (): void =>
    {
      for (const element of targets) element.classList.remove(FileViewerLineTargets.classNameConst)
    }
    const reveal = (): void =>
    {
      const next = FileViewerLineTargets.findAll(container, location)
      if (next.length === 0 || FileViewerLineTargets.sameElements(next, targets)) return
      clear()
      targets = next
      for (const element of next)
      {
        for (const details of FileViewerLineTargets.closedDetailsOf(element)) details.open = true
        element.classList.add(FileViewerLineTargets.classNameConst)
      }
      next[0].scrollIntoView({ block: "center", inline: "nearest" })
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() =>
      {
        clear()
        timer = null
      }, FileViewerLineTargets.highlightMillisecondsConst)
    }
    reveal()
    // Shiki replaces its plain fallback asynchronously, so the final line can arrive after this effect.
    const observer = new MutationObserver(reveal)
    observer.observe(container, { childList: true, subtree: true })
    return () =>
    {
      observer.disconnect()
      if (timer !== null) window.clearTimeout(timer)
      clear()
    }
  }, [props.location])

  return <div ref={root} className="file-viewer-location">{props.children}</div>
}

class FileViewerLineTargets
{
  static readonly classNameConst = "file-viewer-line-target"
  static readonly highlightMillisecondsConst = 1_800

  static sameElements(left: readonly HTMLElement[], right: readonly HTMLElement[]): boolean
  {
    return left.length === right.length && left.every((element, index) => element === right[index])
  }

  static findAll(root: HTMLElement, location: FileViewerLocation): HTMLElement[]
  {
    const start = location.line
    if (!Number.isSafeInteger(start) || start < 1) return []
    const end = location.endLine !== undefined
      && Number.isSafeInteger(location.endLine)
      && location.endLine > start
      ? location.endLine
      : start

    if (end === start)
    {
      const exact = root.querySelector<HTMLElement>(`[data-file-line="${start}"]`)
      if (exact !== null) return [FileViewerLineTargets.visibleTarget(exact)]
    }
    else
    {
      const exactLines = FileViewerLineTargets.exactRange(root, start, end)
      if (exactLines.length > 0) return exactLines
    }

    const codeLines = root.querySelectorAll<HTMLElement>(".file-viewer-code .line")
    if (start <= codeLines.length)
    {
      const last = Math.min(end, codeLines.length)
      const matched: HTMLElement[] = []
      for (let line = start; line <= last; line++) matched.push(codeLines.item(line - 1))
      return matched
    }

    const ranged = [...root.querySelectorAll<HTMLElement>("[data-file-line-start][data-file-line-end]")]
      .map((element) => ({ element, range: FileViewerLineTargets.rangeOf(element) }))
      .filter((item): item is { element: HTMLElement; range: { start: number; end: number } } =>
        item.range !== null)
    if (ranged.length === 0) return []

    if (end > start)
    {
      const overlapping = ranged.filter((item) => item.range.start <= end && item.range.end >= start)
      if (overlapping.length > 0)
      {
        const contained = overlapping.filter((item) => item.range.start >= start && item.range.end <= end)
        const outermostContained = contained.filter((item) =>
          !contained.some((other) => other !== item && other.element.contains(item.element)))
        const leafOverlapping = overlapping.filter((item) =>
          !overlapping.some((other) => other !== item && item.element.contains(other.element)))
        const selected = overlapping.filter((item) =>
          outermostContained.includes(item)
          || (leafOverlapping.includes(item)
            && !outermostContained.some((outer) => outer.element.contains(item.element))))
        return FileViewerLineTargets.uniqueVisible(selected.map((item) => item.element))
      }
    }

    const containing = ranged.filter((item) => item.range.start <= start && start <= item.range.end)
    containing.sort((left, right) =>
    {
      const width = left.range.end - left.range.start - (right.range.end - right.range.start)
      if (width !== 0) return width
      if (left.element.contains(right.element)) return 1
      if (right.element.contains(left.element)) return -1
      return 0
    })
    if (containing.length > 0) return [FileViewerLineTargets.visibleTarget(containing[0].element)]
    const positioned = [...ranged].sort((left, right) => left.range.start - right.range.start)
    const nearest = positioned.find((item) => item.range.start > start)?.element
      ?? positioned[positioned.length - 1]?.element
      ?? null
    return nearest === null ? [] : [FileViewerLineTargets.visibleTarget(nearest)]
  }

  static closedDetailsOf(target: HTMLElement): HTMLDetailsElement[]
  {
    const details: HTMLDetailsElement[] = []
    for (let current: Element | null = target; current !== null; current = current.parentElement)
      if (current instanceof HTMLDetailsElement && !current.open) details.push(current)
    return details
  }

  private static exactRange(root: HTMLElement, start: number, end: number): HTMLElement[]
  {
    const matched: HTMLElement[] = []
    for (const element of root.querySelectorAll<HTMLElement>("[data-file-line]"))
    {
      const line = Number.parseInt(element.dataset.fileLine ?? "", 10)
      if (Number.isSafeInteger(line) && line >= start && line <= end)
        matched.push(element)
    }
    return FileViewerLineTargets.uniqueVisible(matched)
  }

  private static uniqueVisible(elements: readonly HTMLElement[]): HTMLElement[]
  {
    const seen = new Set<HTMLElement>()
    const result: HTMLElement[] = []
    for (const element of elements)
    {
      const visible = FileViewerLineTargets.visibleTarget(element)
      if (seen.has(visible)) continue
      seen.add(visible)
      result.push(visible)
    }
    return result
  }

  private static rangeOf(element: HTMLElement): { start: number; end: number } | null
  {
    const start = Number.parseInt(element.dataset.fileLineStart ?? "", 10)
    const end = Number.parseInt(element.dataset.fileLineEnd ?? "", 10)
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) ? { start, end } : null
  }

  private static visibleTarget(element: HTMLElement): HTMLElement
  {
    const child = element.classList.contains("mdext-source-block")
      ? element.firstElementChild
      : null
    return child instanceof HTMLElement ? child : element
  }
}

/**
 * `diff === null` carried three different states: nobody has chosen a baseline, the change list
 * could not be read so there is nothing to choose FROM, and the diff is on its way. All three drew
 * "Select a diff baseline." - so a session whose VCS read failed opened with a calm invitation to
 * choose and nowhere to learn why the list was empty. The reason lived in the sidebar widget, which
 * is only on screen when that tab is open.
 */
function FileDiffContent(props: {
  document: FileViewerDocument
  text: FileViewerTextResult | null
  diff: FileDiffResult | null
  baselines: FileViewerBaselineState
  wrapLines?: boolean
}): React.JSX.Element
{
  if (props.diff === null)
  {
    if (props.baselines.error !== null)
      return (
        <p className="file-viewer-error">
          The change list could not be read: {props.baselines.error}
        </p>
      )
    if (props.baselines.loading)
      return <p className="file-viewer-note">Reading the change list...</p>
    if (!props.baselines.chosen) return <p className="file-viewer-note">Select a diff baseline.</p>
    return <p className="file-viewer-note">Loading the diff...</p>
  }
  if (!props.diff.ok) return <p className="file-viewer-error">{props.diff.code}: {props.diff.detail}</p>
  if (props.diff.kind !== "text") return <>
    {props.diff.properties && <FilePropertyChanges properties={props.diff.properties} />}
    <p className="file-viewer-note">{props.diff.detail}</p>
  </>
  const current = FileViewerText.value(props.text)
  return (
    <FileDiffView
      data={props.diff.data}
      currentText={current.ok ? current.value : null}
      language={FileViewerText.language(props.document)}
      wrapLines={props.wrapLines}
    />
  )
}

function FileMediaPreview(props: { document: FileViewerDocument; ports: SessionFilePorts["viewer"] }): React.JSX.Element
{
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const fit = useFileViewerMediaFit(url)
  const drag = useFileViewerImageDrag(props.document.documentId, props.ports)
  useEffect(() =>
  {
    let alive = true
    setUrl(null)
    setError(null)
    void props.ports.mediaResource(props.document.documentId).then((answer) =>
    {
      if (!alive) return
      if (!answer.ok) setError(answer.error)
      else if (!answer.value.ok) setError(`${answer.value.code}: ${answer.value.detail}`)
      else setUrl(FileViewerProtocolUrl.resource(answer.value.value.resourceId))
    })
    return () => { alive = false }
  }, [props.document.documentId])
  if (error) return <p className="file-viewer-error">{error}</p>
  if (url === null) return <p className="file-viewer-note">Loading media...</p>
  if (props.document.kind.kind === "image")
    return (
      <>
        {drag.error}
        <div className="file-viewer-media">
          <div className="file-viewer-media-frame" style={fit.style}>
            <img
              ref={fit.media as React.RefObject<HTMLImageElement | null>}
              src={url}
              alt={props.document.name}
              draggable
              title="Drag image to another application"
              onDragStart={drag.onDragStart}
              onLoad={fit.remeasure}
              onError={() => setError("The image cannot be decoded. Use Hex to inspect it.")}
            />
          </div>
        </div>
      </>
    )
  else if (props.document.kind.kind === "video")
    return (
      <div className="file-viewer-media">
        <div className="file-viewer-media-frame" style={fit.style}>
          <video
            ref={fit.media as React.RefObject<HTMLVideoElement | null>}
            src={url}
            controls
            preload="metadata"
            onLoadedMetadata={fit.remeasure}
            onError={() => setError("The video cannot be decoded. Use Hex to inspect it.")}
          />
        </div>
      </div>
    )
  else throw new Error(`Document cannot use preview mode: ${JSON.stringify(props.document.kind)}`)
}

function useFileViewerImageDrag(documentId: string, ports: Pick<SessionFilePorts["viewer"], "startImageDrag">): {
  onDragStart: (event: React.DragEvent) => void
  error: React.JSX.Element | null
}
{
  const [failure, setFailure] = useState<{ documentId: string; detail: string } | null>(null)
  const onDragStart = (event: React.DragEvent): void =>
  {
    event.preventDefault()
    event.stopPropagation()
    setFailure(null)
    void ports.startImageDrag(documentId).then((answer) =>
    {
      if (!answer.ok) setFailure({ documentId, detail: answer.error })
      else if (!answer.value)
        setFailure({ documentId, detail: "The image is no longer available for dragging. Reload it and try again." })
    }).catch((error: unknown) => setFailure({ documentId, detail: ErrorText.of(error) }))
  }
  return {
    onDragStart,
    error: failure?.documentId === documentId
      ? <p className="file-viewer-error" role="alert">{failure.detail}</p>
      : null,
  }
}

/**
 * The size the picture fits at, which is what the zoom multiplies and what the frame is built from.
 *
 * It is READ rather than computed: `offsetWidth` is the laid-out size, which `transform` does not
 * touch, so one measurement answers it for every zoom. Until it is known the frame carries no fit
 * variables at all and the stylesheet falls back to the plain fit rules - which is precisely the
 * state being measured. A resize of the panel drops the measurement, because the fit is a fact
 * about the picture AND the box it is drawn in.
 */
function useFileViewerMediaFit(url: string | null): {
  media: React.RefObject<HTMLElement | null>
  style: React.CSSProperties | undefined
  remeasure: () => void
}
{
  const media = useRef<HTMLElement | null>(null)
  const [fit, setFit] = useState<{ width: number; height: number } | null>(null)
  const remeasure = useCallback((): void => setFit(null), [])

  useLayoutEffect(() =>
  {
    const element = media.current
    if (fit !== null || element === null) return
    setFit({ width: element.offsetWidth, height: element.offsetHeight })
  }, [fit, url])

  useEffect(() =>
  {
    const frame = media.current?.parentElement ?? null
    const box = frame?.parentElement ?? null
    if (box === null) return
    const observer = new ResizeObserver(remeasure)
    observer.observe(box)
    return () => observer.disconnect()
  }, [remeasure, url])

  return {
    media,
    style: fit === null
      ? undefined
      : {
        "--file-viewer-media-fit-width": `${fit.width}px`,
        "--file-viewer-media-fit-height": `${fit.height}px`,
      } as React.CSSProperties,
    remeasure,
  }
}

export class FileViewerText
{
  static value(result: FileViewerTextResult | null):
    | { ok: true; value: string }
    | { ok: false; error: boolean; detail: string }
    {
    if (result === null) return { ok: false, error: false, detail: "Loading file..." }
    if (!result.ok) return { ok: false, error: true, detail: `${result.code}: ${result.detail}` }
    if (result.kind === "text") return { ok: true, value: result.text }
    else if (result.kind === "too-large") return { ok: false, error: false, detail: result.detail }
    else if (result.kind === "binary") return { ok: false, error: false, detail: result.detail }
    else throw new Error(`Unknown file text result: ${JSON.stringify(result)}`)
  }

  static language(document: FileViewerDocument): string
  {
    const kind = document.kind
    if (kind.kind === "code") return kind.language
    else if (kind.kind === "markdown") return "markdown"
    else if (kind.kind === "html") return "html"
    else if (kind.kind === "svg") return "xml"
    else if (kind.kind === "text" || kind.kind === "hex" || kind.kind === "image"
      || kind.kind === "video" || kind.kind === "missing")
      return "text"
    else
      throw new Error(`Unknown file viewer document kind: ${JSON.stringify(kind)}`)
  }

  /** The name says what it does: a leading BOM is a byte-order mark, not a character to draw. */
  static withoutBom(value: string): string
  {
    return value.charCodeAt(0) === 0xFEFF ? value.slice(1) : value
  }
}

/**
 * Markdown text that is not a FileViewer document, such as an agent memory file: no images, and a
 * link is handed to the caller, which knows what its names mean.
 */
export function FileViewerMarkdown(props: { source: string; onLink: (reference: string) => void }): React.JSX.Element
{
  return <MdExtRenderer source={props.source} resolveImage={noImage} resolveText={noText} onLink={props.onLink} />
}

const noImage = (): Promise<string | null> => Promise.resolve(null)
const noText = (): Promise<MdExtFileText> => Promise.resolve({ ok: false, detail: "This text has no files beside it" })
