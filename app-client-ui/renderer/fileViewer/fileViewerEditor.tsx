import { defaultKeymap, history, historyKeymap } from "@codemirror/commands"
import { HighlightStyle, LanguageDescription, bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language"
import { languages } from "@codemirror/language-data"
import { search, searchKeymap } from "@codemirror/search"
import { Compartment, EditorState } from "@codemirror/state"
import { EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view"
import { tags } from "@lezer/highlight"
import { useEffect, useLayoutEffect, useRef } from "react"

import "./fileViewerEditor.css"

const languageAliasesConst: Readonly<Record<string, string>> = {
  typescript: "TypeScript",
  tsx: "TSX",
  javascript: "JavaScript",
  jsx: "JSX",
  json: "JSON",
  jsonc: "JSON",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  java: "Java",
  python: "Python",
  go: "Go",
  rust: "Rust",
  php: "PHP",
  ruby: "Ruby",
  swift: "Swift",
  kotlin: "Kotlin",
  scala: "Scala",
  sql: "SQL",
  bash: "Shell",
  fish: "Shell",
  powershell: "PowerShell",
  bat: "Shell",
  yaml: "YAML",
  toml: "TOML",
  ini: "Properties",
  xml: "XML",
  html: "HTML",
  css: "CSS",
  scss: "SCSS",
  sass: "Sass",
  less: "Less",
  vue: "Vue",
  svelte: "HTML",
  astro: "HTML",
  graphql: "GraphQL",
  solidity: "C++",
  diff: "Diff",
  dockerfile: "Dockerfile",
  makefile: "Shell",
  cmake: "CMake",
  markdown: "Markdown",
}

const editorThemeConst = EditorView.theme({
  "&": {
    backgroundColor: "var(--color-background)",
    color: "var(--color-text-1)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--fs-base)",
    height: "100%",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.5",
    overflow: "auto",
  },
  ".cm-content": {
    caretColor: "var(--color-accent)",
    padding: "var(--space-2) 0",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--color-accent)",
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--terminal-selection)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--editor-active-line)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--editor-gutter-bg)",
    color: "var(--color-text-4)",
    borderRight: "1px solid var(--color-border-hairline)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--editor-active-line)",
    color: "var(--color-text-2)",
  },
  ".cm-panels": {
    backgroundColor: "var(--color-surface-raised)",
    color: "var(--color-text-1)",
    borderBottom: "1px solid var(--color-border-hairline)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--color-attention) 35%, transparent)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--color-attention)",
    color: "var(--color-background)",
  },
}, { dark: true })

const highlightStyleConst = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.definitionKeyword], color: "var(--syntax-keyword)" },
  { tag: [tags.string, tags.special(tags.string)], color: "var(--syntax-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--syntax-number)" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: [tags.typeName, tags.className, tags.namespace], color: "var(--syntax-type)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--syntax-function)" },
  { tag: [tags.variableName, tags.definition(tags.variableName)], color: "var(--syntax-variable)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--syntax-property)" },
  { tag: [tags.operator, tags.punctuation], color: "var(--syntax-operator)" },
  { tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3], color: "var(--syntax-heading)", fontWeight: "600" },
  { tag: [tags.tagName], color: "var(--syntax-tag)" },
  { tag: [tags.meta, tags.processingInstruction], color: "var(--syntax-meta)" },
  { tag: [tags.invalid], color: "var(--syntax-invalid)" },
])

export function resolveEditorLanguage(language: string, fileName: string): LanguageDescription | null
{
  const aliased = languageAliasesConst[language.toLowerCase()]
  if (aliased !== undefined)
  {
    const byAlias = LanguageDescription.matchLanguageName(languages, aliased, true)
    if (byAlias !== null) return byAlias
  }
  if (language && language !== "text")
  {
    const byName = LanguageDescription.matchLanguageName(languages, language, true)
    if (byName !== null) return byName
  }
  return LanguageDescription.matchFilename(languages, fileName)
}

export interface FileViewerEditorProps {
  initialText: string
  language: string
  fileName: string
  wrapLines?: boolean
  readOnly: boolean
  onChange: (text: string) => void
  onSave: () => void
  onActiveLineChange?: (line: number) => void
}

export default function FileViewerEditor(props: FileViewerEditorProps): React.JSX.Element
{
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const languageCompartment = useRef(new Compartment())
  const readOnlyCompartment = useRef(new Compartment())
  const wrapCompartment = useRef(new Compartment())
  const onChangeRef = useRef(props.onChange)
  const onSaveRef = useRef(props.onSave)
  const onActiveLineRef = useRef(props.onActiveLineChange)

  useLayoutEffect(() =>
  {
    onChangeRef.current = props.onChange
    onSaveRef.current = props.onSave
    onActiveLineRef.current = props.onActiveLineChange
  })

  useEffect(() =>
  {
    const parent = hostRef.current
    if (parent === null) return
    const state = EditorState.create({
      doc: props.initialText,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        history(),
        indentOnInput(),
        bracketMatching(),
        search({ top: true }),
        editorThemeConst,
        syntaxHighlighting(highlightStyleConst),
        languageCompartment.current.of([]),
        readOnlyCompartment.current.of([
          EditorState.readOnly.of(props.readOnly),
          EditorView.editable.of(!props.readOnly),
        ]),
        wrapCompartment.current.of(props.wrapLines ? EditorView.lineWrapping : []),
        keymap.of([
          {
            key: "Mod-s",
            preventDefault: true,
            run: () =>
            {
              onSaveRef.current()
              return true
            },
          },
          ...searchKeymap,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((update) =>
        {
          if (update.docChanged) onChangeRef.current(update.state.doc.toString())
          if (update.selectionSet || update.docChanged)
            onActiveLineRef.current?.(update.state.doc.lineAt(update.state.selection.main.head).number)
        }),
      ],
    })
    const view = new EditorView({ state, parent })
    viewRef.current = view
    view.focus()
    return () =>
    {
      view.destroy()
      viewRef.current = null
    }
  }, [props.initialText])

  useEffect(() =>
  {
    const view = viewRef.current
    if (view === null) return
    view.dispatch({
      effects: readOnlyCompartment.current.reconfigure([
        EditorState.readOnly.of(props.readOnly),
        EditorView.editable.of(!props.readOnly),
      ]),
    })
  }, [props.readOnly])

  useEffect(() =>
  {
    const view = viewRef.current
    if (view === null) return
    view.dispatch({
      effects: wrapCompartment.current.reconfigure(props.wrapLines ? EditorView.lineWrapping : []),
    })
  }, [props.wrapLines])

  useEffect(() =>
  {
    const view = viewRef.current
    if (view === null) return
    const description = resolveEditorLanguage(props.language, props.fileName)
    if (description === null)
    {
      view.dispatch({ effects: languageCompartment.current.reconfigure([]) })
      return
    }
    let alive = true
    void description.load().then((support) =>
    {
      if (!alive || viewRef.current !== view) return
      view.dispatch({ effects: languageCompartment.current.reconfigure(support) })
    }).catch(() => undefined)
    return () => { alive = false }
  }, [props.language, props.fileName])

  return (
    <div
      ref={hostRef}
      className="file-viewer-editor-host"
      data-own-escape="true"
      aria-label={`Editing ${props.fileName}`}
    />
  )
}
