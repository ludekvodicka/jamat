import { useId } from "react"
import type {
  SnapinField,
  SnapinFormValue,
  SnapinKindValues,
  SnapinsSettings,
  SnapinsSettingsView,
} from "../../../../../../lib-orchestrator/snapins/snapinsApi.types"
import { SnapinFieldControl } from "../../../../snapins/snapinFields"
import { ConfigurationSection } from "../../configurationSection"
import { SettingsRow } from "../../settingsPrimitives"

const perfFieldMetaConst: Readonly<Record<string, { description: string; unit?: string }>> = {
  targetProjectDirectory: {
    description: "Absolute SVN working copy path; leave empty to keep items in the snap-in inbox.",
  },
  selfMsPerActiveHour: {
    description: "Minimum self-blocking time per active hour over a rolling 7-day window.",
    unit: "ms / hr",
  },
  maxSpanMs: {
    description: "Minimum single event-loop stall span to report.",
    unit: "ms",
  },
}

export function SnapinKindPage({ kind, view, onChange }: {
  kind: string
  view: SnapinsSettingsView
  onChange: (value: SnapinsSettings) => void
}): React.JSX.Element
{
  const idPrefix = useId()
  const definition = view.kinds.find((entry) => entry.kind === kind)
  if (!definition) return <p role="alert" className="jamat-settings-alert">The snap-in is unavailable.</p>
  const settings = view.settings

  const updateField = (fieldId: string, value: SnapinFormValue): void =>
  {
    onChange({
      ...settings,
      kinds: {
        ...settings.kinds,
        [kind]: { ...settings.kinds[kind], [fieldId]: kindValue(value) },
      },
    })
  }

  return (
    <ConfigurationSection
      title={definition.title}
      description={kind === "review-todos"
        ? "WT = Own worktree (isolated) · WC = Project working copy."
        : undefined}
    >
      {definition.fields.map((field) => (
        <KindField
          key={field.id}
          idPrefix={idPrefix}
          field={field}
          value={settings.kinds[kind]?.[field.id]}
          onChange={(value) => updateField(field.id, value)}
        />
      ))}
    </ConfigurationSection>
  )
}

function KindField({ idPrefix, field, value, onChange }: {
  idPrefix: string
  field: SnapinField
  value: SnapinKindValues[string] | undefined
  onChange: (value: SnapinFormValue) => void
}): React.JSX.Element
{
  const controlId = `${idPrefix}-${field.id}`
  if (field.kind === "choicePerRow")
  {
    const map = typeof value === "object" && value !== null && !Array.isArray(value)
      ? value
      : {}
    if (field.rows.length === 0)
    {
      return (
        <p className="snapins-settings__note">
          No catalog projects currently match this snap-in.
        </p>
      )
    }
    return (
      <div className="snapins-settings__kind-list" role="group" aria-label={field.label}>
        {field.rows.map((row) =>
        {
          const rowId = `${controlId}-${row.key}`
          const selected = map[row.key] ?? row.value
          return (
            <div key={row.key} className="snapins-settings__kind-row">
              <label className="snapins-settings__kind-path" htmlFor={rowId} title={row.label}>
                {row.label}
              </label>
              <select
                id={rowId}
                className="jamat-settings-select snapins-settings__kind-select"
                value={selected}
                onChange={(event) => onChange({ ...map, [row.key]: event.target.value })}
              >
                {field.options.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </div>
          )
        })}
      </div>
    )
  }

  const meta = perfFieldMetaConst[field.id]
  if (field.kind === "text")
  {
    const textValue = typeof value === "string" ? value : (field.value ?? "")
    return (
      <SettingsRow
        label={field.label}
        htmlFor={controlId}
        description={meta?.description}
        stacked
      >
        <input
          id={controlId}
          className="jamat-settings-input jamat-settings-input--mono snapins-settings__kind-text"
          type="text"
          value={textValue}
          onChange={(event) => onChange(event.target.value)}
        />
      </SettingsRow>
    )
  }

  if (field.kind === "number")
  {
    const numValue = typeof value === "number" ? value : (field.value ?? 0)
    return (
      <SettingsRow
        label={field.label}
        htmlFor={controlId}
        description={meta?.description}
      >
        <span className="jamat-settings-number">
          <input
            id={controlId}
            className="jamat-settings-input jamat-settings-number__input"
            type="number"
            min={field.min}
            max={field.max}
            value={numValue}
            onChange={(event) => onChange(Number(event.target.value))}
          />
          {meta?.unit && <span className="jamat-settings-number__unit">{meta.unit}</span>}
        </span>
      </SettingsRow>
    )
  }

  return <SnapinFieldControl field={field} value={value} onChange={onChange} />
}

function kindValue(value: SnapinFormValue): SnapinKindValues[string]
{
  if (typeof value === "boolean" || Array.isArray(value))
    throw new Error(`Unexpected snap-in settings value ${JSON.stringify(value)}`)
  return value
}
