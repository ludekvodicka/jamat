import { useEffect, useMemo, useState, useSyncExternalStore, useCallback } from "react"
import type { IDockviewPanelProps } from "dockview"
import { AppControl } from "../ipc/appControl"
import { ErrorText } from "../../shared/errorText"
import type { SnapinForm, SnapinPressValue } from "../../../lib-orchestrator/snapins/snapinsApi.types"
import type { ConfigurationTabId } from "../overlays/configuration/configurationTab.types"
import { ConfigurationTabs } from "../overlays/configuration/configurationTabs"
import { SnapinViewStore } from "./snapinViewStore"
import { SnapinDialog } from "./snapinDialog"
import { SectionViews, type SnapinOpens } from "./sectionViews"
import "./snapins.css"

export type SnapinPanelProps = IDockviewPanelProps & {
  onOpenSettings?: (tab: ConfigurationTabId) => void
}

export function SnapinPanel({ api, params, onOpenSettings }: SnapinPanelProps): React.JSX.Element
{
  const rawParams = params as Record<string, unknown>
  const kind = typeof rawParams.kind === "string" ? rawParams.kind : ""
  const scope = typeof rawParams.scope === "string" ? rawParams.scope : undefined
  const store = useMemo(() => new SnapinViewStore(kind, scope), [kind, scope])
  const [available, setAvailable] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [visible, setVisible] = useState(api.isVisible)
  const [dialog, setDialog] = useState<{ form: SnapinForm; actionId: string; itemKeys?: string[]; serial: number } | null>(null)
  const state = useSyncExternalStore(useCallback((changed) => store.subscribe(changed), [store]), useCallback(() => store.current(), [store]))
  useEffect(() =>
  {
    setAvailable(null)
    setError(null)
    let disposed = false
    let stop: (() => void) | undefined
    void store.catalog.then((answer) =>
    {
      if (disposed) return
      if (!answer.ok) { setError(answer.error); return }
      const known = answer.value.kinds.some((entry) => entry.kind === kind)
      setAvailable(known)
      if (known) stop = store.start()
    }).catch((reason: unknown) => { if (!disposed) setError(ErrorText.of(reason)) })
    return () => { disposed = true; stop?.() }
  }, [store, kind])
  const scoped = scope === undefined ? {} : { scope }
  useEffect(() =>
  {
    const subscription = api.onDidVisibilityChange((event) => setVisible(event.isVisible))
    return () => subscription.dispose()
  }, [api])
  // Showing the panel is what lists the source: the manager never lists it in the background, and
  // every view change after that arrives as a push.
  useEffect(() =>
  {
    if (!visible || !available) return
    void AppControl.call("snapins.press", { kind, ...(scope === undefined ? {} : { scope }), actionId: "shared.refresh" })
      .catch((reason: unknown) => setError(ErrorText.of(reason)))
  }, [visible, available, kind, scope])
  /** The refusal detail, or null; an `input` answer opens its form in the dialog. */
  async function send(actionId: string, itemKeys?: string[], value?: SnapinPressValue): Promise<string | null>
  {
    const answer = await AppControl.call("snapins.press", { kind, ...scoped, actionId, itemKeys, ...(value === undefined ? {} : { value }) })
    if (!answer.ok) return answer.error
    if (!answer.value.ok) return answer.value.error.detail
    const pressed = answer.value.value
    if ("input" in pressed) setDialog((current) => ({ form: pressed.input, actionId, itemKeys, serial: (current?.serial ?? 0) + 1 }))
    else setDialog(null)
    return null
  }
  async function press(actionId: string, itemKeys?: string[], value?: SnapinPressValue): Promise<void>
  {
    setError(null)
    try { setError(await send(actionId, itemKeys, value)) }
    catch (reason) { setError(ErrorText.of(reason)) }
  }
  async function open(opens: SnapinOpens): Promise<void>
  {
    setError(null)
    if ("settings" in opens)
    {
      const screen = ConfigurationTabs.screenOf(opens.settings as ConfigurationTabId)
      if (!screen) { setError(`Unknown settings page ${opens.settings}`); return }
      if (!onOpenSettings) { setError("Settings cannot be opened from this view"); return }
      onOpenSettings(screen.id)
      return
    }
    else if ("scope" in opens)
    {
      try
      {
        const answer = await AppControl.call("snapins.open", { kind, ...(opens.scope === null ? {} : { scope: opens.scope }), title: opens.title })
        if (!answer.ok) setError(answer.error)
        else if (!answer.value.ok) setError(answer.value.error.detail)
      }
      catch (reason) { setError(ErrorText.of(reason)) }
      return
    }
    else throw new Error(`Unknown snap-in open target ${JSON.stringify(opens satisfies never)}`)
  }
  const headed = state.snapshot?.sections.some((section) => section.kind === "header") ?? false
  return <section className="snapins" aria-label={state.snapshot?.title ?? "Snap-in"}>
    {(error ?? state.error) && <p role="alert">{error ?? state.error}</p>}
    {available === false && <p>This snap-in is no longer available</p>}
    {available !== false && !state.snapshot && !error && <p>Loading snap-in…</p>}
    {available && state.snapshot && <>{!headed && <><h1>{state.snapshot.title}</h1><p>{state.snapshot.state}</p></>}
      <SectionViews key={scope ?? ""} sections={state.snapshot.sections}
        onPress={(actionId, itemKeys, value) => { void press(actionId, itemKeys, value) }} onOpen={(opens) => { void open(opens) }} /></>}
    {dialog && <SnapinDialog key={dialog.serial} form={dialog.form} onClose={() => setDialog(null)}
      onSubmit={(values) => send(dialog.actionId, dialog.itemKeys, values)} />}
  </section>
}
