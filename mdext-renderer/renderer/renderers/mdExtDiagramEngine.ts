import type { RenderOptions } from '@viz-js/viz'

import { FileViewerLimits } from '../../../lib-orchestrator/fileViewer/fileViewerLimits'
import { ErrorText } from '../../../lib-orchestrator/shared/errorText'
import { JsonShape } from '../../../lib-orchestrator/shared/jsonShape'
import { MdExtGraphvizInk } from './mdExtGraphvizInk'

/** `screen` follows the workspace theme; `paper` is light, for a saved page, a PDF or a mail. */
export type MdExtDiagramSurface = 'screen' | 'paper'

interface MdExtDiagramEngineEntry {
  languages: readonly string[]
  maxSourceCharacters: number
  render(source: string, signal: AbortSignal | undefined, surface: MdExtDiagramSurface): Promise<string>
}

export class MdExtDiagramEngine {
  private static mermaidSequence = 0
  /**
   * One Graphviz heap for the window.
   *
   * `instance()` from `@viz-js/viz` is not a singleton factory - its `dist/viz.js` is
   * `Module().then(m => new Viz(m))` - so calling it per fence allocated a WASM heap per fence.
   * Kept here the way `FileHighlighter` keeps its one Shiki.
   */
  private static viz: Promise<{ renderString(source: string, options: RenderOptions): string }>
    | null = null
  private static mermaidQueue: Promise<unknown> = Promise.resolve()
  /** The light theme's colours for the tokens a Vega-Lite chart reads on `paper`. */
  private static readonly paperTokensConst: Readonly<Record<string, string>> = {
    '--color-text-1': '#1f2328',
    '--color-text-2': '#57606a',
    '--color-text-3': '#6e7781',
    '--color-border-hairline': '#d0d7de',
    '--color-border-frame': '#afb8c1',
  }
  private static readonly engines: readonly MdExtDiagramEngineEntry[] = [
    {
      languages: ['mermaid'],
      maxSourceCharacters: FileViewerLimits.diagramSourceCharacters,
      render: (source, signal, surface) => MdExtDiagramEngine.mermaid(source, signal, surface),
    },
    {
      languages: ['dot', 'gv', 'graphviz'],
      maxSourceCharacters: FileViewerLimits.diagramSourceCharacters,
      render: (source, _signal, surface) => MdExtDiagramEngine.dot(source, surface),
    },
    {
      languages: ['vega-lite', 'vegalite'],
      maxSourceCharacters: FileViewerLimits.diagramSourceCharacters,
      render: (source, _signal, surface) => MdExtDiagramEngine.vegaLite(source, surface),
    },
    {
      languages: ['archify'],
      maxSourceCharacters: FileViewerLimits.diagramSourceCharacters,
      render: (source) => MdExtDiagramEngine.archify(source),
    },
    {
      languages: ['svg'],
      maxSourceCharacters: FileViewerLimits.svgSourceCharacters,
      render: (source) => MdExtDiagramEngine.rawSvg(source),
    },
  ]

  /**
   * The text of an `.svg` file as a ```svg fence's source. A drawing saved by an editor starts with an
   * XML declaration, a doctype or a comment, and a fence must start at `<svg`.
   */
  static svgFile(text: string): string {
    return text.replace(/^\uFEFF?(?:\s*(?:<\?xml[^>]*\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->))*\s*/i, '')
  }

  static supports(language: string): boolean {
    return MdExtDiagramEngine.engines.some((engine) => engine.languages.includes(language))
  }

  static maxSourceCharacters(language: string): number {
    return MdExtDiagramEngine.engine(language).maxSourceCharacters
  }

  /**
   * `signal` is what a closed tab has to say. A diagram whose panel is gone used to keep its place
   * in the queue and render anyway, because the component only stopped LISTENING to the answer.
   */
  static render(language: string, source: string, signal?: AbortSignal, surface: MdExtDiagramSurface = 'screen'): Promise<string> {
    return MdExtDiagramEngine.engine(language).render(source, signal, surface)
  }

  private static engine(language: string): MdExtDiagramEngineEntry {
    const engine = MdExtDiagramEngine.engines.find((item) => item.languages.includes(language))
    if (!engine) throw new Error(`Unknown diagram engine: ${language}`)
    return engine
  }

