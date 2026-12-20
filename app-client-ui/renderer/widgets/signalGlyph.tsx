import "./signalGlyph.css"

export function SignalGlyph(props: { glyph: string }): React.JSX.Element
{
  if (props.glyph === "■" || props.glyph === "□")
    return <span className="jamat-signal-square" data-filled={props.glyph === "■"}>{props.glyph}</span>
  // The square takes the same 6 px box as idle's, so it lines up with them; the link draws past it.
  // "▣" is the same mark with the square filled: unread, still waiting for linked sessions.
  if (props.glyph === "⧉" || props.glyph === "▣")
    return <span className="jamat-signal-linked" data-filled={props.glyph === "▣"}>
      {props.glyph}
      <svg viewBox="0 0 11 6" fill="none" aria-hidden="true">
        <rect x="0.5" y="0.5" width="5" height="5" stroke="currentColor" fill={props.glyph === "▣" ? "currentColor" : "none"} />
        <path d="M6 3h3" stroke="currentColor" />
        <rect x="9" y="2" width="2" height="2" fill="currentColor" />
      </svg>
    </span>
  if (props.glyph === "🧹")
    return <span className="jamat-signal-broom">
      {props.glyph}
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
        <path d="M13 2 8 8M6 7l4 4-4 3-4-4 4-3ZM4 10l3 3M6 9l3 3" />
      </svg>
    </span>
  return <>{props.glyph}</>
}
