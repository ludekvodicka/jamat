import { useEffect, useState } from "react"

import "./settingsPrimitives.css"

export type SettingsPillTone = "ok" | "accent" | "attention" | "danger" | "neutral"

/**
 * Shared scroll + sticky footer layout for every screen inside `ConfigurationOverlay`.
 * Keeps content width consistent and pins the save bar at the bottom of the viewport.
 */
export function SettingsPage(props: {
  className?: string
  wide?: boolean
  header?: React.ReactNode
  footer?: React.ReactNode
  overlay?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element
{
  const classes = [
    "jamat-settings-page",
    props.wide ? "jamat-settings-page--wide" : "",
    props.className ?? "",
  ].filter(Boolean).join(" ")
  return (
    <div className={classes}>
      <div className="jamat-settings-page__scroll">
        <div className="jamat-settings-page__content">
          {props.header}
          {props.children}
        </div>
      </div>
      {props.footer}
      {props.overlay}
    </div>
  )
}

export function SettingsPageHeader(props: {
  breadcrumb?: string
  title: string
  description: string
  action?: React.ReactNode
}): React.JSX.Element
{
  return (
    <header className="jamat-settings-header">
      <div className="jamat-settings-header__text">
        {props.breadcrumb && (
          <span className="jamat-settings-header__breadcrumb">{props.breadcrumb}</span>
        )}
        <h2 className="jamat-settings-header__title">{props.title}</h2>
        <p className="jamat-settings-header__description">{props.description}</p>
      </div>
      {props.action && <div className="jamat-settings-header__action">{props.action}</div>}
    </header>
  )
}

export function SettingsRow(props: {
  label: string
  htmlFor?: string
  description?: React.ReactNode
  nested?: boolean
  stacked?: boolean
  disabled?: boolean
  headAction?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element
{
  const classes = [
    "jamat-settings-row",
    props.stacked ? "jamat-settings-row--stacked" : "",
    props.nested ? "jamat-settings-row--nested" : "",
  ].filter(Boolean).join(" ")
  const labelClass = props.disabled
    ? "jamat-settings-row__label jamat-settings-row__label--disabled"
    : "jamat-settings-row__label"
  return (
    <div className={classes}>
      <div className="jamat-settings-row__head">
        <div className="jamat-settings-row__head-text">
          {props.htmlFor
            ? <label className={labelClass} htmlFor={props.htmlFor}>{props.label}</label>
            : <span className={labelClass}>{props.label}</span>}
          {props.description && (
            <span className="jamat-settings-row__description">{props.description}</span>
          )}
        </div>
        {props.headAction}
      </div>
      <div className="jamat-settings-row__control">{props.children}</div>
    </div>
  )
}

/**
 * Toggle switch rendered over a real `<input type="checkbox">` so keyboard, screen readers and
 * existing checkbox role queries continue to work without custom ARIA plumbing.
 */
export function SettingsSwitch(props: {
  id?: string
  checked: boolean
  disabled?: boolean
  ariaLabel?: string
  onChange: (checked: boolean) => void
}): React.JSX.Element
{
  return (
    <span className={props.disabled ? "jamat-settings-switch jamat-settings-switch--disabled" : "jamat-settings-switch"}>
      <input
        id={props.id}
        className="jamat-settings-switch__input"
        type="checkbox"
        checked={props.checked}
        disabled={props.disabled}
        aria-label={props.ariaLabel}
        onChange={(event) => props.onChange(event.target.checked)}
      />
      <span className="jamat-settings-switch__track" aria-hidden="true" />
    </span>
  )
}

export function SettingsStatusPill(props: {
  tone: SettingsPillTone
  dot?: boolean
  title?: string
  children: React.ReactNode
}): React.JSX.Element
{
  return (
    <span className={`jamat-settings-pill jamat-settings-pill--${props.tone}`} title={props.title}>
      {props.dot && <span className="jamat-settings-pill__dot" aria-hidden="true" />}
      {props.children}
    </span>
  )
}

export function SettingsInlineConfirm(props: {
  label: string
  message: string
  confirmLabel: string
  cancelLabel?: string
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}): React.JSX.Element
{
  return (
    <div className="jamat-settings-confirm" role="alertdialog" aria-label={props.label}>
      <p className="jamat-settings-confirm__text">{props.message}</p>
      <div className="jamat-settings-confirm__actions">
        <button
          className="jamat-configuration__button jamat-configuration__button--danger"
          type="button"
          disabled={props.busy}
          onClick={props.onConfirm}
        >
          {props.confirmLabel}
        </button>
        <button
          className="jamat-configuration__button"
          type="button"
          disabled={props.busy}
          onClick={props.onCancel}
        >
          {props.cancelLabel ?? "Cancel"}
        </button>
      </div>
    </div>
  )
}

export function SettingsDisclosure(props: {
  title: string
  meta?: string
  defaultOpen?: boolean
  children: React.ReactNode
}): React.JSX.Element
{
  const [open, setOpen] = useState(props.defaultOpen ?? false)
  return (
    <div className="jamat-settings-disclosure">
      <button
        className="jamat-settings-disclosure__trigger"
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <span>{open ? `▾ ${props.title}` : `▸ ${props.title}`}</span>
        {props.meta && <span className="jamat-settings-disclosure__meta">{props.meta}</span>}
      </button>
      {open && <div className="jamat-settings-disclosure__body">{props.children}</div>}
    </div>
  )
}

/**
 * Sticky bottom save bar for buffered screens, with `Ctrl+S` / `Cmd+S` save binding.
 */
export function SettingsSaveBar(props: {
  dirty: boolean
  saving: boolean
  canSave: boolean
  onSave: () => void
  saveLabel?: string
  savingLabel?: string
  onDiscard?: () => void
  discardLabel?: string
  onReset?: () => void
  resetLabel?: string
  resetDisabled?: boolean
  validationMessage?: string | null
  extraLeft?: React.ReactNode
  extraActions?: React.ReactNode
}): React.JSX.Element
{
  const { canSave, saving, onSave } = props
  useEffect(() =>
  {
    const onKeyDown = (event: KeyboardEvent): void =>
    {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "s")
      {
        event.preventDefault()
        if (canSave && !saving)
          onSave()
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [canSave, saving, onSave])

  return (
    <footer className="jamat-settings-savebar">
      <div className="jamat-settings-savebar__left">
        {props.validationMessage
          ? <SettingsStatusPill tone="danger">{props.validationMessage}</SettingsStatusPill>
          : props.dirty
            ? <SettingsStatusPill tone="attention" dot>Unsaved changes</SettingsStatusPill>
            : <span className="jamat-settings-savebar__status">All changes saved</span>}
        {props.extraLeft}
        {props.onReset && (
          <button
            className="jamat-configuration__button"
            type="button"
            disabled={props.resetDisabled ?? saving}
            onClick={props.onReset}
          >
            {props.resetLabel ?? "Reset to defaults"}
          </button>
        )}
      </div>
      <div className="jamat-configuration__actions">
        {props.extraActions}
        {props.onDiscard && props.dirty && (
          <button
            className="jamat-configuration__button"
            type="button"
            disabled={saving}
            onClick={props.onDiscard}
          >
            {props.discardLabel ?? "Discard"}
          </button>
        )}
        <button
          className="jamat-configuration__button jamat-configuration__button--primary"
          type="button"
          disabled={!canSave || saving}
          onClick={onSave}
        >
          {saving ? (props.savingLabel ?? "Saving…") : (props.saveLabel ?? "Save")}
        </button>
      </div>
    </footer>
  )
}

export function SettingsStatusFooter(props: {
  children: React.ReactNode
  actions?: React.ReactNode
}): React.JSX.Element
{
  return (
    <footer className="jamat-settings-footer-note">
      <span>{props.children}</span>
      {props.actions}
    </footer>
  )
}
