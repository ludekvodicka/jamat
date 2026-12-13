/**
 * One titled card block inside a settings screen.
 *
 * `className` sits on the SAME `<section>` element as `jamat-configuration__section` so existing
 * tab selectors and tests continue to match cleanly.
 */
export function ConfigurationSection(props: {
  title: string
  description?: string
  headerAction?: React.ReactNode
  tone?: "default" | "accent"
  className?: string
  children: React.ReactNode
}): React.JSX.Element
{
  const classes = [
    "jamat-configuration__section",
    props.tone === "accent" ? "jamat-configuration__section--accent" : "",
    props.className ?? "",
  ].filter(Boolean).join(" ")
  return (
    <section className={classes}>
      <div className="jamat-configuration__section-head">
        <div className="jamat-configuration__section-heading">
          <h3 className="jamat-configuration__section-title">{props.title}</h3>
          {props.description && (
            <p className="jamat-configuration__section-description">{props.description}</p>
          )}
        </div>
        {props.headerAction && (
          <div className="jamat-configuration__section-action">{props.headerAction}</div>
        )}
      </div>
      {props.children}
    </section>
  )
}
