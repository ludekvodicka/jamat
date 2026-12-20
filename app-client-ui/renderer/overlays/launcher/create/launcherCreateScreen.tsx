import { SessionTitle } from "../../../../../lib-orchestrator/sessionManager/records/sessionTitle"
import type { SessionSetupAgreement, SessionWorktreePreview } from "../../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { useEffect, useRef } from "react"

import { FlowCatalog } from "../flows/flowCatalog"
import { AgentGlyph } from "../../../sessions/agentGlyph"
import { ChoiceCard, ChoiceRow } from "../../../widgets/choiceCards"
import { LauncherLabels } from "../launcherLabels"
import "./create.css"
import type {
  CreateScreenInput,
  CreateScreenState,
  CreateSessionTarget,
  CreateType,
} from "./createScreenModel"
import { CreateScreenModel } from "./createScreenModel"
import { ExistingSessions } from "./existingSessions"

/**
 * The second screen: what starts, and how.
 *
 * A two-column form of choice cards. Every card is a button and every row also has its letter, and
 * both go through the same input, so a card and a key can never mean different things. What an
 * option refuses to do it says out loud beside itself instead of going quiet.
 */
export function LauncherCreateScreen(props: {
  state: CreateScreenState
  dispatch: (input: CreateScreenInput) => void
}): React.JSX.Element
{
  const { state, dispatch } = props
  const nameInput = useRef<HTMLInputElement | null>(null)
  // A card that opens on the name holds a proposed one (F3, Shift+F3): selected, the first key
  // typed replaces it and Enter keeps it.
  useEffect(() =>
  {
    if (state.field !== "name") return
    nameInput.current?.focus()
    nameInput.current?.select()
  }, [])
  /*
   * `N` marked the row and left the caret where it was, so the letters that followed went to the
   * key handler instead of into the field: `w` toggled the worktree, `n` marked the row again,
   * and the rest were dropped - while the footer advertised the key as "Name". The projects search
   * moves focus for the same reason.
   */
  useEffect(() =>
  {
    if (state.field !== "name") return
    const input = nameInput.current
    if (input === null || document.activeElement === input) return
    input.focus()
  }, [state.field])
  const preview = CreateScreenModel.worktreeLineOf(state)
  const worktreeRefusal = CreateScreenModel.worktreeRefusal(state)
  const startPreview = CreateScreenModel.worktreeStartOf(state)
  const isolation = CreateScreenModel.isolationOf(state)
  const agentRefusal = CreateScreenModel.agentRefusal(state)
  const existing = CreateScreenModel.typeOf(state).kind === "existing"
  // The session the chosen ROW acts on, and which of the two words applies to it. Null on every
  // other row of that list, and on a card that has since been moved off the list entirely.
  const acting = CreateScreenModel.actingOn(state)
  // Which rows are drawn is the model's answer, and the name is the one row that comes and goes:
  // only a fork founds a session that is still to be called something.
  const named = CreateScreenModel.fieldsOf(state).includes("name")
  // The fixed prefix the name is typed behind, which for a fork is the number PAIR.
  const token = CreateScreenModel.tokenLabelOf(state)
  const existingRefusal = existing ? CreateScreenModel.existingRefusal(state) : null
  const remote = CreateScreenModel.endpointOf(state.target) !== null
  const remoteRefusals = CreateScreenModel.remoteRefusals(state)
  const modelOptions = CreateScreenModel.modelOptionsOf(state)
  const modelRefusal = CreateScreenModel.modelRefusal(state)
  const modelNote = CreateScreenModel.modelNoteOf(state)
  const accountOptions = CreateScreenModel.accountOptionsOf(state)
  const types = CreateScreenModel.typesOf(state)
  const typeShortcuts = CreateScreenModel.typeShortcutsOf(types)

  return (
    <div className="jamat-launcher-create">
      <ChoiceRow label="Project" current={false}>
        <span className="jamat-launcher-create__path">
          {LauncherLabels.whereOf(state.binding)}
        </span>
      </ChoiceRow>

      {state.reference !== null && CreateScreenModel.typeOf(state).kind === "raw" && (
        <ChoiceRow label="Reference" current={false}>
          <span className="jamat-launcher-create__path">
            {SessionTitle.displayOf(state.reference.title)}
          </span>
          <p className="jamat-launcher-create__note">
            Starts with an initial prompt referencing this session so the agent loads its context and waits for instructions.
          </p>
        </ChoiceRow>
      )}

      {state.parent !== null && !existing && (
        <ChoiceRow label="Linked to" current={false}>
          <span className="jamat-launcher-create__path">
            {SessionTitle.displayOf(state.parent.title)}
          </span>
          <p className="jamat-launcher-create__note">
            The new session is linked under this session in the sessions tree.
          </p>
        </ChoiceRow>
      )}

      {/* No name row for anything opened out of the Continue list but a fork: a resume brings back
          the very session, which is already named, and a continue takes the conversation's own
          name. The card that renames one is the details dialog. */}
      {named && (
      <ChoiceRow label="Name" current={state.field === "name"}>
        {/* The number is not editable, so it is drawn beside the field rather than typed into it:
            putting it in the value would make backspace able to delete the thing that names the
            worktree. */}
        <span className="jamat-launcher-create__name">
          {token !== null && (
            <span className="jamat-launcher-create__token">{`${token} - `}</span>
          )}
          <input
            ref={nameInput}
            className="jamat-launcher-create__name-input"
            type="text"
            aria-label="Session name"
            placeholder={token === null ? "name this session" : "type to append a name"}
            value={state.name}
            onFocus={() => dispatch({ input: "nameFocus" })}
            onChange={(event) => dispatch({ input: "nameChanged", name: event.target.value })}
          />
        </span>
      </ChoiceRow>
      )}

      <ChoiceRow label="Agent" current={state.field === "agent"}>
        <div className="jamat-choice__cards">
          {(existing ? ["claude", "codex", "antigravity", "all"] as const : ["claude", "codex", "antigravity"] as const)
            .map((agentId) => (
            <ChoiceCard
              key={agentId}
              title={agentId === "all" ? "All" : LauncherLabels.agentLabelOf(agentId)}
              note={null}
              glyph={agentId === "all" ? "∗" : AgentGlyph.markOf(agentId)}
              glyphClass={agentId === "all"
                ? "jamat-choice__glyph"
                : `jamat-launcher__agent jamat-launcher__agent--${agentId}`}
              shortcut={agentId === "all" ? "*" : null}
              chosen={existing
                ? state.existingAgentFilter === agentId
                : state.agentId === agentId}
              refusal={agentRefusal}
              onChoose={() => agentId === "all"
                ? dispatch({ input: "chooseExistingAgent", agentId })
                : dispatch(existing
                    ? { input: "chooseExistingAgent", agentId }
                    : { input: "chooseAgent", agentId })}
            />
            ))}
        </div>
        {agentRefusal !== null && (
          <p className="jamat-launcher-create__refusal">{agentRefusal}</p>
        )}
      </ChoiceRow>

      <ChoiceRow label="Type" current={state.field === "type"}>
        <div className="jamat-choice__cards">
          {types.map((type, index) => (
            <ChoiceCard
              key={CreateTypes.keyOf(type)}
              title={CreateTypes.titleOf(type, remote)}
              note={CreateTypes.noteOf(type, remote)}
              glyph={CreateTypes.glyphOf(type)}
              shortcut={typeShortcuts[index]}
              chosen={index === state.typeIndex}
              refusal={CreateScreenModel.typeRefusal(state, type)}
              onChoose={() => dispatch({ input: "chooseType", index })}
            />
          ))}
        </div>
      </ChoiceRow>

      {/* A worktree on another computer is set up there, so the row that would ask is not drawn at
          all rather than drawn and refused; the remote card says what it left out in the list under
          the form. */}
      {!remote && !existing && (
      <ChoiceRow label="Isolation" current={state.field === "isolation"}>
        <div className="jamat-choice__cards">
          <ChoiceCard
            title="None"
            note="runs in the project directory"
            glyph="—"
            shortcut={CreateScreenModel.isolationShortcutOf("none")}
            chosen={isolation === "none"}
            refusal={null}
            onChoose={() => dispatch({ input: "chooseIsolation", worktree: false })}
          />
          <ChoiceCard
            title="Worktree"
            note="runs in its own worktree"
            glyph="◆"
            shortcut={CreateScreenModel.isolationShortcutOf("worktree")}
            chosen={isolation === "worktree"}
            refusal={worktreeRefusal}
            onChoose={() => dispatch({ input: "chooseIsolation", worktree: true })}
          />
          {state.sharedWorktree !== null && (
            <ChoiceCard
              title="Same worktree"
              note="runs beside the session it was opened on"
              glyph="◇"
              shortcut={CreateScreenModel.isolationShortcutOf("shared")}
              chosen={isolation === "shared"}
              refusal={null}
              onChoose={() => dispatch({ input: "chooseSharedWorktree" })}
            />
          )}
        </div>
        {isolation === "shared" && state.sharedWorktree !== null && (
          <p className="jamat-launcher-create__note">
            {"Runs in "}
            <code>{state.sharedWorktree}</code>
            {"; the worktree stays that session's, and its Finish decides what happens to it"}
          </p>
        )}
        {state.worktree && preview !== null && (
          <p className="jamat-launcher-create__note">
            {"Runs in "}
            <code>{preview.folder}</code>
            {preview.owner === null
              ? " of its product group, catalog project or directory, from HEAD"
              : <>{` of the ${WorktreeOwnerWords.of(preview.owner.kind)} `}<code>{preview.owner.dir}</code>{startPreview === null ? ", from HEAD" : ""}</>}
          </p>
        )}
        {state.worktree && startPreview !== null && (
          <div className="jamat-launcher-create__note" data-wt-preview-start="">
            <p>{startPreview.summary}</p>
            {startPreview.uncommitted.length > 0 && (
              <p data-wt-preview-uncommitted="">
                {"Not copied: "}
                <code>{startPreview.uncommitted.join(", ")}</code>
                {startPreview.uncommittedMore > 0 ? ` (+${startPreview.uncommittedMore} more)` : ""}
              </p>
            )}
          </div>
        )}
        {state.worktree && preview?.refusal !== undefined && (
          <p className="jamat-launcher-create__refusal">{preview.refusal}</p>
        )}
        {!state.worktree && worktreeRefusal !== null && (
          <p className="jamat-launcher-create__refusal">{worktreeRefusal}</p>
        )}
      </ChoiceRow>
      )}

      {/* Remote only: what a session started HERE runs on is this computer's own setting, and the
          row that would ask is the settings tab. On a remote card the offer is the target's, so it
          is asked for - and where that computer cannot answer, the row says so rather than going
          quiet, because a picker that is not drawn reads as one that was forgotten. */}
      {remote && !existing && (
      <ChoiceRow label="Model" current={state.field === "model"}>
        {modelOptions.length > 0 && (
          <select
            className="jamat-launcher-create__model"
            aria-label="Model on the target computer"
            value={state.modelId ?? ""}
            onChange={(event) => dispatch({
              input: "chooseModel",
              modelId: event.currentTarget.value === "" ? null : event.currentTarget.value,
            })}
          >
            {/* The prefix keeps the default line's key distinct from every id, including an
                empty one: these came off another computer and nothing here decides them. */}
            {modelOptions.map((option) => (
              <option
                key={option.id === null ? "target-default" : `id:${option.id}`}
                value={option.id ?? ""}
              >
                {option.label}
              </option>
            ))}
          </select>
        )}
        {modelNote !== null && (
          <p className="jamat-launcher-create__note">{modelNote}</p>
        )}
        {modelRefusal !== null && (
          <p className="jamat-launcher-create__refusal">{modelRefusal}</p>
        )}
        {CreateScreenModel.modelRetryable(state) && (
          <button
            className="jamat-launcher-create__model-retry"
            type="button"
            onClick={() => dispatch({ input: "retryDescribe" })}
          >
            Ask again
          </button>
        )}
      </ChoiceRow>
      )}

      {accountOptions.length > 1 && (
        <ChoiceRow label="Account" current={state.field === "account"}>
          <div className="jamat-choice__cards" role="group" aria-label="Account">
            {accountOptions.map((account, index) => (
              <ChoiceCard
                key={account.accountId}
                title={account.label}
                note={CreateScreenModel.accountNoteOf(account)}
                glyph={account.isMain ? "★" : "●"}
                shortcut={CreateScreenModel.accountShortcutOf(index)}
                chosen={account.accountId === state.accountId}
                refusal={null}
                onChoose={() => dispatch({ input: "chooseAccount", accountId: account.accountId })}
              />
            ))}
          </div>
          {!accountOptions.some(account => account.accountId === state.accountId) && (
            <p className="jamat-launcher-create__note">No account chosen: Main (default)</p>
          )}
        </ChoiceRow>
      )}

      {CreateScreenModel.accountReasonOf(state) && <p className="jamat-launcher-create__note">{CreateScreenModel.accountReasonOf(state)}</p>}

      {existing && (
        <ChoiceRow
          className="jamat-launcher-create__sessions-field"
          label="Existing sessions"
          current={state.field === "existingSessions"}
        >
          <ExistingSessions state={state} now={Date.now()} dispatch={dispatch} />
        </ChoiceRow>
      )}

      <div className="jamat-launcher__start">
        <button
          className="jamat-launcher__start-button"
          type="button"
          disabled={state.submitting || state.targetLost || existingRefusal !== null}
          title={existingRefusal ?? undefined}
          onClick={() => dispatch({ input: "activate" })}
        >
          {CreateTypes.submitLabelOf(CreateScreenModel.typeOf(state), acting)}
          <span className="jamat-launcher__key"> Enter</span>
        </button>
      </div>

      {state.targetLost && (
        <p className="jamat-launcher__error">
          {`${CreateScreenModel.targetNameOf(state.target)} is no longer connected. `
            + "Nothing can start on it until it is back."}
        </p>
      )}
      {state.submitError !== null && (
        <p className="jamat-launcher__error">
          <span className="jamat-launcher__code">{state.submitError.code}</span>
          {` ${state.submitError.detail}`}
        </p>
      )}
      {/* The one refusal a remote create can answer with a second press of the same key: the answer
          never arrived, so the request is repeated with the id it already used and the far side
          answers with what it decided the first time. */}
      {state.pendingCreate !== null && (
        <p className="jamat-launcher__note">
          {"Nothing was lost and nothing was doubled: Enter sends the same request again, "}
          {"and that computer answers with what it decided the first time."}
        </p>
      )}
      {state.submitError?.setup !== undefined && (
        <SetupAgreement setup={state.submitError.setup} dispatch={dispatch} />
      )}
      {state.submitting && (
        <p className="jamat-launcher__note">{existing ? "Opening…" : "Starting…"}</p>
      )}
      {remoteRefusals.length > 0 && (
        <ul className="jamat-launcher-create__refusals">
          {remoteRefusals.map((sentence) => (
            <li key={sentence} className="jamat-launcher-create__refusal">{sentence}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * The one refusal a person can answer from this screen. The commands are drawn verbatim and in the
 * order they run, because agreeing to a summary of somebody else's shell is not agreeing to anything:
 * this text is what the repository's `.worktree.json` asks to run in a fresh worktree.
 *
 * There is no key for it. Every other option here is reachable from the keyboard, and this one is
 * deliberately not - a keystroke that runs a foreign command is exactly what a habit turns into an
 * accident.
 */
function SetupAgreement(props: {
  setup: SessionSetupAgreement
  dispatch: (input: CreateScreenInput) => void
}): React.JSX.Element
{
  const { setup, dispatch } = props
  return (
    <div className="jamat-launcher__agreement">
      <p className="jamat-launcher__note">
        This project asks to run its own commands in the new worktree:
      </p>
      <ol className="jamat-launcher__commands">
        {setup.commands.map((command, index) => (
          <li key={`${index}:${command}`}><code>{command}</code></li>
        ))}
      </ol>
      <button
        className="jamat-launcher__acknowledge"
        type="button"
        onClick={() => dispatch({ input: "acknowledgeSetup" })}
      >
        I understand, run them
      </button>
    </div>
  )
}

/**
 * What each type card says. A flow's words are the flow's own, read from the catalog.
 *
 * Exported for the one line outside this file that has to say the same word: the launcher's key
 * legend names what Enter does, and a legend that disagrees with the button under it is the drift
 * this class exists to stop.
 */
export class CreateTypes
{
  static keyOf(type: CreateType): string
  {
    if (type.kind === "raw") return "raw"
    else if (type.kind === "shell") return "shell"
    else if (type.kind === "flow") return `flow:${type.flowId}`
    else if (type.kind === "existing") return "existing"
    else
      throw new Error(`Unknown create type: ${JSON.stringify(type)}`)
  }

  /**
   * `Continue/Fork` becomes `Continue` on a remote card, because a fork is not what the target does
   * with a reopen and a label that promised one would be promising the target's behaviour.
   */
  static titleOf(type: CreateType, remote: boolean): string
  {
    if (type.kind === "raw") return "Raw"
    else if (type.kind === "shell") return "Shell"
    else if (type.kind === "flow") return FlowCatalog.byId(type.flowId).title
    else if (type.kind === "existing") return remote ? "Continue" : "Continue/Fork"
    else
      throw new Error(`Unknown create type: ${JSON.stringify(type)}`)
  }

  static noteOf(type: CreateType, remote: boolean): string
  {
    if (type.kind === "raw") return "start the agent, type in the terminal"
    else if (type.kind === "shell") return "a plain terminal, no agent"
    else if (type.kind === "flow") return FlowCatalog.byId(type.flowId).description
    else if (type.kind === "existing")
      return remote
        ? "reopen a session that computer already keeps"
        : "resume ended sessions, fork running ones"
    else
      throw new Error(`Unknown create type: ${JSON.stringify(type)}`)
  }

  static glyphOf(type: CreateType): string
  {
    if (type.kind === "raw") return "❯_"
    else if (type.kind === "shell") return "$"
    else if (type.kind === "flow") return "≡"
    else if (type.kind === "existing") return "↳"
    else
      throw new Error(`Unknown create type: ${JSON.stringify(type)}`)
  }

  /**
   * What Enter does, in one word. Continue/Fork says both of its own words until a row is standing
   * under the cursor that settles which: the card opened on a running session forks it, and the one
   * opened on a stopped session brings that session back.
   */
  static submitLabelOf(type: CreateType, acting: CreateSessionTarget | null): string
  {
    if (type.kind === "flow") return "Configure"
    else if (type.kind === "existing")
    {
      if (acting === null) return "Continue/Fork"
      else if (acting.mode === "fork") return "Fork"
      else if (acting.mode === "resume") return "Resume"
      else
        throw new Error(`Unknown session mode: ${JSON.stringify(acting)}`)
    }
    else if (type.kind === "raw" || type.kind === "shell") return "Start"
    else
      throw new Error(`Unknown create type: ${JSON.stringify(type)}`)
  }
}

/** The owner of a worktree as the card names it. */
class WorktreeOwnerWords
{
  static of(owner: SessionWorktreePreview["owner"]): string
  {
    if (owner === "product") return "product group"
    else if (owner === "project") return "catalog project"
    else if (owner === "directory") return "directory"
    else throw new Error(`Unknown worktree owner: ${JSON.stringify(owner satisfies never)}`)
  }
}
