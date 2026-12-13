import { useEffect, useRef, useState } from "react"
import type { SnapinsSettings, SnapinsSettingsView } from "../../../../../../lib-orchestrator/snapins/snapinsApi.types"
import type { ConfigurationTabProps } from "../../configurationTab.types"
import { SettingsCard, type SettingsCardPorts } from "../../settingsCard"
import { SettingsPage, SettingsPageHeader, SettingsSaveBar } from "../../settingsPrimitives"
import { SnapinsGeneralPage } from "./snapinsGeneralPage"
import { SnapinKindPage } from "./snapinKindPage"
import { SnapinsSettingsEffects, type SnapinsSettingsEffect, type SnapinsSettingsInput } from "./snapinsSettingsEffects"
import "./snapinsSettings.css"

const kindHeaderMetaConst: Readonly<Record<string, { title: string; description: string }>> = {
  "review-todos": {
    title: "Review todos",
    description: "Execution isolation mode (worktree vs. working copy) per project with .aidocs/review-todos/.",
  },
  perfStalls: {
    title: "Perf stalls",
    description: "Target repository and rolling 7-day blocking thresholds for surfacing event-loop stalls.",
  },
}

export function SnapinsSettingsTab(props: ConfigurationTabProps & { kind?: string }): React.JSX.Element
{
  const [scope] = useState(() => props.kind === undefined
    ? { type: "general" as const }
    : { type: "kind" as const, kind: props.kind })
  const [start] = useState(() => SettingsCard.initial<SnapinsSettingsView, SnapinsSettingsEffect>())
  const [state, setState] = useState(start.state)
  const stateRef = useRef(state)
  const dirtyChange = useRef(props.onDirtyChange)
  dirtyChange.current = props.onDirtyChange
  const reportedDirty = useRef(false)
  const live = useRef(false)

  const [ports] = useState<SettingsCardPorts<SnapinsSettingsInput>>(() =>
  {
    const self: SettingsCardPorts<SnapinsSettingsInput> = {
      dispatch: (input) =>
      {
        if (!live.current) return
        const shared = SettingsCard.transition<SnapinsSettingsView, SnapinsSettingsEffect>(
          stateRef.current,
          input,
          (value) => value,
        )
        const step = shared ?? (input.input === "edit"
          ? SettingsCard.step<SnapinsSettingsView, SnapinsSettingsEffect>({ ...stateRef.current, buffer: input.value })
          : null)
        if (!step) throw new Error(`Unknown snap-ins settings input ${JSON.stringify(input)}`)
        stateRef.current = step.state
        setState(step.state)
        const dirty = SettingsCard.isModified(step.state, (a, b) => JSON.stringify(a.settings) === JSON.stringify(b.settings))
        if (dirty !== reportedDirty.current)
        {
          reportedDirty.current = dirty
          dirtyChange.current(dirty)
        }
        for (const effect of step.effects) void SnapinsSettingsEffects.run(effect, self, scope)
      },
    }
    return self
  })

  useEffect(() =>
  {
    live.current = true
    for (const effect of start.effects) void SnapinsSettingsEffects.run(effect, ports, scope)
    return () => { live.current = false }
  }, [ports, start.effects, scope])

  function edit(settings: SnapinsSettings): void
  {
    if (state.buffer) ports.dispatch({ input: "edit", value: { ...state.buffer, settings } })
  }

  const settings = state.buffer?.settings
  const dirty = SettingsCard.isModified(state, (a, b) => JSON.stringify(a.settings) === JSON.stringify(b.settings))
  const headerMeta = scope.type === "general"
    ? {
      title: "General",
      description: "Global worker concurrency limit and enabled worker agents with their brief prompts.",
    }
    : (kindHeaderMetaConst[scope.kind] ?? {
      title: state.buffer?.kinds.find((entry) => entry.kind === scope.kind)?.title ?? scope.kind,
      description: "Snap-in specific configuration.",
    })

  function page(): React.JSX.Element
  {
    if (!settings) return <p className="snapins-settings__note">Reading Snap-ins settings…</p>
    switch (scope.type)
    {
      case "general": return <SnapinsGeneralPage settings={settings} onChange={edit} />
      case "kind": return <SnapinKindPage kind={scope.kind} view={state.buffer!} onChange={edit} />
      default: throw new Error(`Unknown settings scope ${JSON.stringify(scope satisfies never)}`)
    }
  }

  return (
    <SettingsPage
      className="snapins-settings"
      header={(
        <SettingsPageHeader
          breadcrumb="Automation › Snap-ins"
          title={headerMeta.title}
          description={headerMeta.description}
        />
      )}
      footer={(
        <SettingsSaveBar
          dirty={dirty}
          saving={state.saving !== null}
          canSave={dirty}
          onDiscard={state.loaded !== null
            ? () => ports.dispatch({ input: "loaded", value: state.loaded! })
            : undefined}
          onSave={() => ports.dispatch({ input: "save" })}
        />
      )}
    >
      {state.problem && <p role="alert" className="jamat-configuration__problem">{state.problem}</p>}
      {page()}
    </SettingsPage>
  )
}
