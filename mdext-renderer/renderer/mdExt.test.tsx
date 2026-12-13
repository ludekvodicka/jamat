import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FileViewerLimits } from '../../lib-orchestrator/fileViewer/fileViewerLimits'
import { MarkdownTaskLines } from '../../lib-orchestrator/fileViewer/markdownTaskLines'
import { MdExtBudget } from './mdExtBudget'
import { MdExtDirectives } from './mdExtDirectives'
import { MdExtNames } from './mdExtNames'
import { MdExtRenderer } from './mdExtRenderer'
import { MdExtSecurity } from './mdExtSecurity'
import type { MdExtFileText } from './mdExt.types'
import { MdExtCode } from './renderers/mdExtCode'
import { MdExtDiagramEngine } from './renderers/mdExtDiagramEngine'
import { renderArchify } from './renderers/archify/index'

describe('mdext-renderer/renderer', () => {
  afterEach(cleanup)

  const noText = async (): Promise<MdExtFileText> => ({ ok: false, detail: 'no files' })

  const interactiveSource = '---\njamat: interactive\n---\n# Checks\n- [ ] Parent\n  - [x] Child\n'

  it.each([
    '- ```sh\n  npm test\n  ```\n\n- [ ] Real item',
    '- Example\n  ~~~\n  - [ ] Code\n  ~~~\n\n- [ ] Real item',
    '> ```\n> - [ ] Code\n\n- [ ] Real item',
    '- Parent\nlazy continuation\n    - [ ] Real item',
  ])('uses the same task lines after container fences: %s', (body) => {
    const source = '---\njamat: interactive\n---\n' + body
    const tasks = MarkdownTaskLines.parse(source), toggleTask = vi.fn()
    render(<MdExtRenderer resolveText={noText} source={source} resolveImage={async () => null} onLink={vi.fn()}
      interaction={{ enabled: true, toggleTask }} />)
    expect(screen.getAllByRole('checkbox')).toHaveLength(tasks.length)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Real item' }))
    expect(toggleTask).toHaveBeenCalledWith(tasks[0]!.line, true)
  })

  it('retains sanitized task state and enables native controls only with the opt-in and capability', () => {
    const resolveImage = async () => null, onLink = vi.fn(), toggleTask = vi.fn(), askAbout = vi.fn()
    const view = render(<MdExtRenderer resolveText={noText} source={interactiveSource} resolveImage={resolveImage} onLink={onLink} />)
    expect(view.container.querySelectorAll('li.task-list-item')).toHaveLength(2)
    expect(screen.getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked)).toEqual([false, true])
    for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled()
    expect(screen.queryByRole('button', { name: /Ask about/ })).toBeNull()

    view.rerender(<MdExtRenderer resolveText={noText} source={interactiveSource} resolveImage={resolveImage} onLink={onLink}
      interaction={{ enabled: true, toggleTask, askAbout }} />)
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes[0]).toHaveAccessibleName('Parent')
    expect(boxes[1]).toHaveAccessibleName('Child')
    fireEvent.click(boxes[1]!)
    expect(toggleTask).toHaveBeenLastCalledWith(6, false)
    fireEvent.click(boxes[0]!)
    expect(toggleTask).toHaveBeenLastCalledWith(5, true)
    fireEvent.click(screen.getByRole('button', { name: 'Ask about this item: Child' }))
    expect(askAbout).toHaveBeenCalledWith(6)
    expect(boxes[0]?.tagName).toBe('INPUT')
    expect((boxes[0] as HTMLInputElement).tabIndex).toBe(0)
    expect((screen.getByRole('button', { name: 'Ask about this item: Parent' }) as HTMLButtonElement).tabIndex).toBe(0)

    view.rerender(<MdExtRenderer resolveText={noText} source='- [ ] Plain' resolveImage={resolveImage} onLink={onLink}
      interaction={{ enabled: true, toggleTask, askAbout }} />)
    expect(screen.getByRole('checkbox')).toBeDisabled()
    expect(screen.queryByRole('button', { name: /Ask about/ })).toBeNull()
  })

  it('disables busy toggles and omits Ask when no target is supplied', () => {
    const toggleTask = vi.fn()
    render(<MdExtRenderer resolveText={noText} source={interactiveSource} resolveImage={async () => null} onLink={vi.fn()}
      interaction={{ enabled: false, toggleTask }} />)
    for (const box of screen.getAllByRole('checkbox')) {
      expect(box).toBeDisabled()
      fireEvent.click(box)
    }
    expect(toggleTask).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Ask about/ })).toBeNull()
  })

  it('keeps the drawn tree and focus when a confirmed task or busy state changes', () => {
    const resolveImage = async () => null, onLink = vi.fn(), toggleTask = vi.fn()
    const source = interactiveSource + '\n:::details[Keep open]\nContent\n:::\n\n```text\nCode\n```'
    const view = render(<MdExtRenderer resolveText={noText} source={source} resolveImage={resolveImage} onLink={onLink}
      interaction={{ enabled: true, toggleTask }} />)
    const details = view.container.querySelector('.mdext-details') as HTMLDetailsElement
    details.open = true
    const code = view.container.querySelector('.mdext-source-block')
    const checkbox = screen.getByRole('checkbox', { name: 'Parent' })
    checkbox.focus()
    view.rerender(<MdExtRenderer resolveText={noText} source={source.replace('[ ] Parent', '[x] Parent')}
      resolveImage={resolveImage} onLink={onLink} interaction={{ enabled: true, toggleTask }} />)
    expect(screen.getByRole('checkbox', { name: 'Parent' })).toBe(checkbox)
    expect(checkbox).toHaveFocus()
    expect(checkbox).toBeChecked()
    expect(view.container.querySelector('.mdext-details')).toBe(details)
    expect(details.open).toBe(true)
    expect(view.container.querySelector('.mdext-source-block')).toBe(code)
  })

  it('maps a loose task inside a blockquote to its own absolute line', () => {
    const toggleTask = vi.fn()
    render(<MdExtRenderer resolveText={noText} source={'---\njamat: interactive\n---\n> - [ ] Quoted\n>\n>   Paragraph\n'}
      resolveImage={async () => null} onLink={vi.fn()} interaction={{ enabled: true, toggleTask }} />)
    fireEvent.click(screen.getByRole('checkbox'))
    expect(toggleTask).toHaveBeenCalledWith(4, true)
  })

  /*
   * The per-call ceilings bound ONE fence: 64 KiB of source to highlight, 100 000 characters of
   * diagram spec (256 000 for raw SVG). Nothing bounded how many. A generated API report with 500 fences is 500
   * synchronous Shiki calls chained through the microtask queue with no yield, on the thread that
   * draws the terminal and the sessions tree as well.
   */
  /*
   * The confirmation timer had no cleanup, while the pattern with one is twenty lines above it in
   * the same component. A fence copied and then scrolled out of a long document left a timer holding
   * a setter for a tree that is gone.
   */
  it('clears the copy confirmation timer when the fence goes away', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.resolve() },
    })
    const cleared = vi.spyOn(window, 'clearTimeout')
    const view = render(<MdExtCode language="text" source="hello" highlight={false} />)

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument())
    const before = cleared.mock.calls.length

    view.unmount()

    expect(cleared.mock.calls.length).toBeGreaterThan(before)
    cleared.mockRestore()
  })

  it('gives one document a fixed number of highlighted fences and drawn diagrams', () => {
    const budget = new MdExtBudget()

    const highlighted = Array.from({ length: 200 }, (_, line) => budget.allowsHighlight(line))
    expect(highlighted.filter(Boolean)).toHaveLength(FileViewerLimits.highlightedFencesMax)
    expect(highlighted.slice(0, FileViewerLimits.highlightedFencesMax).every(Boolean)).toBe(true)

    const drawn = Array.from({ length: 200 }, (_, line) => budget.allowsDiagram(line))
    expect(drawn.filter(Boolean)).toHaveLength(FileViewerLimits.diagramsMax)

    // The two are counted apart: a document full of diagrams still highlights its fences.
    expect(new MdExtBudget().allowsHighlight(0)).toBe(true)
  })

  /*
   * Decided once per fence and remembered, or a re-render would move a fence in and out of the
   * budget while somebody read it - a diagram rendering again from the top each time.
   */
  it('gives the same fence the same answer however often it is asked', () => {
    const budget = new MdExtBudget()
    for (let line = 0; line < FileViewerLimits.diagramsMax; line += 1) budget.allowsDiagram(line)

    expect(budget.allowsDiagram(0)).toBe(true)
    expect(budget.allowsDiagram(0)).toBe(true)
    expect(budget.allowsDiagram(999)).toBe(false)
    expect(budget.allowsDiagram(999)).toBe(false)
  })

  /*
   * Its near-twin in `fileViewerContent` clears first. Keeping the previous block's HTML while the
   * new source highlighted put one text on screen and another behind Copy, and the remount that used
   * to hide it is gone.
   */
  it('does not leave the previous fence highlighted under a new source', async () => {
    const view = render(<MdExtCode language="ts" source="const first = 1" highlight />)
    // Drawn by shiki, which is the state that used to survive the source change.
    await waitFor(() => expect(view.container.querySelector('.mdext-code-shiki')).not.toBeNull())

    view.rerender(<MdExtCode language="ts" source="const second = 2" highlight />)

    // Immediately, before the new highlight comes back: the old text is gone and the new source is
    // on screen as plain text. Kept, the fence showed one text and Copy carried another.
    expect(view.container.textContent).not.toContain('const first = 1')
    expect(view.container.textContent).toContain('const second = 2')
    await waitFor(() => expect(view.container.querySelector('.mdext-code-shiki')).not.toBeNull())
  })

  it('keeps the V1 mdext blocks and five offline diagram families', () => {
    const onLink = vi.fn()
    const view = render(
      <MdExtRenderer resolveText={noText}
        source={'---\ntitle: Demo\n---\n:::warning[Watch]\nBody\n:::\n\n[bad](javascript:alert(1))'}
        resolveImage={() => Promise.resolve(null)}
        onLink={onLink}
      />,
    )
    expect(view.container.querySelector('.mdext-frontmatter')?.textContent).toContain('metadata')
    expect(view.container.querySelector('.mdext-callout-warning')?.textContent).toContain('Watch')
    expect(view.container.querySelector('.mdext-blocked-link')?.textContent).toBe('bad')
    fireEvent.click(view.getByText('bad'))
    expect(onLink).not.toHaveBeenCalled()
    for (const language of ['mermaid', 'dot', 'vega-lite', 'archify', 'svg'])
      expect(MdExtDiagramEngine.supports(language), language).toBe(true)
  })

  const newlineConst = String.fromCharCode(10)

  it('keeps the class of every callout and every chip tone past the sanitizer', () => {
    const source = [
      ...MdExtNames.calloutsConst
        .map((name) => [`:::${name}[Title]`, 'Body', ':::'].join(newlineConst)),
      '::status{build=passing review=pending release=blocked owner=someone}',
    ].join(`${newlineConst}${newlineConst}`)

    const view = render(
      <MdExtRenderer resolveText={noText} source={source} resolveImage={() => Promise.resolve(null)} onLink={vi.fn()} />,
    )

    for (const className of [...MdExtNames.calloutClassesConst, ...MdExtNames.chipClassesConst])
      expect(view.container.querySelector(`.${className}`), className).not.toBeNull()
  })

  it('draws an underscore in a status key as a space, keeping diacritics', () => {
    const view = render(
      <MdExtRenderer resolveText={noText} source={'::status{PDF_po_stránkách=ok anti-bot=žádný}'}
        resolveImage={() => Promise.resolve(null)} onLink={vi.fn()} />,
    )
    expect([...view.container.querySelectorAll('.mdext-status .mdext-chip')].map((chip) => chip.textContent))
      .toEqual(['PDF po stránkách: ok', 'anti-bot: žádný'])
  })

  it('reads a quoted status key, which the directive syntax itself refuses', () => {
    const view = render(
      <MdExtRenderer resolveText={noText} source={'::status{fáze=1 "PDF po stránkách"=ok \'blokátor\'="Agent Toolkit"}'}
        resolveImage={() => Promise.resolve(null)} onLink={vi.fn()} />,
    )
    expect([...view.container.querySelectorAll('.mdext-status .mdext-chip')].map((chip) => chip.textContent))
      .toEqual(['fáze: 1', 'PDF po stránkách: ok', 'blokátor: Agent Toolkit'])
  })

  it('leaves a status line inside a code fence as written', () => {
    const body = ['```', '::status{"a b"=ok}', '```', '::status{"c d"=ok}'].join('\n')
    expect(MdExtDirectives.source(body)).toBe(['```', '::status{"a b"=ok}', '```', '::status{c_d=ok}'].join('\n'))
  })

  it('renders every supported mdext directive and GFM extension', () => {
    const source = [
      ':::note[Note title]\nNote body\n:::',
      ':::tip[Tip title]\nTip body\n:::',
      ':::warning[Warning title]\nWarning body\n:::',
      ':::danger[Danger title]\nDanger body\n:::',
      ':::important[Important title]\nImportant body\n:::',
      ':::details[More]\nHidden body\n:::',
      '::status{build=passing review=pending release=blocked}',
      '| name | value |\n| --- | --- |\n| one | two |',
      '- [x] complete\n- [ ] open',
    ].join('\n\n')
    const view = render(
      <MdExtRenderer resolveText={noText}
        source={source}
        resolveImage={() => Promise.resolve(null)}
        onLink={() => undefined}
      />,
    )
    for (const kind of ['note', 'tip', 'warning', 'danger', 'important'])
      expect(view.container.querySelector(`.mdext-callout-${kind}`), kind).not.toBeNull()
    expect(view.container.querySelector('.mdext-details summary')?.textContent).toBe('More')
    expect(view.container.querySelectorAll('.mdext-status .mdext-chip')).toHaveLength(3)
    expect(view.container.querySelector('.mdext-chip-good')?.textContent).toBe('build: passing')
    expect(view.container.querySelector('.mdext-chip-warn')?.textContent).toBe('review: pending')
    expect(view.container.querySelector('.mdext-chip-bad')?.textContent).toBe('release: blocked')
    expect(view.container.querySelector('table')?.textContent).toContain('one')
    expect(view.container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2)
  })

  it('keeps a colon before a letter or digit as written in a table, prose and a callout title', () => {
    const source = [
      '| Start | End | Format | Command |\n|---|---|---|---|\n| 07:09 | 22:29 | h:mm | /pp:work |',
      'Run /pp:work at 9:59, formatted h:mm, then :a[label]{x=1}.',
      ':::note[Meeting at 07:09]\nBody\n:::',
    ].join('\n\n')
    const view = render(
      <MdExtRenderer resolveText={noText} source={source} resolveImage={() => Promise.resolve(null)} onLink={vi.fn()} />,
    )
    expect([...view.container.querySelectorAll('td')].map((cell) => cell.textContent))
      .toEqual(['07:09', '22:29', 'h:mm', '/pp:work'])
    expect(view.container.querySelector('p')?.textContent)
      .toBe('Run /pp:work at 9:59, formatted h:mm, then :a[label]{x=1}.')
    expect(view.container.querySelector('.mdext-callout-title')?.textContent).toBe('Meeting at 07:09')
  })

  describe('diagram directive', () => {
    const drawing = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" fill="currentColor">'
      + '<g data-node="backend"><rect width="4" height="4"/><text>AppBackend</text></g><script>alert(1)</script></svg>'
    const directive = (attributes: string) =>
      [`:::diagram{${attributes}}`, '```dot', 'digraph g { backend [label="AppBackend"]; }', '```', ':::'].join('\n')

    it('draws the SVG file inline, sanitized, and toggles to the DOT model', async () => {
      const resolveText = vi.fn(async (): Promise<MdExtFileText> => ({ ok: true, text: drawing }))
      const view = render(<MdExtRenderer resolveText={resolveText} resolveImage={async () => null} onLink={vi.fn()}
        source={`# Doc\n\n${directive('src="doc.diagrams/01-project.svg" kind="project"')}`} />)
      await waitFor(() => expect(view.container.querySelector('.mdext-diagram-svg [data-node="backend"]')).not.toBeNull())
      expect(resolveText).toHaveBeenCalledExactlyOnceWith('doc.diagrams/01-project.svg')
      const wrapper = view.container.querySelector('.mdext-diagram-directive')!
      expect(wrapper.getAttribute('data-file-line-start')).toBe('3')
      expect(wrapper.querySelector('.mdext-diagram-directive-kind')?.textContent).toBe('project')
      expect(wrapper.innerHTML).not.toContain('<script')
      // The model is not laid out while the drawing is on screen.
      expect(wrapper.querySelector('.mdext-diagram-dot, .mdext-source-block')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Model' }))
      expect(screen.getByRole('button', { name: 'Model' }).getAttribute('aria-pressed')).toBe('true')
      expect(wrapper.querySelector('.mdext-diagram-svg')).toBeNull()
      expect(wrapper.querySelector('.mdext-source-block')).not.toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'SVG' }))
      await waitFor(() => expect(wrapper.querySelector('.mdext-diagram-svg [data-node="backend"]')).not.toBeNull())
    })

    it('draws only the model when the directive names no file', () => {
      const resolveText = vi.fn(noText)
      const view = render(<MdExtRenderer resolveText={resolveText} resolveImage={async () => null} onLink={vi.fn()}
        source={directive('kind="modules"')} />)
      expect(view.container.querySelector('.mdext-diagram-directive .mdext-source-block')).not.toBeNull()
      expect(screen.queryByRole('group', { name: 'Diagram view' })).toBeNull()
      expect(resolveText).not.toHaveBeenCalled()
    })

    it('shows a short note and the model when the file cannot be read', async () => {
      const resolveText = vi.fn(async (): Promise<MdExtFileText> => ({ ok: false, detail: 'The file does not exist' }))
      const view = render(<MdExtRenderer resolveText={resolveText} resolveImage={async () => null} onLink={vi.fn()}
        source={directive('src="doc.diagrams/02-gone.svg"')} />)
      await waitFor(() => expect(screen.getByRole('note').textContent).toBe('Diagram file doc.diagrams/02-gone.svg: The file does not exist'))
      expect(view.container.querySelector('.mdext-diagram-directive .mdext-source-block')).not.toBeNull()
      expect(screen.queryByRole('group', { name: 'Diagram view' })).toBeNull()
    })

    it.each(['https://example.test/a.svg', '//host/a.svg', 'file:///C:/a.svg'])('never asks for a file named %s', (src) => {
      const resolveText = vi.fn(noText)
      render(<MdExtRenderer resolveText={resolveText} resolveImage={async () => null} onLink={vi.fn()} source={directive(`src="${src}"`)} />)
      expect(screen.getByRole('note').textContent).toContain('only a file beside the document is allowed')
      expect(resolveText).not.toHaveBeenCalled()
    })

    it('draws a saved drawing that starts with an XML declaration and a comment', async () => {
      const saved = '\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generator: editor -->\n<!DOCTYPE svg>\n' + drawing
      const view = render(<MdExtRenderer resolveText={async () => ({ ok: true, text: saved })} resolveImage={async () => null}
        onLink={vi.fn()} source={directive('src="a.svg"')} />)
      await waitFor(() => expect(view.container.querySelector('.mdext-diagram-svg [data-node="backend"]')).not.toBeNull())
    })

    it('counts the drawing against the document diagram budget', async () => {
      const fences = Array.from({ length: FileViewerLimits.diagramsMax }, () => '```svg\n<svg xmlns="http://www.w3.org/2000/svg"/>\n```').join('\n\n')
      render(<MdExtRenderer resolveText={async () => ({ ok: true, text: drawing })} resolveImage={async () => null}
        onLink={vi.fn()} source={`${fences}\n\n${directive('src="a.svg"')}`} />)
      await waitFor(() => expect(screen.getByText('svg: This document draws its first diagrams only; here is the source')).not.toBeNull())
    })
  })

  it('renders all five archify diagram types to SVG', () => {
    const diagrams = [
      {
        schema_version: 1,
        diagram_type: 'architecture',
        meta: { title: 'Architecture', viewBox: [360, 240] },
        components: [
          { id: 'web', type: 'frontend', label: 'Web', pos: [40, 80], size: [80, 50] },
          { id: 'api', type: 'backend', label: 'API', pos: [220, 80], size: [80, 50] },
        ],
        boundaries: [],
        connections: [{ from: 'web', to: 'api' }],
      },
      {
        schema_version: 1,
        diagram_type: 'workflow',
        meta: { title: 'Workflow' },
        lanes: [{ id: 'main', label: 'Main' }],
        nodes: [
          { id: 'start', lane: 'main', col: 0, type: 'frontend', label: 'Start' },
          { id: 'finish', lane: 'main', col: 3, type: 'backend', label: 'Finish' },
        ],
        edges: [{ from: 'start', to: 'finish' }],
      },
      {
        schema_version: 1,
        diagram_type: 'sequence',
        meta: { title: 'Sequence', viewBox: [360, 360] },
        participants: [
          { id: 'user', type: 'external', label: 'User' },
          { id: 'api', type: 'backend', label: 'API' },
        ],
        messages: [{ from: 'user', to: 'api', y: 200, label: 'call' }],
      },
      {
        schema_version: 1,
        diagram_type: 'dataflow',
        meta: { title: 'Data flow', viewBox: [500, 400] },
        stages: [{ label: 'Input' }, { label: 'Output' }],
        nodes: [
          { id: 'source', type: 'frontend', label: 'Source', stage: 0, row: 0 },
          { id: 'sink', type: 'database', label: 'Sink', stage: 1, row: 0 },
        ],
        flows: [{ from: 'source', to: 'sink', label: 'data' }],
      },
      {
        schema_version: 1,
        diagram_type: 'lifecycle',
        meta: { title: 'Lifecycle', viewBox: [980, 660] },
        lanes: [{ id: 'main', label: 'Main' }],
        states: [
          { id: 'start', type: 'start', label: 'Start', lane: 'main', col: 0 },
          { id: 'done', type: 'success', label: 'Done', lane: 'main', col: 2 },
        ],
        transitions: [{ from: 'start', to: 'done' }],
      },
    ]
    for (const diagram of diagrams) {
      const svg = renderArchify(diagram)
      expect(svg, diagram.diagram_type).toMatch(/^\s*<svg\b/)
      expect(svg, diagram.diagram_type).toContain(diagram.meta.title)
    }
  })

  it('centers un-offset labels on straight vertical archify connections without breaking explicit labelDy', () => {
    const downSvg = renderArchify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Vertical pipeline', viewBox: [940, 260] },
      components: [
        { id: 'dto', type: 'frontend', label: '31 *.dto.ts (*Schemas + z.infer)', pos: [30, 50], size: [230, 64] },
        { id: 'routes', type: 'backend', label: 'app/llmRoutes/*.ts (159 routes)', pos: [350, 50], size: [230, 64] },
        { id: 'schemas', type: 'cloud', label: 'AdminAgentChatSchemas (startup cache)', pos: [670, 50], size: [240, 64] },
        { id: 'webs', type: 'frontend', label: 'WebMirabiaAdmin + WebMirabiaApp', pos: [30, 165], size: [230, 64] },
        { id: 'agent', type: 'database', label: 'routes.describe + operation_describe', pos: [670, 165], size: [240, 64] },
      ],
      connections: [
        { from: 'dto', to: 'routes', label: 'z.ZodType', variant: 'emphasis' },
        { from: 'routes', to: 'schemas', label: 'configLlm', variant: 'emphasis' },
        { from: 'schemas', to: 'agent', label: 'JSON Schema', variant: 'emphasis' },
        { from: 'dto', to: 'webs', label: 'exportTypes.ts', variant: 'default' },
      ],
    })
    expect(downSvg).toContain('>JSON Schema</text>')
    expect(downSvg).toContain('>exportTypes.ts</text>')
    expect(downSvg).toContain('x="790" y="142.5"')
    expect(downSvg).toContain('x="145" y="142.5"')

    const upAndOffsetSvg = renderArchify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Upward and explicit offset', viewBox: [640, 420] },
      components: [
        { id: 'top', type: 'cloud', label: 'Top', pos: [40, 60], size: [140, 60] },
        { id: 'bottom', type: 'backend', label: 'Bottom', pos: [40, 200], size: [140, 60] },
        { id: 'cdn', type: 'cloud', label: 'CDN', pos: [280, 60], size: [140, 60] },
        { id: 's3', type: 'cloud', label: 'S3', pos: [280, 200], size: [140, 60] },
      ],
      connections: [
        { from: 'bottom', to: 'top', label: 'upward' },
        { from: 'cdn', to: 's3', label: 'static', fromSide: 'bottom', toSide: 'top', labelDy: 58 },
      ],
    })
    expect(upAndOffsetSvg).toContain('>upward</text>')
    expect(upAndOffsetSvg).toContain('x="110" y="163"')
    expect(upAndOffsetSvg).toContain('>static</text>')
    expect(upAndOffsetSvg).toContain('x="350" y="168"')
  })

  it('wraps long multi-word archify labels into tspan lines, clears the legend, and still rejects overflowing boxes', () => {
    const planSvg = renderArchify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: {
        title: 'Třívrstvý model projektů a role BuildTools',
        viewBox: [980, 310],
      },
      components: [
        { id: 'tools', type: 'cloud', label: 'BuildTools (cli-v2)', pos: [360, 18], size: [260, 58] },
        { id: 'v2', type: 'backend', label: 'Stack v2 (app-v2, web-v2, electron-v2): plný runtime + generovaný toolchain', pos: [20, 145], size: [290, 74] },
        { id: 'lite', type: 'frontend', label: 'Stack Lite (lite-ts, lite-electron, lite-python-qt): jednotný dev toolchain + volné runtime knihovny', pos: [340, 145], size: [300, 74] },
        { id: 'scratch', type: 'external', label: 'Scratch / Research (Personal, research*): bez platformy a bez deploye', pos: [670, 145], size: [290, 74] },
        { id: 'gh', type: 'security', label: 'Public GitHub / npm: 100% samostatné bez platformy', pos: [340, 248], size: [300, 48] },
      ],
      connections: [
        { from: 'tools', to: 'v2', label: 'generuje', variant: 'emphasis' },
        { from: 'tools', to: 'lite', label: 'audituje', variant: 'security' },
        { from: 'lite', to: 'gh', label: 'public-safe', variant: 'dashed' },
      ],
    })
    const safePlanSvg = MdExtSecurity.svg(planSvg)
    expect(safePlanSvg).toMatch(/^<svg\b/)
    expect(safePlanSvg).toContain('viewBox="0 0 980 344"')
    expect(safePlanSvg).toContain('>BuildTools (cli-v2)</text>')
    expect(safePlanSvg).toContain('<tspan x="165" dy="0">Stack v2 (app-v2, web-v2, electron-v2):</tspan><tspan x="165" dy="14">plný runtime + generovaný toolchain</tspan>')
    expect(safePlanSvg).toContain('<tspan x="490" dy="0">Public GitHub / npm: 100%</tspan><tspan x="490" dy="14">samostatné bez platformy</tspan>')
    expect(safePlanSvg).toContain('y="315"')

    const contractsSvg = MdExtSecurity.svg(renderArchify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Shared contracts', viewBox: [940, 260] },
      components: [
        { id: 'comp', type: 'cloud', label: '<Group>/components/contracts/ (zod@4 *Schemas + z.infer, *ApiRoutes, *Const)', pos: [265, 20], size: [410, 62] },
        { id: 'srv', type: 'backend', label: 'Srv<Product>Backend (@components/contracts/*)', pos: [30, 155], size: [270, 64] },
      ],
      connections: [{ from: 'comp', to: 'srv', label: 'tsx + hook', variant: 'emphasis' }],
    }))
    expect(contractsSvg).toContain('&lt;Group&gt;/components/contracts/')
    expect(contractsSvg).toContain('<tspan x="165" dy="0">Srv&lt;Product&gt;Backend</tspan><tspan x="165" dy="14">(@components/contracts/*)</tspan>')

    const workflowSvg = renderArchify({
      schema_version: 1,
      diagram_type: 'workflow',
      meta: { title: 'Wrapped workflow' },
      lanes: [{ id: 'main', label: 'Main' }],
      nodes: [
        { id: 'a', lane: 'main', col: 0, type: 'frontend', label: 'Approval pipeline' },
        { id: 'b', lane: 'main', col: 3, type: 'backend', label: 'Deploy build' },
      ],
      edges: [{ from: 'a', to: 'b' }],
    })
    expect(workflowSvg).toContain('<tspan x="88" dy="0">Approval</tspan><tspan x="88" dy="13">pipeline</tspan>')

    expect(() => renderArchify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Too tall', viewBox: [400, 200] },
      components: [
        { id: 'tiny', type: 'backend', label: 'One two three four five six seven eight nine ten', pos: [40, 40], size: [120, 40] },
      ],
      connections: [],
    })).toThrow(/does not fit component "tiny"/)

    expect(() => renderArchify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Too wide token', viewBox: [400, 200] },
      components: [
        { id: 'narrow', type: 'backend', label: 'supercalifragilisticexpialidocioustoken', pos: [40, 40], size: [120, 80] },
      ],
      connections: [],
    })).toThrow(/does not fit component "narrow"/)
  })

  it('auto-fits sequence participant widths/timelines, resolves edge label collisions, and still rejects overlapping boxes', () => {
    const seqSvg = MdExtSecurity.svg(renderArchify({
      schema_version: 1,
      diagram_type: 'sequence',
      meta: { title: 'Zpráva v AI asistentovi', viewBox: [1000, 560] },
      participants: [
        { id: 'ui', type: 'frontend', label: 'AgentChatPanel' },
        { id: 'chat', type: 'backend', label: 'ModuleAgentChat' },
        { id: 'mgr', type: 'backend', label: 'ModuleAgentManager' },
        { id: 'llm', type: 'external', label: 'Claude' },
      ],
      messages: [
        { y: 150, from: 'ui', to: 'chat', label: 'chat.send' },
        { y: 188, from: 'chat', to: 'mgr', label: 'run(session)' },
        { y: 492, from: 'mgr', to: 'llm', label: 'pokyny+historie' },
      ],
    }))
    expect(seqSvg).toMatch(/^<svg\b/)
    expect(seqSvg).toContain('>ModuleAgentManager</text>')
    expect(seqSvg).toContain('>chat.send</text>')

    // Long label on a short horizontal gap would collide with the boxes at its midpoint, so the
    // solver moves it clear instead of failing the diagram.
    const dodgedSvg = renderArchify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Dodged label', viewBox: [320, 140] },
      components: [
        { id: 'a', type: 'frontend', label: 'Client', pos: [20, 40], size: [110, 60] },
        { id: 'b', type: 'backend', label: 'Server', pos: [170, 40], size: [110, 60] },
      ],
      connections: [{ from: 'a', to: 'b', label: 'authenticated HTTPS' }],
    })
    expect(dodgedSvg).toContain('>authenticated HTTPS</text>')

    // Truly overlapping boxes still fail validation (matching configs/testbed/tree/docs/broken.mdext).
    expect(() => renderArchify({
      schema_version: 1,
      diagram_type: 'architecture',
      meta: { title: 'Overlap' },
      components: [
        { id: 'a', type: 'backend', label: 'A', pos: [40, 40], size: [200, 80] },
        { id: 'b', type: 'backend', label: 'B', pos: [60, 60], size: [200, 80] },
      ],
      connections: [],
    })).toThrow(/less than 8px apart/)
  })

  /*
   * The image half of the pair the link half already had. Both mdExt tests passed
   * `resolveImage: () => null` and neither source held an image, so reducing the guard to
   * `value.trim() || null` - `data:`, `javascript:` and `//host/x` all reaching the resolver, which
   * is a main-process call taking a string a document author wrote - left every web suite green.
   */
  it('sends only a relative reference to the image resolver', async () => {
    const asked: string[] = []
    const view = render(
      <MdExtRenderer resolveText={noText}
        source={[
          '![data](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)',
          '![script](javascript:alert(1))',
          '![host](//example.test/x.png)',
          '![absolute](https://example.test/x.png)',
          '![relative](./pictures/x.png)',
        ].join('\n\n')}
        resolveImage={(reference) => {
          asked.push(reference)
          return Promise.resolve(null)
        }}
        onLink={vi.fn()}
      />,
    )

    expect(asked).toEqual(['./pictures/x.png'])
    // Four blocked, and each keeps its alt text so the reader sees something was there.
    expect([...view.container.querySelectorAll('.mdext-blocked-img')].map((node) => node.textContent))
      .toEqual(['data', 'script', 'host', 'absolute', 'relative'])
  })

  /*
   * The pair the component actually uses, rather than the renderer on its own: a label the engine
   * failed to escape makes invalid XML, and `MdExtSecurity.svg` answers `''` for that - so the
   * symptom of a broken escape is diagrams silently disappearing, not markup getting through.
   * Changing `esc` to `String(value ?? '')` left every web suite green, because the archify test
   * asserted `/^\s*<svg\b/` and `toContain(title)`, which almost any output satisfies.
   */
  it('keeps a diagram legible when its labels carry XML characters', async () => {
    const title = 'A & B <needs> "escaping"'
    const rendered = await MdExtDiagramEngine.render('archify', JSON.stringify({
      schema_version: 1,
      diagram_type: 'dataflow',
      meta: { title, viewBox: [500, 400] },
      stages: [{ label: 'In & out' }, { label: 'Done' }],
      nodes: [
        { id: 'source', type: 'frontend', label: '<script>', stage: 0, row: 0 },
        { id: 'sink', type: 'database', label: '"quoted"', stage: 1, row: 0 },
      ],
      flows: [{ from: 'source', to: 'sink', label: 'a & b' }],
    }))

    const safe = MdExtSecurity.svg(rendered)

    // Not empty: a label the two sides spell differently makes the XML unparseable, and this
    // method answers '' for that - a diagram that vanishes rather than one that leaks.
    expect(safe).toMatch(/^\s*<svg\b/)
    expect(safe).toContain('&amp;')
    expect(safe).not.toContain('<script>')
    const parsed = new DOMParser().parseFromString(safe, 'image/svg+xml')
    expect(parsed.querySelector('parsererror')).toBeNull()
    // The words survive for a reader, escaped rather than dropped.
    expect(parsed.documentElement.getAttribute('aria-label')).toContain(title)
    expect(parsed.documentElement.textContent).toContain('<script>')
    expect(parsed.documentElement.textContent).toContain('"quoted"')
  })

  it('keeps a mermaid diagram legible once the sanitizer has run', async () => {
    const raw = await MdExtDiagramEngine.render('mermaid', `flowchart TD
      A[Start] --> B{Choice}
      B --> C[End]
    `)
    // The labels have to be native text: the sanitizer forbids foreignObject, so an HTML label
    // reaches the page as an empty box.
    expect(raw).not.toContain('foreignObject')
    const safe = MdExtSecurity.svg(raw)
    expect(safe).toContain('Start')
    expect(safe).toContain('Choice')
    // Mermaid paints itself through one stylesheet that reaches for its own gradient. Dropping
    // the sheet over that url leaves every node filled the SVG default black.
    const style = safe.match(/<style>([^<]*)</)?.[1] ?? ''
    expect(style).toContain('.node rect')
    expect(style).toContain('url(#')
  }, 30_000)

  /**
   * The frame the answer goes into is sandboxed and inherits the app's CSP, so none of this could
   * have run anyway. It is checked here because that frame is one attribute away from allowing
   * scripts, and a sanitizer nobody measures is the half of a pair that quietly stops working.
   */
  it('takes what acts or fetches out of a whole page and leaves the page itself', () => {
    const safe = MdExtSecurity.page(
      '<html><head><base href="https://x/"><meta http-equiv="refresh" content="0;url=https://x">'
      + '<link rel="stylesheet" href="https://x/a.css"><style>.card{color:red}</style></head>'
      + '<body><h1 onclick="alert(1)">Report</h1><script>alert(1)</script>'
      + '<iframe src="https://x"></iframe><object data="x.swf"></object>'
      + '<a href="javascript:alert(1)">go</a><a href="https://x/page">out</a>'
      + '<p>Body text</p></body></html>',
    )

    expect(safe).not.toMatch(/script|iframe|object|<base|<meta|<link|onclick/i)
    // What a page IS survives: its own styling, its headings, its text and its ordinary links.
    expect(safe).toContain('.card{color:red}')
    expect(safe).toContain('Report')
    expect(safe).toContain('Body text')
    expect(safe).toContain('href="https://x/page"')
    expect(safe).not.toContain('javascript:')
  })

  it('sanitizes scripts, foreign objects and external SVG references', () => {
    const safe = MdExtSecurity.svg(
      '<svg><style>@import url(https://x)</style><script>alert(1)</script>'
      + '<foreignObject>x</foreignObject><image href="https://x"/>'
      + '<filter><feImage href="https://x"/></filter>'
      + '<style>.x{background-image:image-set("https://x")}</style>'
      + '<style>.y{fill:url(#grad)}</style>'
      + '<path onload="x" style="fill:url(https://x)"/><path marker-end="url(#arrow)"/>'
      + '<circle /></svg>',
    )
    expect(safe).not.toMatch(/script|foreignObject|feImage|image-set|https:|onload|@import/)
    expect(safe).toContain('marker-end="url(#arrow)"')
    expect(safe).toContain('.y{fill:url(#grad)}')
    expect(safe).toContain('circle')
  })
})
