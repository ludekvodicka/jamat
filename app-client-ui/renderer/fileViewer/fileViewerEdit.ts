import type { SessionFilePorts } from "../../shared/sessionWorkspace"
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react"

import type {
  FileViewerDocument,
  FileViewerTextResult,
  FileViewerViewMode,
} from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"
import { FileViewerLimits } from "../../../lib-orchestrator/fileViewer/fileViewerLimits"
import { ErrorText } from "../../shared/errorText"
import type { UnsavedEditsRegistry } from "./unsavedEditsRegistry"

export type FileViewerDiskNote = "changed" | "deleted" | null

export type FileViewerEditState =
  | { kind: "viewing" }
  | {
    kind: "editing"
    returnMode: FileViewerViewMode
    baseVersion: string
    initial: string
    text: string
    diskNote: FileViewerDiskNote
    error: string | null
  }
  | {
    kind: "saving"
    returnMode: FileViewerViewMode
    baseVersion: string
    initial: string
    text: string
    diskNote: FileViewerDiskNote
  }
  | {
    kind: "conflict"
    returnMode: FileViewerViewMode
    baseVersion: string
    currentVersion: string
    initial: string
    text: string
    diskNote: FileViewerDiskNote
  }

export type FileViewerEditAction =
  | { type: "start"; returnMode: FileViewerViewMode; baseVersion: string; initial: string }
  | { type: "change"; text: string }
  | { type: "diskNote"; note: FileViewerDiskNote }
  | { type: "saveStart" }
  | { type: "saved" }
  | { type: "conflict"; currentVersion: string }
  | { type: "saveError"; detail: string; deleted?: boolean }
  | { type: "keepEditing" }
  | { type: "cancel" }
  | { type: "reset" }

export type FileViewerEditAvailability =
  | { kind: "hidden" }
  | { kind: "enabled" }
  | { kind: "disabled"; reason: string }

export class FileViewerEdit
{
  static readonly initialStateConst: FileViewerEditState = { kind: "viewing" }

  static normalizeInitial(text: string): string
  {
    const withoutBom = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
    return withoutBom.replace(/\r\n?/g, "\n")
  }

  static dirty(state: FileViewerEditState): boolean
  {
    if (state.kind === "viewing") return false
    else if (state.kind === "editing" || state.kind === "saving" || state.kind === "conflict")
      return state.text !== state.initial
    else throw new Error(`Unknown edit state: ${JSON.stringify(state satisfies never)}`)
  }

  static availability(
    document: FileViewerDocument,
    mode: FileViewerViewMode,
    text: FileViewerTextResult | null,
    textReady: boolean,
    hasSavePort: boolean,
    disabledReason?: string,
  ): FileViewerEditAvailability
  {
    if (mode === "diff" || mode === "hex") return { kind: "hidden" }
    else if (mode !== "rendered" && mode !== "raw" && mode !== "preview")
      throw new Error(`Unknown file viewer mode: ${JSON.stringify(mode satisfies never)}`)
    if (!FileViewerLimits.editable(document) || !textReady || !text?.ok || text.kind !== "text")
      return { kind: "hidden" }
    if (disabledReason !== undefined) return { kind: "disabled", reason: disabledReason }
    if (!hasSavePort) return { kind: "hidden" }
    return { kind: "enabled" }
  }