  /**
   * One queue for the whole window, because mermaid keeps global state and two renders at once
   * corrupt each other. That is also what made a single wedged render fatal: rejection was handled,
   * a render that never RETURNS was not, and every mermaid diagram in every panel then waited on it
   * for the life of the process.
   *
   * The chain now waits on the BOUNDED promise, so the deadline frees it whatever the render does.
   */
  private static mermaid(source: string, signal: AbortSignal | undefined, surface: MdExtDiagramSurface): Promise<string> {
    const run = MdExtDiagramEngine.mermaidQueue.then(async () => {
      // Asked after the wait, not before it: a tab can be closed while this sits in the queue, and
      // the whole point is not to render for a panel that is gone.
      if (signal?.aborted) throw new Error('The diagram is no longer on screen')
      const { default: mermaid } = await import('mermaid')
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        suppressErrorRendering: true,
        theme: surface === 'paper' ? 'default' : 'dark',
        // Mermaid's default label is HTML inside a foreignObject, and the sanitizer forbids that
        // tag, so every label arrived empty. Native `text` is what survives the boundary.
        htmlLabels: false,
      })
      const id = `jamat-mdext-mermaid-${MdExtDiagramEngine.mermaidSequence++}`
      return (await mermaid.render(id, source)).svg
    })
    const bounded = MdExtDiagramEngine.withDeadline(run, 'mermaid')
    MdExtDiagramEngine.mermaidQueue = bounded.then(() => undefined, () => undefined)
    return bounded
  }

  /**
   * The work, or a refusal once the deadline is past - whichever comes first.
   *
   * The work is not cancelled, because a synchronous render cannot be; what is bounded is how long
   * anything WAITS for it.
   */
  private static withDeadline<T>(work: Promise<T>, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(
        () => reject(new Error(
          `The ${what} diagram did not finish within `
          + `${FileViewerLimits.diagramRenderMilliseconds} ms`)),
        FileViewerLimits.diagramRenderMilliseconds,
      )
      work.then(
        (value) => { window.clearTimeout(timer); resolve(value) },
        (reason: unknown) => { window.clearTimeout(timer); reject(reason as Error) },
      )
    })
  }

  /**
   * Graphviz paints black ink on a white page unless told otherwise, which on the dark workspace is
   * a white slab. The theme's colours go in as DEFAULT attributes, so a colour the source sets wins.
   * A label in that default ink over a fill it cannot be read on takes a contrasting ink afterwards.
   */
  private static async dot(source: string, surface: MdExtDiagramSurface): Promise<string> {
    if (MdExtDiagramEngine.viz === null)
      MdExtDiagramEngine.viz = import('@viz-js/viz').then(({ instance }) => instance())
    const ink = MdExtDiagramEngine.surfaceToken(surface, '--color-text-1')
    const line = MdExtDiagramEngine.surfaceToken(surface, '--color-text-3')
    const svg = (await MdExtDiagramEngine.viz).renderString(source, {
      format: 'svg',
      graphAttributes: { bgcolor: 'transparent', color: line, fontcolor: ink, fontname: 'Helvetica,Arial,sans-serif' },
      nodeAttributes: { color: line, fontcolor: ink, fontname: 'Helvetica,Arial,sans-serif' },
      edgeAttributes: { color: line, fontcolor: ink, fontname: 'Helvetica,Arial,sans-serif' },
    })
    return MdExtGraphvizInk.apply(svg, ink)
  }

  private static async vegaLite(source: string, surface: MdExtDiagramSurface): Promise<string> {
    const token = (name: string): string => MdExtDiagramEngine.surfaceToken(surface, name)
    let parsed: unknown
    try { parsed = JSON.parse(source) }
    catch { throw new Error('Invalid Vega-Lite JSON spec') }
    const spec = JsonShape.record(parsed)
    if (spec === null) throw new Error('Vega-Lite spec must be an object')
    const [vegaLite, vega, interpreter] = await Promise.all(
      [import('vega-lite'), import('vega'), import('vega-interpreter')])
    const userConfig = JsonShape.record(spec.config) ?? {}
    const themed = {
      ...spec,
      config: {
        background: 'transparent',
        ...userConfig,
        title: MdExtDiagramEngine.vegaSection(userConfig, 'title', {
          color: token('--color-text-1'),
          subtitleColor: token('--color-text-3'),
        }),
        axis: MdExtDiagramEngine.vegaSection(userConfig, 'axis', {
          labelColor: token('--color-text-2'),
          titleColor: token('--color-text-1'),
          gridColor: token('--color-border-hairline'),
          domainColor: token('--color-border-frame'),
          tickColor: token('--color-border-frame'),
        }),
        legend: MdExtDiagramEngine.vegaSection(userConfig, 'legend', {
          labelColor: token('--color-text-2'),
          titleColor: token('--color-text-1'),
        }),
        view: MdExtDiagramEngine.vegaSection(userConfig, 'view', {
          stroke: token('--color-border-frame'),
        }),
        text: MdExtDiagramEngine.vegaSection(userConfig, 'text', {
          color: token('--color-text-1'),
        }),
      },
    }
    const compiled = vegaLite.compile(
      themed as unknown as Parameters<typeof vegaLite.compile>[0],
    ).spec
    const loader = vega.loader()
    loader.load = () => Promise.reject(new Error('External resources are disabled'))
    loader.sanitize = () => Promise.reject(new Error('External resources are disabled'))
    // The interpreter, not Vega's default code generator: that one compiles every expression with
    // `new Function`, and the window CSP has no 'unsafe-eval'.
    const view = new vega.View(vega.parse(compiled, undefined, { ast: true }),
      { renderer: 'none', loader, expr: interpreter.expressionInterpreter })
    try { return await view.toSVG() }
    finally { view.finalize() }
  }

  /**
   * The two ceilings the vendored archify tree has none of, held here so that tree stays a plain
   * vendor copy.
   *
   * Every archify validator compares each PAIR of items to find overlapping boxes, and an item with
   * no `pos` has NaN coordinates where the overlap test answers true - so everything overlaps
   * everything. About 4 000 ids fit under the character cap and produce roughly 8 million sentences,
   * joined into one exception message and drawn into the DOM.
   */
  private static async archify(source: string): Promise<string> {
    let parsed: unknown
    try { parsed = JSON.parse(source) }
    catch { throw new Error('Invalid archify JSON spec') }
    MdExtDiagramEngine.assertDiagramItems(parsed)
    const { renderArchify } = await import('./archify/index')
    try { return renderArchify(parsed) }
    catch (error) { throw new Error(MdExtDiagramEngine.shortened(error)) }
  }

  /** Everything the spec declares, whatever the diagram type calls its arrays. */
  private static assertDiagramItems(parsed: unknown): void {
    const spec = JsonShape.record(parsed)
    if (spec === null) return
    let count = 0
    for (const value of Object.values(spec))
      if (Array.isArray(value)) count += value.length
    if (count > FileViewerLimits.diagramItemsMax)
      throw new Error(
        `The diagram declares ${count} items; at most `
        + `${FileViewerLimits.diagramItemsMax} are drawn`)
  }

  private static shortened(error: unknown): string {
    const message = ErrorText.of(error)
    if (message.length <= FileViewerLimits.diagramProblemCharacters) return message
    const kept = message.slice(0, FileViewerLimits.diagramProblemCharacters)
    return `${kept}\n... and ${message.length - kept.length} more characters`
  }

  private static async rawSvg(source: string): Promise<string> {
    const trimmed = source.trim()
    if (!/^<svg[\s>]/i.test(trimmed))
      throw new Error('SVG fence content must be an svg element')
    return trimmed
  }

  private static vegaSection(
    config: Record<string, unknown>,
    key: string,
    defaults: Record<string, unknown>,
  ): Record<string, unknown> {
    return { ...defaults, ...(JsonShape.record(config[key]) ?? {}) }
  }

  private static surfaceToken(surface: MdExtDiagramSurface, name: string): string {
    return surface === 'paper'
      ? MdExtDiagramEngine.paperTokensConst[name] ?? MdExtDiagramEngine.token(name)
      : MdExtDiagramEngine.token(name)
  }

  private static token(name: string): string {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  }
}
