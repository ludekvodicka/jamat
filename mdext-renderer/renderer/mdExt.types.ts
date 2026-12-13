export interface MdExtRendererProps {
  source: string
  className?: string
  resolveImage(reference: string): Promise<string | null>
  /** The text of a file the document names relatively: the SVG of a `:::diagram{src=…}` directive. */
  resolveText(reference: string): Promise<MdExtFileText>
  onLink(reference: string): void
  interaction?: MdExtInteraction
}

export type MdExtFileText = { ok: true; text: string } | { ok: false; detail: string }

export interface MdExtInteraction {
  enabled: boolean
  toggleTask(line: number, checked: boolean): void
  askAbout?(line: number): void
}