  static reduce(state: FileViewerEditState, action: FileViewerEditAction): FileViewerEditState
  {
    if (action.type === "start")
    {
      if (state.kind !== "viewing") return state
      return {
        kind: "editing",
        returnMode: action.returnMode,
        baseVersion: action.baseVersion,
        initial: action.initial,
        text: action.initial,
        diskNote: null,
        error: null,
      }
    }
    else if (action.type === "change")
    {
      if (state.kind === "editing") return { ...state, text: action.text, error: null }
      else if (state.kind === "conflict") return { ...state, text: action.text }
      else if (state.kind === "viewing" || state.kind === "saving") return state
      else throw new Error(`Unknown edit state: ${JSON.stringify(state satisfies never)}`)
    }
    else if (action.type === "diskNote")
    {
      if (state.kind === "viewing") return state
      else if (state.kind === "editing" || state.kind === "saving" || state.kind === "conflict")
        return { ...state, diskNote: action.note }
      else throw new Error(`Unknown edit state: ${JSON.stringify(state satisfies never)}`)
    }
    else if (action.type === "saveStart")
    {
      if (state.kind === "editing" || state.kind === "conflict")
        return {
          kind: "saving",
          returnMode: state.returnMode,
          baseVersion: state.baseVersion,
          initial: state.initial,
          text: state.text,
          diskNote: state.diskNote,
        }
      else if (state.kind === "viewing" || state.kind === "saving") return state
      else throw new Error(`Unknown edit state: ${JSON.stringify(state satisfies never)}`)
    }
    else if (action.type === "saved")
    {
      if (state.kind === "saving") return FileViewerEdit.initialStateConst
      else if (state.kind === "viewing" || state.kind === "editing" || state.kind === "conflict") return state
      else throw new Error(`Unknown edit state: ${JSON.stringify(state satisfies never)}`)
    }
    else if (action.type === "conflict")
    {
      if (state.kind === "saving")
        return {
          kind: "conflict",
          returnMode: state.returnMode,
          baseVersion: state.baseVersion,
          currentVersion: action.currentVersion,
          initial: state.initial,
          text: state.text,
          diskNote: "changed",
        }
      else if (state.kind === "viewing" || state.kind === "editing" || state.kind === "conflict") return state
      else throw new Error(`Unknown edit state: ${JSON.stringify(state satisfies never)}`)
    }
    else if (action.type === "saveError")
    {
      if (state.kind === "saving")
        return {
          kind: "editing",
          returnMode: state.returnMode,
          baseVersion: state.baseVersion,
          initial: state.initial,
          text: state.text,
          diskNote: action.deleted ? "deleted" : state.diskNote,
          error: action.detail,
        }
      else if (state.kind === "viewing" || state.kind === "editing" || state.kind === "conflict") return state
      else throw new Error(`Unknown edit state: ${JSON.stringify(state satisfies never)}`)
    }
    else if (action.type === "keepEditing")
    {
      if (state.kind === "conflict")
        return {
          kind: "editing",
          returnMode: state.returnMode,
          baseVersion: state.baseVersion,
          initial: state.initial,
          text: state.text,
          diskNote: "changed",
          error: null,
        }
      else if (state.kind === "viewing" || state.kind === "editing" || state.kind === "saving") return state
      else throw new Error(`Unknown edit state: ${JSON.stringify(state satisfies never)}`)
    }
    else if (action.type === "cancel" || action.type === "reset")
      return FileViewerEdit.initialStateConst
    else throw new Error(`Unknown edit action: ${JSON.stringify(action satisfies never)}`)
  }
}

export interface FileViewerEditController {
  state: FileViewerEditState
  dirty: boolean
  availability: FileViewerEditAvailability
  /** Effective text after a local Save when no parent owns `adoptSaved`. */
  text: FileViewerTextResult | null
  start: () => void
  change: (text: string) => void
  save: (overrideBaseVersion?: string) => Promise<boolean>
  overwrite: (currentVersion: string) => Promise<boolean>
  discardAndReload: () => void
  keepEditing: () => void
  cancel: () => Promise<void>
  setActiveLine: (line: number) => void
}

