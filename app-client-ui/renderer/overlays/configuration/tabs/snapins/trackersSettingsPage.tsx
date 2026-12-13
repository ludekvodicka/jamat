import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import type { SnapinForm, SnapinPressValue } from "../../../../../../lib-orchestrator/snapins/snapinsApi.types"
import { ErrorText } from "../../../../../shared/errorText"
import { AppControl } from "../../../../ipc/appControl"
import { SectionViews, type SnapinOpens } from "../../../../snapins/sectionViews"
import { SnapinDialog } from "../../../../snapins/snapinDialog"
import { SnapinViewStore } from "../../../../snapins/snapinViewStore"
import { SettingsPage, SettingsPageHeader, SettingsStatusFooter } from "../../settingsPrimitives"
import "./snapinsSettings.css"

const kindConst = "tickets"
const scopeConst = "trackers"

/**
 * Settings > Snap-ins > Trackers: renders the Tickets source's `trackers` scope inside the shared
 * Settings chrome while preserving the generic snap-in section renderer and modal dialogs.
 */
export function TrackersSettingsPage(): React.JSX.Element
{
  const store = useMemo(() => new SnapinViewStore(kindConst, scopeConst), [])
  const [available, setAvailable] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dialog, setDialog] = useState<{ form: SnapinForm; actionId: string; itemKeys?: string[]; serial: number } | null>(null)
  const state = useSyncExternalStore(
    useCallback((changed) => store.subscribe(changed), [store]),
    useCallback(() => store.current(), [store]),
  )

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
      const known = answer.value.kinds.some((entry) => entry.kind === kindConst)
      setAvailable(known)
      if (known) stop = store.start()
    }).catch((reason: unknown) => { if (!disposed) setError(ErrorText.of(reason)) })
    return () => { disposed = true; stop?.() }
  }, [store])

  useEffect(() =>
  {
    if (!available) return
    void AppControl.call("snapins.press", { kind: kindConst, scope: scopeConst, actionId: "shared.refresh" })
      .catch((reason: unknown) => setError(ErrorText.of(reason)))
  }, [available])

  async function send(actionId: string, itemKeys?: string[], value?: SnapinPressValue): Promise<string | null>
  {
    const answer = await AppControl.call("snapins.press", {
      kind: kindConst,
      scope: scopeConst,
      actionId,
      itemKeys,
      ...(value === undefined ? {} : { value }),
    })
    if (!answer.ok) return answer.error
    if (!answer.value.ok) return answer.value.error.detail
    const pressed = answer.value.value
    if ("input" in pressed)
      setDialog((current) => ({ form: pressed.input, actionId, itemKeys, serial: (current?.serial ?? 0) + 1 }))
    else
      setDialog(null)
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
    if ("scope" in opens)
    {
      try
      {
        const answer = await AppControl.call("snapins.open", {
          kind: kindConst,
          ...(opens.scope === null ? {} : { scope: opens.scope }),
          title: opens.title,
        })
        if (!answer.ok) setError(answer.error)
        else if (!answer.value.ok) setError(answer.value.error.detail)
      }
      catch (reason) { setError(ErrorText.of(reason)) }
    }
    else if ("settings" in opens) return
    else throw new Error(`Unknown snap-in open target ${JSON.stringify(opens satisfies never)}`)
  }

  const bodySections = state.snapshot?.sections.filter((section) => section.kind !== "header") ?? []

  return (
    <SettingsPage
      className="snapins-settings snapins-settings--trackers"
      wide
      header={(
        <SettingsPageHeader
          breadcrumb="Automation › Snap-ins"
          title="Trackers"
          description="Connected issue trackers, filtering rules, triage permissions and project bindings."
        />
      )}
      footer={(
        <SettingsStatusFooter>
          Tracker configuration and project bindings save directly when submitted.
        </SettingsStatusFooter>
      )}
    >
      <div aria-label="Trackers settings">
        {(error ?? state.error) && (
          <p role="alert" className="jamat-configuration__problem">{error ?? state.error}</p>
        )}
        {available === false && <p className="snapins-settings__note">The Tickets snap-in is not available.</p>}
        {available !== false && !state.snapshot && !error && <p className="snapins-settings__note">Loading trackers…</p>}
        {available && state.snapshot && (
          <SectionViews
            sections={bodySections}
            onPress={(actionId, itemKeys, value) => { void press(actionId, itemKeys, value) }}
            onOpen={(opens) => { void open(opens) }}
          />
        )}
        {dialog && (
          <SnapinDialog
            key={dialog.serial}
            form={dialog.form}
            onClose={() => setDialog(null)}
            onSubmit={(values) => send(dialog.actionId, dialog.itemKeys, values)}
          />
        )}
      </div>
    </SettingsPage>
  )
}
