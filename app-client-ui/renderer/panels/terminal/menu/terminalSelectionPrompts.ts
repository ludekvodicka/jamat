import { AgentSettings } from "../../../../shared/agentSettings"
import { FileViewerPrompts } from "../../../fileViewer/fileViewerPrompts"

/** One request about the selected terminal text, offered in the menu of an agent's terminal. */
export interface TerminalSelectionPrompt {
  key: string
  label: string
  lead: string
}

/** The requests the terminal menu offers about selected text; the chosen one is sent to the agent at once. */
export class TerminalSelectionPrompts
{
  static readonly catalogConst: readonly TerminalSelectionPrompt[] = [
    { key: "explain", label: "Explain", lead: "Explain this in more detail:" },
    { key: "summarize", label: "Summarize", lead: "Summarize this briefly:" },
    { key: "fix", label: "Suggest a fix", lead: "Find the cause of this and suggest a fix:" },
  ]

  /** The agent language sentence follows the selection, so an answer comes in the configured language. */
  static promptOf(request: TerminalSelectionPrompt, selection: string, language: string | undefined): string
  {
    const text = FileViewerPrompts.clean(selection).trim()
    const separator = text.includes("\n") ? "\n\n" : " "
    return AgentSettings.appendLanguage(`${request.lead}${separator}${text}`, language, "\n\n")
  }
}