export function useFileViewerEdit(options: {
  document: FileViewerDocument
  mode: FileViewerViewMode
  text: FileViewerTextResult | null
  textReady: boolean
  ports: SessionFilePorts["viewer"]
  panelId?: string
  unsavedEdits?: UnsavedEditsRegistry | null
  diskNote?: FileViewerDiskNote
  editDisabledReason?: string
  onEditingChange?: (editing: boolean) => void
  onReload?: () => void
  onSaved?: (text: string, contentVersion: string, size: number, activeLine?: number) => void
}): FileViewerEditController
{
  const [state, dispatch] = useReducer(
    (current: FileViewerEditState, action: FileViewerEditAction) => FileViewerEdit.reduce(current, action),
    FileViewerEdit.initialStateConst,
  )
  const [savedOverride, setSavedOverride] = useState<{
    documentId: string
    base: FileViewerTextResult | null
    value: FileViewerTextResult
  } | null>(null)
  const effectiveText = savedOverride?.documentId === options.document.documentId
    && savedOverride.base === options.text
    ? savedOverride.value
    : options.text

  const stateRef = useRef(state)
  const generationRef = useRef(0)
  const savingRef = useRef(false)
  const activeLineRef = useRef<number | undefined>(undefined)
  const onSavedRef = useRef(options.onSaved)
  const onReloadRef = useRef(options.onReload)
  const onEditingChangeRef = useRef(options.onEditingChange)
  const documentRef = useRef(options.document)
  const portsRef = useRef(options.ports)
  const textPropRef = useRef(options.text)
  const unsavedEditsRef = useRef(options.unsavedEdits ?? null)
  const panelIdRef = useRef(options.panelId)

  useLayoutEffect(() =>
  {
    stateRef.current = state
    onSavedRef.current = options.onSaved
    onReloadRef.current = options.onReload
    onEditingChangeRef.current = options.onEditingChange
    documentRef.current = options.document
    portsRef.current = options.ports
    textPropRef.current = options.text
    unsavedEditsRef.current = options.unsavedEdits ?? null
    panelIdRef.current = options.panelId
  })

  useEffect(() =>
  {
    generationRef.current += 1
    savingRef.current = false
    activeLineRef.current = undefined
    dispatch({ type: "reset" })
  }, [options.document.documentKey])

  const editing = state.kind !== "viewing"
  useEffect(() =>
  {
    onEditingChangeRef.current?.(editing)
  }, [editing])

  useEffect(() => () =>
  {
    generationRef.current += 1
    onEditingChangeRef.current?.(false)
  }, [])

  useEffect(() =>
  {
    if (options.diskNote !== undefined && stateRef.current.kind !== "viewing")
      dispatch({ type: "diskNote", note: options.diskNote })
  }, [options.diskNote])

  const availability = FileViewerEdit.availability(
    options.document,
    options.mode,
    effectiveText,
    options.textReady,
    options.ports.save !== undefined,
    options.editDisabledReason,
  )

  const start = useCallback((): void =>
  {
    if (availability.kind !== "enabled" || !effectiveText?.ok || effectiveText.kind !== "text") return
    activeLineRef.current = 1
    dispatch({
      type: "start",
      returnMode: options.mode,
      baseVersion: effectiveText.contentVersion,
      initial: FileViewerEdit.normalizeInitial(effectiveText.text),
    })
  }, [availability.kind, effectiveText, options.mode])

  const change = useCallback((nextText: string): void =>
  {
    dispatch({ type: "change", text: nextText })
  }, [])

  const save = useCallback(async (overrideBaseVersion?: string): Promise<boolean> =>
  {
    const current = stateRef.current
    if (savingRef.current) return false
    if (current.kind !== "editing" && current.kind !== "conflict") return false
    const savePort = portsRef.current.save
    if (savePort === undefined) return false

    const baseVersion = overrideBaseVersion ?? current.baseVersion
    const textToSave = current.text
    const documentId = documentRef.current.documentId
    const baseTextProp = textPropRef.current
    const generation = generationRef.current
    savingRef.current = true
    dispatch({ type: "saveStart" })

    try
    {
      const answer = await savePort({ documentId, baseVersion, text: textToSave })
      if (generation !== generationRef.current) return false
      if (!answer.ok)
      {
        dispatch({ type: "saveError", detail: answer.error })
        return false
      }
      const result = answer.value
      if (result.ok)
      {
        setSavedOverride({
          documentId,
          base: baseTextProp,
          value: { ok: true, kind: "text", text: textToSave, contentVersion: result.value.contentVersion },
        })
        onSavedRef.current?.(textToSave, result.value.contentVersion, result.value.size, activeLineRef.current)
        dispatch({ type: "saved" })
        return true
      }
      else if (result.code === "conflict")
      {
        dispatch({ type: "conflict", currentVersion: result.currentVersion })
        return false
      }
      else if (result.code === "not-found" || result.code === "not-editable"
        || result.code === "too-large" || result.code === "read-only"
        || result.code === "invalid-document" || result.code === "io-error"
        || result.code === "document-expired" || result.code === "wrong-owner")
      {
        dispatch({ type: "saveError", detail: result.detail, deleted: result.code === "not-found" })
        return false
      }
      else throw new Error(`Unknown file viewer save result: ${JSON.stringify(result.code satisfies never)}`)
    }
    catch (reason)
    {
      if (generation === generationRef.current)
        dispatch({ type: "saveError", detail: ErrorText.of(reason) })
      return false
    }
    finally
    {
      if (generation === generationRef.current) savingRef.current = false
    }
  }, [])

  const overwrite = useCallback((currentVersion: string): Promise<boolean> =>
  {
    return save(currentVersion)
  }, [save])

  const discardAndReload = useCallback((): void =>
  {
    if (savingRef.current) return
    dispatch({ type: "cancel" })
    onReloadRef.current?.()
  }, [])

  const keepEditing = useCallback((): void =>
  {
    dispatch({ type: "keepEditing" })
  }, [])

  const cancel = useCallback(async (): Promise<void> =>
  {
    const current = stateRef.current
    if (current.kind === "viewing" || current.kind === "saving") return
    if (FileViewerEdit.dirty(current))
    {
      const registry = unsavedEditsRef.current
      if (registry !== null)
      {
        await registry.settle({ panelId: panelIdRef.current, documentKey: documentRef.current.documentKey })
        return
      }
      const confirmDialog = window.appClient?.dialog?.confirm
      if (confirmDialog !== undefined)
      {
        const confirmed = await confirmDialog(
          `Discard unsaved changes to ${documentRef.current.name}?`,
          "Your changes have not been saved and will be lost.",
        )
        if (!confirmed.ok || !confirmed.value) return
      }
    }
    dispatch({ type: "cancel" })
  }, [])

  const dirty = FileViewerEdit.dirty(state)
  const registry = options.unsavedEdits ?? null
  useEffect(() =>
  {
    if (!dirty || registry === null) return
    const key = `${options.panelId ?? ""}:${options.document.documentKey}`
    return registry.register(key, {
      panelId: options.panelId,
      documentKey: options.document.documentKey,
      title: options.document.name,
      save: () => save(),
      discard: () => dispatch({ type: "cancel" }),
    })
  }, [dirty, registry, options.panelId, options.document.documentKey, options.document.name, save])

  const setActiveLine = useCallback((line: number): void =>
  {
    activeLineRef.current = line
  }, [])

  return {
    state,
    dirty,
    availability,
    text: effectiveText,
    start,
    change,
    save,
    overwrite,
    discardAndReload,
    keepEditing,
    cancel,
    setActiveLine,
  }
}
