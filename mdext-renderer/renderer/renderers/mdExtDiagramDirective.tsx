import { useEffect, useState, type ReactNode } from 'react'

import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import type { MdExtFileText } from '../mdExt.types'
import { MdExtSecurity } from '../mdExtSecurity'
import { MdExtDiagram } from './mdExtDiagram'
import { MdExtDiagramEngine } from './mdExtDiagramEngine'

type MdExtDiagramFile =
  | { state: 'loading' }
  | { state: 'ready'; text: string }
  | { state: 'failed'; detail: string }

/**
 * `:::diagram{src="<doc>.diagrams/NN-topic.svg" kind="…"}` around a ```dot model.
 *
 * The SVG file is drawn inline through the same path as a ```svg fence, so `currentColor` follows the
 * theme; **Model** draws the directive's own fence, which the document already holds as its child.
 * Without `src` the model is the picture. A file that cannot be read leaves a note and the model.
 */
export function MdExtDiagramDirective(props: {
  reference: string | null
  kind: string | null
  /** False past the document's budget: the SVG offers its source rather than being drawn. */
  allowed: () => boolean
  resolve(reference: string): Promise<MdExtFileText>
  lines: Record<string, number>
  children: ReactNode
}): React.JSX.Element {
  const reference = MdExtSecurity.relativeReference(props.reference ?? undefined)
  const [file, setFile] = useState<MdExtDiagramFile>({ state: 'loading' })
  const [view, setView] = useState<'svg' | 'model'>('svg')

  useEffect(() => {
    let alive = true
    setFile({ state: 'loading' })
    if (reference === null) return () => { alive = false }
    void props.resolve(reference)
      .then((answer) => {
        if (alive) setFile(answer.ok ? { state: 'ready', text: MdExtDiagramEngine.svgFile(answer.text) } : { state: 'failed', detail: answer.detail })
      })
      .catch((reason: unknown) => { if (alive) setFile({ state: 'failed', detail: ErrorText.of(reason) }) })
    return () => { alive = false }
  }, [props.resolve, reference])

  const kind = props.kind ? <span className="mdext-diagram-directive-kind">{props.kind}</span> : null
  if (props.reference === null)
    return <div className="mdext-diagram-directive" {...props.lines}>{props.children}</div>
  const refusal = reference === null ? 'only a file beside the document is allowed'
    : file.state === 'failed' ? file.detail : null
  if (refusal !== null)
    return (
      <div className="mdext-diagram-directive" {...props.lines}>
        <p className="mdext-diagram-directive-note" role="note">{kind}Diagram file {props.reference}: {refusal}</p>
        {props.children}
      </div>
    )
  return (
    <div className="mdext-diagram-directive" {...props.lines}>
      <div className="mdext-diagram-directive-head" role="group" aria-label="Diagram view">
        {kind}
        <button type="button" aria-pressed={view === 'svg'} onClick={() => setView('svg')}>SVG</button>
        <button type="button" aria-pressed={view === 'model'} onClick={() => setView('model')}>Model</button>
      </div>
      {view === 'model'
        ? props.children
        : file.state === 'ready'
          ? <MdExtDiagram language="svg" source={file.text} allowed={props.allowed()} />
          : <div className="mdext-diagram mdext-diagram-loading" role="status">Loading diagram...</div>}
    </div>
  )
}
