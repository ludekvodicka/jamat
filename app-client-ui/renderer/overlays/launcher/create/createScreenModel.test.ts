import { describe, expect, it } from "vitest"
import type { AccountView } from "../../../../../lib-orchestrator/agentAccounts/agentAccountsApi.types"

import type {
  SessionCreateSpec,
} from "../../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import type {
  RemoteControlAgentDto,
} from "../../../../../lib-orchestrator/remoteControl/remoteControlApi.types"
import type { LauncherBinding } from "../launcherBinding"
import type { LauncherTarget } from "../launcherTarget"
import type {
  CreateSessionTarget,
  CreateScreenInput,
  CreateScreenState,
  CreateScreenStep,
  ExistingSessionSummary,
  RemoteExistingSession,
} from "./createScreenModel"
import { CreateScreenModel } from "./createScreenModel"

describe("app-client-ui/renderer/overlays/launcher/create/createScreenModel", () =>
{
  const mainAccount: AccountView = { agentId: "claude", accountId: "main", label: "Main", isMain: true,
    state: "active", identity: null, profileProblem: null }
  const secondAccount: AccountView = { ...mainAccount, accountId: "second", label: "Second", isMain: false }

  it("preselects the target recommendation, explains it and preserves an explicit main selection", () =>
  {
    const opened = CreateScreenModel.opened({ mode: "adHoc", path: "Q:/fixture" }).state
    const ready = CreateScreenModel.transition(opened, { input: "accountsLoaded", remoteEndpointId: null,
      accounts: [mainAccount, { ...secondAccount, defaultChoice: { noFreeAccount: false, resetsAt: "2026-10-28T12:00:00Z" } }] }).state
    expect(ready.accountId).toBe("second")
    expect(CreateScreenModel.accountReasonOf(ready)).toBe(`resets ${new Date("2026-10-28T12:00:00Z").toLocaleString()}`)
    const main = CreateScreenModel.transition(ready, { input: "chooseAccount", accountId: "main" }).state
    expect(CreateScreenModel.specOf(main, null).agent?.accountId).toBe("main")
    const reload = CreateScreenModel.transition(main, { input: "accountsLoaded", remoteEndpointId: null, accounts: ready.accounts }).state
    expect(reload.accountId).toBe("main")
    const exhausted = CreateScreenModel.transition(opened, { input: "accountsLoaded", remoteEndpointId: null,
      accounts: [{ ...mainAccount, defaultChoice: { noFreeAccount: true, resetsAt: null } }, secondAccount] }).state
    expect(CreateScreenModel.accountReasonOf(exhausted)).toBe("No account has free quota")
  })

  it("preselects a recommended quota route and starts its own agent on its model, without an account", () =>
  {
    const route: AccountView = { ...secondAccount, accountId: "antigravity", label: "Antigravity",
      route: { agentId: "antigravity", model: "claude-opus-5-5-high" }, defaultChoice: { noFreeAccount: false, resetsAt: null },
      quota: { sessionUsedPercent: 19, weeklyUsedPercent: 10, weeklyResetsAt: null } }
    const opened = CreateScreenModel.opened({ mode: "adHoc", path: "Q:/fixture" }).state
    const ready = CreateScreenModel.transition(opened, { input: "accountsLoaded", remoteEndpointId: null,
      accounts: [{ ...mainAccount, defaultChoice: { noFreeAccount: false, resetsAt: null } }, route] }).state
    expect(ready.accountId).toBe("antigravity")
    expect(CreateScreenModel.accountNoteOf(route)).toBe("recommended · 5h 19% · W 10% · runs claude-opus-5-5-high")
    expect(CreateScreenModel.specOf(ready, null).agent).toEqual({ agentId: "antigravity", mode: "new", model: "claude-opus-5-5-high" })
    const main = CreateScreenModel.transition(ready, { input: "chooseAccount", accountId: "main" }).state
    expect(CreateScreenModel.specOf(main, null).agent).toEqual({ agentId: "claude", mode: "new", accountId: "main" })
    const plain = CreateScreenModel.transition(opened, { input: "accountsLoaded", remoteEndpointId: null,
      accounts: [{ ...mainAccount, defaultChoice: { noFreeAccount: false, resetsAt: null } }, { ...route, defaultChoice: undefined }] }).state
    expect(plain.accountId).toBe("main")
  })

  it("notes each account card with the recommendation and its used share, and gives the chosen account its own reset", () =>
  {
    const second = { ...secondAccount, defaultChoice: { noFreeAccount: false, resetsAt: "2026-11-19T20:00:00Z" },
      quota: { sessionUsedPercent: 1.4, weeklyUsedPercent: 6, weeklyResetsAt: "2026-11-19T20:00:00Z" } }
    const main = { ...mainAccount, quota: { sessionUsedPercent: null, weeklyUsedPercent: 67, weeklyResetsAt: "2026-11-22T15:00:00Z" } }
    expect(CreateScreenModel.accountNoteOf(second)).toBe("recommended · 5h 1% · W 6%")
    expect(CreateScreenModel.accountNoteOf(main)).toBe("W 67%")
    expect(CreateScreenModel.accountNoteOf(mainAccount)).toBeNull()
    const opened = CreateScreenModel.opened({ mode: "adHoc", path: "Q:/fixture" }).state
    const ready = CreateScreenModel.transition(opened, { input: "accountsLoaded", remoteEndpointId: null, accounts: [main, second] }).state
    const onMain = CreateScreenModel.transition(ready, { input: "chooseAccount", accountId: "main" }).state
    expect(CreateScreenModel.accountReasonOf(onMain)).toBe(`resets ${new Date("2026-11-22T15:00:00Z").toLocaleString()}`)
  })

  it("accepts accounts only for the current target and leaves a refused peer on its default", () =>
  {
    const state = CreateScreenModel.opened({ mode: "adHoc", path: "Q:/fixture" },
      { target: { kind: "remote", remoteEndpointId: "peer", displayName: "Peer" } }).state
    expect(CreateScreenModel.transition(state, { input: "accountsLoaded", remoteEndpointId: null, accounts: [mainAccount, secondAccount] }).state).toBe(state)
    const ready = CreateScreenModel.transition(state, { input: "accountsLoaded", remoteEndpointId: "peer", accounts: [mainAccount, secondAccount] }).state
    const chosen = CreateScreenModel.transition(ready, { input: "chooseAccount", accountId: "second" }).state
    expect(CreateScreenModel.specOf(chosen, null).agent?.accountId).toBe("second")
    const refused = CreateScreenModel.transition(chosen, { input: "accountsLoaded", remoteEndpointId: "peer", accounts: [] }).state
    expect(CreateScreenModel.specOf(refused, null).agent).toEqual({ agentId: "claude", mode: "new" })
    expect(CreateScreenModel.fieldsOf(refused)).not.toContain("account")
  })


  it("leaves a single-account create unchanged and offers only active accounts of the selected agent", () =>
  {
    const loaded = (accounts: readonly AccountView[]) => CreateScreenModel.transition(
      CreateScreenModel.opened({ mode: "adHoc", path: "Q:/fixture" }).state, { input: "accountsLoaded", remoteEndpointId: null, accounts }).state
    const single = loaded([mainAccount])
    expect(CreateScreenModel.fieldsOf(single)).not.toContain("account")
    expect(CreateScreenModel.specOf(single, null).agent).toEqual({ agentId: "claude", mode: "new" })
    const state = loaded([mainAccount, secondAccount, { ...secondAccount, accountId: "pending", state: "pending-login" },
      { ...secondAccount, accountId: "disabled", state: "disabled" }, { ...secondAccount, accountId: "codex", agentId: "codex" }])
    expect(CreateScreenModel.accountOptionsOf(state).map(account => account.accountId)).toEqual(["main", "second"])
    expect(CreateScreenModel.fieldsOf(state)).toContain("account")
    const pointer = CreateScreenModel.transition(state, { input: "chooseAccount", accountId: "second" }).state
    const keyboard = CreateScreenModel.transition({ ...state, field: "account" }, { input: "stepChoice", delta: 1 }).state
    expect(CreateScreenModel.specOf(pointer, null).agent).toEqual({ agentId: "claude", mode: "new", accountId: "second" })
    expect(CreateScreenModel.specOf(keyboard, null)).toEqual(CreateScreenModel.specOf(pointer, null))
    expect(CreateScreenModel.transition(pointer, { input: "escape" }).effects).toEqual([{ effect: "back" }])
    expect(CreateScreenModel.transition(pointer, { input: "chooseAgent", agentId: "codex" }).state.accountId).toBe("main")
    expect(CreateScreenModel.transition(pointer, { input: "chooseAccount", accountId: "disabled" }).state).toBe(pointer)
    const removed = CreateScreenModel.transition(pointer, { input: "accountsLoaded", remoteEndpointId: null, accounts: [mainAccount] }).state
    expect(removed.accountId).toBe("main")
    expect(removed.field).toBe("agent")
  })

  /** The two profiles the type list is asked about, spelled once. */
  const CreateProfilesConst: Readonly<
    Record<"local" | "remote", { target: LauncherTarget; source: CreateSessionTarget | null }>
  > = {
    local: { target: { kind: "local" }, source: null },
    remote: {
      target: { kind: "remote", remoteEndpointId: "endpoint-a", displayName: "Studio" },
      source: null,
    },
  }
  const remoteTargetConst = CreateProfilesConst.remote.target
  /**
   * What the TARGET answers about itself. Codex is configured to an id its own catalog no longer
   * lists, which is the case the picker has to draw as a bare extra entry rather than hide.
   */
  const describedAgentsConst: readonly RemoteControlAgentDto[] = [
    {
      agentId: "claude",
      configuredModel: "opus",
      models: [
        { id: "opus", label: "Opus (newest)", kind: "alias", context: 200_000, efforts: ["high"],
          note: "always the newest Opus" },
        { id: "claude-fable-5", label: "Claude Fable 5", kind: "version", context: 200_000,
          efforts: ["high"] },
      ],
    },
    {
      agentId: "codex",
      configuredModel: "gpt-5.4-retired",
      models: [
        { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", kind: "version", context: 272_000,
          efforts: ["high"] },
      ],
    },
  ]
  /** Whatever the uncertain attempt sent; only its identity matters to these tests. */
  const sentSpecConst: SessionCreateSpec = { kind: "shell", directory: { mode: "default" } }
  const remoteSessionsConst: readonly RemoteExistingSession[] = [
    {
      sessionId: "remote-1",
      tabTitle: "AppJamatV3 - 007",
      title: "007 - the wire",
      agentId: "claude",
      running: false,
    },
    {
      sessionId: "remote-2",
      tabTitle: "AppJamatV3 - 008",
      title: "008 - the listener",
      agentId: "codex",
      running: true,
    },
  ]
  const projectConst: LauncherBinding = {
    mode: "project",
    categoryId: "nodejs",
    projectName: "AppJamatV3",
    projectPath: "C:\\Projects\\NodeJs\\AppJamatV3",
  }

  /** The project a peeked number is FOR: one read for another project is dropped. */
  const projectPathConst = projectConst.mode === "project"
    ? projectConst.projectPath
    : ""
  /**
   * The session a card was opened on: its id, its conversation, its own number and its name. The
   * conversation is the first of the project's own listing below on purpose - that is the case the
   * list has to draw once rather than twice.
   */
  const forkConst: CreateSessionTarget = {
    mode: "fork",
    sessionId: "s-parent",
    agentId: "claude",
    nativeSessionId: "claude-1",
    number: "014",
    title: "014 - the wire",
    tabTitle: "AppJamatV3 - the wire",
  }
  /** The same session as the OTHER card opens it: ended, and brought back rather than branched. */
  const resumeConst: CreateSessionTarget = { ...forkConst, mode: "resume" }
  const existingConst: readonly ExistingSessionSummary[] = [
    {
      agentId: "claude",
      nativeSessionId: "claude-1",
      title: "Claude work",
      firstUserMessage: "first",
      createdAt: 1,
      lastActivity: 3,
      active: true,
      localTitle: "014 - Claude work",
    },
    {
      agentId: "codex",
      nativeSessionId: "codex-1",
      title: "Codex work",
      firstUserMessage: "second",
      createdAt: 1,
      lastActivity: 2,
      active: false,
      localTitle: null,
    },
  ]

  /*
   * A peek is one round trip, and a card left and reopened elsewhere has two in flight. The older
   * answer used to be drawn beside the new project's name and to feed the branch preview, so the
   * slug named another project's count.
   */
  /*
   * The success path of a submit calls `openTerminal` and `close` whatever screen is up, so backing
   * out of a slow create - a worktree plus an install, with nothing apparently happening - opened a
   * tab for a session the person believed they had cancelled, and a second Enter in that window made
   * it two sessions with two numbers. The footer already says "Starting…".
   */
  it("cannot be escaped while a submit is out", () =>
  {
    const submitting = Run.numbered().on({ input: "activate" })
    expect(submitting.step.state.submitting).toBe(true)

    const escaped = submitting.on({ input: "escape" })

    expect(escaped.step.effects).toEqual([])
    expect(escaped.step.state.submitting).toBe(true)
  })

  it("is escaped as before while nothing is out", () =>
  {
    expect(Run.numbered().on({ input: "escape" }).step.effects).toEqual([{ effect: "back" }])
  })

  describe("a number that arrives for a project the card has left", () =>
  {
    it("is dropped rather than drawn", () =>
    {
      const opened = CreateScreenModel.opened(projectConst)
      const foreign = CreateScreenModel.transition(opened.state, {
        input: "numberLoaded",
        projectPath: "C:\\Projects\\NodeJs\\SomethingElse",
        token: "042",
      })

      expect(foreign.state.token).toBeNull()
    })

    it("takes the one that IS for this project", () =>
    {
      const opened = CreateScreenModel.opened(projectConst)
      const mine = CreateScreenModel.transition(opened.state, {
        input: "numberLoaded",
        projectPath: projectPathConst,
        token: "042",
      })

      expect(mine.state.token).toBe("042")
    })

    // A directory binding counts nothing, so a number answering for one is not this card's either.
    it("is dropped where the card is bound to a directory rather than a project", () =>
    {
      const opened = CreateScreenModel.opened({ mode: "adHoc", path: "Q:\\somewhere" })
      const answered = CreateScreenModel.transition(opened.state, {
        input: "numberLoaded",
        projectPath: "Q:\\somewhere",
        token: "042",
      })

      expect(answered.state.token).toBeNull()
    })
  })

  class Run
  {
        public step: CreateScreenStep
private constructor(step: CreateScreenStep)
{
      this.step = step
    }

    static opened(binding: LauncherBinding = projectConst): Run
    {
      return new Run(CreateScreenModel.opened(binding))
    }

    static remote(binding: LauncherBinding = projectConst): Run
    {
      return Run.prefilled({ target: remoteTargetConst }, binding)
    }

    /** The card opened with what a session row prefills. */
    static prefilled(options: Parameters<typeof CreateScreenModel.opened>[1], binding: LauncherBinding = projectConst): Run
    {
      return new Run(CreateScreenModel.opened(binding, options))
    }

    /** The remote card with the target's answer already in: the state a model can travel from. */
    static described(agents: readonly RemoteControlAgentDto[] = describedAgentsConst): Run
    {
      return Run.remote().on({
        input: "agentsDescribed",
        remoteEndpointId: "endpoint-a",
        agents,
      })
    }

    /** The last type row is Shell, and `chooseType` clamps, so any number past the end lands on it. */
    static shell(binding: LauncherBinding = projectConst): Run
    {
      return Run.opened(binding).on({ input: "chooseType", index: 99 })
    }

    /** The ordinary starting point: the card is up and the peeked number has arrived. */
    static numbered(token = "015"): Run
    {
      return Run.opened().on({ input: "numberLoaded", projectPath: projectPathConst, token })
    }

    /** The card as `session.fork` opens it: on the parent's own name, with its number peeked. */
    static forking(token: string | null = "015"): Run
    {
      return Run.acting(forkConst, token)
    }

    /** The same card once the project's own conversations have been read in beside its row. */
    static forkingListed(): Run
    {
      return Run.forking().on({
        input: "existingSessionsLoaded",
        categoryId: "nodejs",
        projectName: "AppJamatV3",
        summaries: existingConst,
      })
    }

    /** A card opened on a session somewhere that has no project list to read at all. */
    static actingIn(binding: LauncherBinding, source: CreateSessionTarget): Run
    {
      return Run.prefilled({ source }, binding)
    }

    /** The card as `session.resume` opens it: the same session, brought back rather than branched. */
    static resuming(token: string | null = "015"): Run
    {
      return Run.acting(resumeConst, token)
    }

    private static acting(source: CreateSessionTarget, token: string | null): Run
    {
      const opened = new Run(CreateScreenModel.opened(projectConst, {
        name: "the wire",
        agentId: "claude",
        source,
      }))
      return token === null
        ? opened
        : opened.on({ input: "numberLoaded", projectPath: projectPathConst, token })
    }

    static existing(summaries = existingConst): Run
    {
      const index = CreateScreenModel.typesOf(CreateProfilesConst.local).findIndex((type) => type.kind === "existing")
      return Run.numbered().on(
        { input: "chooseType", index },
        {
          input: "existingSessionsLoaded",
          categoryId: "nodejs",
          projectName: "AppJamatV3",
          summaries,
        },
      )
    }

    on(...inputs: readonly CreateScreenInput[]): Run
    {
      let step = this.step
      for (const input of inputs)
        step = CreateScreenModel.transition(step.state, input)
      return new Run(step)
    }

    get state(): CreateScreenState
    {
      return this.step.state
    }

    get effects(): CreateScreenStep["effects"]
    {
      return this.step.effects
    }
  }

  it("reads accounts everywhere and peeks the number only for a catalog project", () =>
  {
    expect(Run.opened().effects)
      .toEqual([{ effect: "fetchAccounts", remoteEndpointId: null }, { effect: "fetchNumber", projectPath: "C:\\Projects\\NodeJs\\AppJamatV3" }])
    expect(Run.opened({ mode: "adHoc", path: "D:\\work" }).effects).toEqual([{ effect: "fetchAccounts", remoteEndpointId: null }])
  })

  // The opener asks for no type at all: which row a session starts on is the create screen's own
  // question, and Raw is the answer it opens with wherever it was opened from.
  it("starts on Raw", () =>
  {
    expect(CreateScreenModel.typeOf(Run.opened().state).kind).toBe("raw")
  })

  /**
   * The card `Fork session` opens: Continue/Fork, standing on the session it was opened on.
   *
   * That session is a ROW of that list rather than a type beside it. The list's own words are
   * "resume ended sessions, fork running ones", so a second card next to it saying Fork was one
   * operation drawn twice, and what the command does is answer the question the list asks.
   */
  describe("a card opened on a running session", () =>
  {
    it("opens on Continue/Fork standing on that session, and reads the list around it", () =>
    {
      const run = Run.forking(null)

      expect(CreateScreenModel.typeOf(run.state).kind).toBe("existing")
      expect(CreateScreenModel.actingOn(run.state)).toEqual(forkConst)
      expect(run.state.name).toBe("the wire")
      expect(run.effects).toEqual([
        { effect: "fetchAccounts", remoteEndpointId: null },
        { effect: "fetchNumber", projectPath: projectPathConst },
        {
          effect: "fetchExistingSessions",
          categoryId: "nodejs",
          projectName: "AppJamatV3",
          projectPath: projectPathConst,
        },
      ])
    })

    // The number PAIR, which is what the title will carry: the parent keeps the left half and the
    // fork spends its own on the right. `SessionTitle` composes both, here and in the library.
    it("draws the number as the pair the title will carry", () =>
    {
      expect(CreateScreenModel.tokenLabelOf(Run.forking().state)).toBe("014-015")
      expect(CreateScreenModel.tokenLabelOf(Run.forking(null).state)).toBeNull()
      expect(CreateScreenModel.tokenLabelOf(Run.numbered().state)).toBe("015")
    })

    // Continue/Fork leads, and the rest stay: the same card still says "actually, a fresh one in
    // the same place" without being closed and opened again.
    it("leads the type list without taking the others away", () =>
    {
      expect(CreateScreenModel.typesOf(Run.forking().state).map((type) => type.kind))
        .toEqual(["existing", "raw", "flow", "shell"])
      expect(CreateScreenModel.typesOf(CreateProfilesConst.local).map((type) => type.kind))
        .toEqual(["raw", "flow", "existing", "shell"])
    })

    /*
     * One conversation, one row. The session a card is opened on is usually in the project's own
     * listing as well, and drawing it twice would offer the same conversation as two rows that do
     * different things.
     */
    it("leads the list as a row of its own, and never as a second one", () =>
    {
      const rows = CreateScreenModel.existingDisplayRowsOf(Run.forkingListed().state)

      expect(rows.map((row) => row.label)).toEqual(["014 - the wire", "Codex work"])
      expect(rows[0]?.mark).toBe("this session")
      expect(rows[1]?.mark).toBeNull()
    })

    // The filter picks which of the project's conversations to look through, and this row is not
    // one of them: it is what the card is about.
    it("keeps its own row through the agent filter", () =>
    {
      const filtered = Run.forkingListed().on({ input: "chooseExistingAgent", agentId: "codex" })

      expect(CreateScreenModel.existingDisplayRowsOf(filtered.state).map((row) => row.label))
        .toEqual(["014 - the wire", "Codex work"])
      expect(CreateScreenModel.actingOn(filtered.state)).toEqual(forkConst)
    })

    /*
     * A fork founds a session that is still to be called something, so this is the one row of that
     * list which asks for a name. Its directory is not asked at all: a session opened out of this
     * list runs where it already runs, and the row says so instead of drawing a choice that does
     * nothing.
     */
    it("asks for a name, and says where the isolation was decided", () =>
    {
      const run = Run.forking()

      expect(CreateScreenModel.fieldsOf(run.state))
        .toEqual(["name", "agent", "type", "existingSessions"])
      expect(CreateScreenModel.worktreeRefusal(run.state)).toMatch(/runs in its project/)
      expect(run.on({ input: "toggleWorktree" }).state.worktree).toBe(false)
    })

    it("submits the session it was opened on and the name that was typed over", () =>
    {
      const run = Run.forking().on({ input: "nameChanged", name: "  the wire again  " })

      const activated = run.on({ input: "activate" })

      expect(activated.effects)
        .toEqual([{ effect: "forkSession", sessionId: "s-parent", name: "the wire again" }])
      expect(activated.state.submitting).toBe(true)
    })

    /*
     * Moved onto another conversation, the card is doing what the list does: that conversation is
     * opened by its own id, the pair prefix goes back to an ordinary number, and the name row goes
     * with it - what comes back from there is already named.
     */
    it("lets go of the session as soon as the cursor moves off its row", () =>
    {
      const moved = Run.forkingListed().on({ input: "setExistingCursor", index: 1 })

      expect(CreateScreenModel.actingOn(moved.state)).toBeNull()
      expect(CreateScreenModel.tokenLabelOf(moved.state)).toBe("015")
      expect(CreateScreenModel.fieldsOf(moved.state)).toEqual(["agent", "type", "existingSessions"])
      const effect = moved.on({ input: "activate" }).effects[0]
      expect(effect?.effect === "openHistory" && effect.spec.nativeSessionId).toBe("codex-1")
    })
  })

  /**
   * The same row under the other of that list's two words. Over a session that has STOPPED, opening
   * its row brings THAT session back - its number, its name, its colour, its note - so there is
   * nothing to name and the number it draws is its own rather than a pair.
   */
  describe("a card opened on a session that has stopped", () =>
  {
    it("opens standing on its row, with nothing to type", () =>
    {
      const run = Run.resuming()

      expect(CreateScreenModel.typeOf(run.state).kind).toBe("existing")
      expect(CreateScreenModel.actingOn(run.state)).toEqual(resumeConst)
      expect(run.state.field).toBe("existingSessions")
      expect(CreateScreenModel.fieldsOf(run.state)).toEqual(["agent", "type", "existingSessions"])
      expect(CreateScreenModel.tokenLabelOf(run.state)).toBe("015")
    })

    // The row draws it as what it is: a session that is not running, where a fork's row carries the
    // dot that says it is.
    it("draws its row as the stopped session it is", () =>
    {
      expect(CreateScreenModel.existingDisplayRowsOf(Run.resuming().state)
        .map((row) => [row.label, row.active]))
        .toEqual([["014 - the wire", false]])
      expect(CreateScreenModel.existingDisplayRowsOf(Run.forking().state)
        .map((row) => row.active))
        .toEqual([true])
    })

    it("submits the session it was opened on, and the name of a tab for it", () =>
    {
      const activated = Run.resuming().on({ input: "activate" })

      expect(activated.effects).toEqual([{
        effect: "resumeSession",
        sessionId: "s-parent",
        tabTitle: "AppJamatV3 - the wire",
      }])
      expect(activated.state.submitting).toBe(true)
    })

    /*
     * A session in a worktree writes its transcript where it runs and an ad-hoc directory has no
     * project list at all, so the row stands on its own: the card acts from it with nothing loaded,
     * and says the list is read rather than drawing `Loading sessions…` under a fetch that is never
     * made.
     */
    it("acts on that session where there is no project list to read", () =>
    {
      const run = Run.actingIn({ mode: "adHoc", path: "Q:\\somewhere" }, resumeConst)

      expect(run.effects).toEqual([{ effect: "fetchAccounts", remoteEndpointId: null }])
      expect(CreateScreenModel.existingLoaded(run.state)).toBe(true)
      expect(CreateScreenModel.existingRefusal(run.state)).toBeNull()
      expect(CreateScreenModel.typeRefusal(run.state, { kind: "existing" })).toBeNull()
      expect(CreateScreenModel.existingDisplayRowsOf(run.state).map((row) => row.label))
        .toEqual(["014 - the wire"])
      expect(run.on({ input: "activate" }).effects).toEqual([{
        effect: "resumeSession",
        sessionId: "s-parent",
        tabTitle: "AppJamatV3 - the wire",
      }])
    })

    /*
     * Moved off the list, the card is an ordinary create in that project: an ordinary number, the
     * rows a create asks, and nothing being done to a session any more.
     */
    it("goes back to an ordinary card when another type is chosen", () =>
    {
      const raw = Run.forking().on({ input: "chooseType", index: 1 })

      expect(CreateScreenModel.typeOf(raw.state).kind).toBe("raw")
      expect(CreateScreenModel.actingOn(raw.state)).toBeNull()
      expect(CreateScreenModel.tokenLabelOf(raw.state)).toBe("015")
      expect(CreateScreenModel.fieldsOf(raw.state)).toEqual(["name", "agent", "type", "isolation"])
    })
  })

  it("seeds only the agent from the remembered choice", () =>
  {
    const state = CreateScreenModel.opened(projectConst, { agentId: "codex" }).state

    expect(state.agentId).toBe("codex")
    expect(CreateScreenModel.typeOf(state).kind).toBe("raw")
    expect(state.name).toBe("")
    expect(state.worktree).toBe(false)
    expect(state.existingAgentFilter).toBe("all")
    expect(state.field).toBe("name")
  })

  it("orders Continue/Fork after the flow and before Shell", () =>
  {
    expect(CreateScreenModel.typesOf(CreateProfilesConst.local)).toEqual([
      { kind: "raw" },
      { kind: "flow", flowId: "feature-request" },
      { kind: "existing" },
      { kind: "shell" },
    ])
  })

  describe("the Continue/Fork type", () =>
  {
    it("loads the project history lazily and defaults its agent filter to All", () =>
    {
      const index = CreateScreenModel.typesOf(CreateProfilesConst.local).findIndex((type) => type.kind === "existing")
      const opened = Run.numbered().on({ input: "chooseType", index })

      expect(opened.effects).toEqual([{
        effect: "fetchExistingSessions",
        categoryId: "nodejs",
        projectName: "AppJamatV3",
        projectPath: projectPathConst,
      }])
      expect(opened.state.existingAgentFilter).toBe("all")
      expect(CreateScreenModel.fieldsOf(opened.state))
        .toEqual(["agent", "type", "existingSessions"])
    })

    it("filters the cached rows by agent and resets the cursor", () =>
    {
      const filtered = Run.existing()
        .on({ input: "setExistingCursor", index: 1 })
        .on({ input: "chooseExistingAgent", agentId: "codex" })

      expect(CreateScreenModel.existingRowsOf(filtered.state).map((row) => row.nativeSessionId))
        .toEqual(["codex-1"])
      expect(filtered.state.existingCursor).toBe(0)
    })

    it("keeps the ordinary agent while All exists only as a history filter", () =>
    {
      const index = CreateScreenModel.typesOf(CreateProfilesConst.local).findIndex((type) => type.kind === "existing")
      const raw = Run.numbered().on({ input: "chooseAgent", agentId: "codex" })
      const existing = raw.on({ input: "chooseType", index })
      const returned = existing.on({ input: "chooseType", index: 0 })

      expect(existing.state.existingAgentFilter).toBe("all")
      expect(existing.state.agentId).toBe("codex")
      expect(returned.state.agentId).toBe("codex")
    })

    it("selects All again when a cached Continue/Fork list is revisited", () =>
    {
      const index = CreateScreenModel.typesOf(CreateProfilesConst.local).findIndex((type) => type.kind === "existing")
      const filtered = Run.existing().on({ input: "chooseExistingAgent", agentId: "codex" })
      const raw = filtered.on({ input: "chooseType", index: 0 })
      const revisited = raw.on({ input: "chooseType", index })

      expect(revisited.state.existingAgentFilter).toBe("all")
      expect(revisited.state.existingSessions).toEqual(existingConst)
      expect(revisited.effects).toEqual([])
    })

    it("uses the selected provider row to ask for one automatic history open", () =>
    {
      const run = Run.existing()
        .on({ input: "setExistingCursor", index: 1 })
        .on({ input: "activate" })

      expect(run.effects).toEqual([{
        effect: "openHistory",
        spec: {
          directory: {
            mode: "project",
            categoryId: "nodejs",
            projectPath: projectPathConst,
          },
          agentId: "codex",
          nativeSessionId: "codex-1",
          providerName: "Codex work",
          providerActive: false,
        },
      }])
      expect(run.state.submitting).toBe(true)
    })

    it("carries the provider active hint without deciding what it means", () =>
    {
      const run = Run.existing().on({ input: "activate" })
      const effect = run.effects[0]

      expect(effect?.effect === "openHistory" && effect.spec.providerActive).toBe(true)
    })

    it("does nothing on Enter while no matching conversation exists", () =>
    {
      const empty = Run.existing([])
      expect(empty.on({ input: "activate" }).effects).toEqual([])
      expect(CreateScreenModel.existingRefusal(empty.state)).toBe("nothing to continue")
    })

    it("walks the session rows and returns to Type from the first one", () =>
    {
      const atRows = Run.existing()
        .on({ input: "setField", field: "type" })
        .on({ input: "moveField", delta: 1 })
      expect(atRows.state.field).toBe("existingSessions")
      expect(atRows.on({ input: "moveField", delta: 1 }).state.existingCursor).toBe(1)
      expect(atRows.on({ input: "moveField", delta: -1 }).state.field).toBe("type")
    })

    it("drops a history answer for another project", () =>
    {
      const run = Run.existing().on({
        input: "existingSessionsLoaded",
        categoryId: "nodejs",
        projectName: "SomethingElse",
        summaries: [],
      })
      expect(run.state.existingSessions).toEqual(existingConst)
    })

    it("keeps Continue/Fork disabled outside the catalog and skips it with the arrows", () =>
    {
      const adHoc = Run.opened({ mode: "adHoc", path: "Q:/scratch" })
      const existing = CreateScreenModel.typesOf(CreateProfilesConst.local)
        .find((type) => type.kind === "existing")
      if (!existing) throw new Error("Continue/Fork is absent")
      expect(CreateScreenModel.typeRefusal(adHoc.state, existing))
        .toBe("existing sessions need a catalog project")

      const flow = adHoc.on({ input: "setField", field: "type" }, { input: "stepChoice", delta: 1 })
      const shell = flow.on({ input: "stepChoice", delta: 1 })
      expect(CreateScreenModel.typeOf(shell.state).kind).toBe("shell")
    })

    it("does not build a new-session spec for an existing conversation", () =>
    {
      expect(() => CreateScreenModel.specOf(Run.existing().state, "015"))
        .toThrow(/opened through openHistorySpecOf/)
    })
  })

  /**
   * The invariant. Nothing about the options can make Enter mean "not yet" - including the number
   * never arriving, which is the one thing on this screen that comes from somewhere else.
   */
  it("submits on Enter whatever the form is holding, number or no number", () =>
  {
    expect(Run.numbered().on({ input: "activate" }).effects).toEqual([{ effect: "submit" }])
    expect(Run.opened().on({ input: "activate" }).effects).toEqual([{ effect: "submit" }])
    // The last type row is Shell, and it submits like Raw does.
    expect(Run.numbered().on({ input: "chooseType", index: 99 }, { input: "activate" }).effects)
      .toEqual([{ effect: "submit" }])
  })

  /** A flow is configured before it starts, so its Enter opens a form and creates nothing. */
  it("opens the flow rather than submitting when the type row is one", () =>
  {
    const run = Run.numbered().on({ input: "chooseType", index: 1 })

    expect(CreateScreenModel.typeOf(run.state)).toEqual({ kind: "flow", flowId: "feature-request" })
    expect(run.on({ input: "activate" }).effects)
      .toEqual([{ effect: "openFlow", flowId: "feature-request" }])
    // And nothing was marked as being created, since nothing was.
    expect(run.on({ input: "activate" }).state.submitting).toBe(false)
  })

  it("takes a second Enter as nothing while the first is still in flight", () =>
  {
    expect(Run.numbered().on({ input: "activate" }, { input: "activate" }).effects).toEqual([])
  })

  it("joins the number and the typed name into the title, and neither alone is a problem", () =>
  {
    const named = Run.numbered().on({ input: "nameChanged", name: "session wizard" })

    expect(CreateScreenModel.titleOf(named.state, "015")).toBe("015 - session wizard")
    expect(CreateScreenModel.titleOf(Run.numbered().state, "015")).toBe("015")
    expect(CreateScreenModel.titleOf(named.state, null)).toBe("session wizard")
    expect(CreateScreenModel.titleOf(Run.numbered().state, null)).toBeUndefined()
  })

  /**
   * The title is what the slug comes from, so the folder carries the number by construction. That is
   * also how the number is read back out of the records without a field of its own. No branch: the
   * library decides by versioning mode whether there is one.
   */
  it("builds the worktree folder from the title, and no branch", () =>
  {
    const run = Run.numbered().on(
      { input: "nameChanged", name: "session wizard" },
      { input: "chooseIsolation", worktree: true },
    )
    const preview = CreateScreenModel.worktreePreviewOf(run.state, "015")

    expect(preview).toEqual({ slug: "015-session-wizard", folder: ".worktrees/015-session-wizard" })
  })

  it("puts the title on the spec as the slug and never a base ref", () =>
  {
    const run = Run.numbered().on(
      { input: "nameChanged", name: "session wizard" },
      { input: "chooseIsolation", worktree: true },
    )
    const spec = CreateScreenModel.specOf(run.state, "015")

    expect(spec.title).toBe("015 - session wizard")
    expect(spec.worktree).toEqual({ slug: "015 - session wizard" })
    expect(spec.worktree?.baseRef).toBeUndefined()
  })

  /** The spec is built from the ALLOCATED number, never from the one the form was showing. */
  it("takes the token as a parameter rather than out of the state", () =>
  {
    const run = Run.numbered("015").on({ input: "nameChanged", name: "wizard" })

    expect(CreateScreenModel.specOf(run.state, "016").title).toBe("016 - wizard")
    expect(CreateScreenModel.specOf(run.state, null).title).toBe("wizard")
  })

  it("builds an agent spec for Raw and a shell spec for Shell", () =>
  {
    const raw = CreateScreenModel.specOf(Run.numbered().state, "015")
    expect(raw.kind).toBe("agent")
    expect(raw.agent).toEqual({ agentId: "claude", mode: "new" })

    const shell = CreateScreenModel.specOf(Run.shell().state, "015")
    expect(shell.kind).toBe("shell")
    expect(shell.agent).toBeUndefined()
  })

  /**
   * Whether the directory can carry a worktree is the library's owner rule, so the card offers one
   * for any directory and shows the library's refusal as the submit error.
   */
  it("offers a worktree for an ad-hoc directory and sends it with the directory, and shows the library refusal", () =>
  {
    const run = Run.opened({ mode: "adHoc", path: "D:\\w\\src" })
      .on({ input: "nameChanged", name: "fix" }, { input: "chooseIsolation", worktree: true })

    expect(CreateScreenModel.worktreeRefusal(run.state)).toBeNull()
    expect(run.state.worktree).toBe(true)
    expect(CreateScreenModel.worktreePreviewOf(run.state, null)).toEqual({ slug: "fix", folder: ".worktrees/fix" })
    expect(CreateScreenModel.specOf(run.state, null)).toMatchObject({ directory: { mode: "adHoc", path: "D:\\w\\src" }, worktree: { slug: "fix" } })

    const detail = "checkpoints mode makes SVN worktrees and D:\\w\\src is in no SVN working copy"
    const refused = run.on({ input: "submitFailed", code: "invalid-spec", detail })
    expect(refused.state.submitError).toMatchObject({ code: "invalid-spec", detail })
  })

  // UA1-J02-2: the owner and the number of a picked folder's worktree are the library's to say.
  it("asks the library where the worktree of a picked folder stands, and draws its number and owner", () =>
  {
    const picked = "D:\\w\\ToolAlpha\\src"
    const chosen = Run.opened({ mode: "adHoc", path: picked })
      .on({ input: "nameChanged", name: "Alpha W3" }, { input: "chooseIsolation", worktree: true })
    expect(chosen.effects).toEqual([{ effect: "fetchWorktreePreview", directory: { mode: "adHoc", path: picked } }])
    expect(CreateScreenModel.worktreeLineOf(chosen.state)).toEqual({ folder: ".worktrees/alpha-w3", owner: null })

    const preview = { kind: "svn" as const, ownerDir: "D:\\w\\ToolAlpha", owner: "project" as const, token: "001" }
    const late = chosen.on({ input: "worktreePreviewLoaded", path: "D:\\elsewhere", answer: { ok: true, preview } })
    expect(CreateScreenModel.worktreeLineOf(late.state)).toEqual({ folder: ".worktrees/alpha-w3", owner: null })

    const loaded = chosen.on({ input: "worktreePreviewLoaded", path: picked, answer: { ok: true, preview } })
    expect(CreateScreenModel.worktreeLineOf(loaded.state))
      .toEqual({ folder: ".worktrees/001-alpha-w3", owner: { kind: "project", dir: "D:\\w\\ToolAlpha" } })
    // The create still sends the typed title: the library takes the number itself.
    expect(CreateScreenModel.specOf(loaded.state, null)).toMatchObject({ title: "Alpha W3", worktree: { slug: "Alpha W3" } })
    // Asked once per card.
    expect(loaded.on({ input: "chooseIsolation", worktree: false }, { input: "chooseIsolation", worktree: true }).effects).toEqual([])

    const refused = chosen.on({ input: "worktreePreviewLoaded", path: picked, answer: { ok: false, detail: "a collection of independent projects" } })
    expect(CreateScreenModel.worktreeLineOf(refused.state))
      .toEqual({ folder: ".worktrees/alpha-w3", owner: null, refusal: "a collection of independent projects" })
    // A remote card asks its own computer nothing about this one's folders.
    expect(Run.remote({ mode: "adHoc", path: picked }).on({ input: "nameChanged", name: "x" }, { input: "chooseIsolation", worktree: true }).effects)
      .toEqual([])
  })

  /**
   * With no number and no name the slug comes out empty, and git would refuse it one step later with
   * a message about slugs rather than about this screen. So this screen refuses first.
   */
  it("refuses a worktree that would have nothing to be named after", () =>
  {
    const run = Run.opened().on({ input: "numberLoaded", projectPath: projectPathConst, token: null })

    expect(CreateScreenModel.worktreeRefusal(run.state))
      .toBe("a worktree needs a name to be called after")
    expect(run.on({ input: "chooseIsolation", worktree: true }).state.worktree).toBe(false)
    // And a name is enough on its own, with no number at all.
    expect(CreateScreenModel.worktreeRefusal(run.on({ input: "nameChanged", name: "x" }).state))
      .toBeNull()
  })

  it("turns a worktree off when the name it was called after is taken away", () =>
  {
    const run = Run.opened()
      .on({ input: "numberLoaded", projectPath: projectPathConst, token: null })
      .on({ input: "nameChanged", name: "wizard" }, { input: "chooseIsolation", worktree: true })

    expect(run.state.worktree).toBe(true)
    expect(run.on({ input: "nameChanged", name: "   " }).state.worktree).toBe(false)
  })

  it("never refuses turning a worktree off", () =>
  {
    const run = Run.opened({ mode: "adHoc", path: "D:\\w" })
      .on({ input: "chooseIsolation", worktree: false })

    expect(run.state.worktree).toBe(false)
  })

  /*
   * F3 on a session that runs in a worktree: the card opens standing on that worktree so a second
   * session works in the same checkout, starting where the first one starts, and cuts none.
   */
  describe("a card opened on a session in a worktree", () =>
  {
    const sharedConst = "C:\\Projects\\NodeJs\\AppJamatV3\\.worktrees\\014-alpha"

    function sharing(binding: LauncherBinding = projectConst): Run
    {
      return Run.prefilled({ name: "alpha", worktreePath: sharedConst }, binding)
        .on({ input: "numberLoaded", projectPath: projectPathConst, token: "015" })
    }

    it("opens on the same worktree and starts the session in it without cutting one", () =>
    {
      const run = sharing()

      expect(CreateScreenModel.isolationOf(run.state)).toBe("shared")
      expect(run.state.field).toBe("name")
      const spec = CreateScreenModel.specOf(run.state, "015")
      expect(spec.directory).toEqual({ mode: "adHoc", path: sharedConst })
      expect(spec.worktree).toBeUndefined()
      expect(spec.title).toBe("015 - alpha")
      expect(CreateScreenModel.specOf(run.on({ input: "chooseType", index: 99 }).state, "015").directory)
        .toEqual({ mode: "adHoc", path: sharedConst })
    })

    it("leaves the worktree for None, a new worktree or back with J", () =>
    {
      const none = sharing().on({ input: "chooseIsolation", worktree: false })
      expect(CreateScreenModel.isolationOf(none.state)).toBe("none")
      expect(CreateScreenModel.specOf(none.state, "015").directory)
        .toEqual({ mode: "project", categoryId: "nodejs", projectPath: projectPathConst })

      const fresh = sharing().on({ input: "toggleWorktree" })
      expect(CreateScreenModel.isolationOf(fresh.state)).toBe("worktree")
      expect(CreateScreenModel.specOf(fresh.state, "015").worktree).toEqual({ slug: "015 - alpha" })

      expect(CreateScreenModel.shortcutInputOf(none.state, "j")).toEqual({ input: "chooseSharedWorktree" })
      expect(CreateScreenModel.isolationOf(none.on({ input: "chooseSharedWorktree" }).state)).toBe("shared")
    })

    it("steps the Isolation row through the shared worktree and over a refused new one", () =>
    {
      const onRow = sharing().on({ input: "setField", field: "isolation" })
      expect(CreateScreenModel.isolationOf(onRow.on({ input: "stepChoice", delta: -1 }).state)).toBe("worktree")
      expect(CreateScreenModel.isolationOf(onRow.on({ input: "stepChoice", delta: 1 }).state)).toBe("shared")

      const unnamed = Run.prefilled({ worktreePath: sharedConst })
        .on({ input: "numberLoaded", projectPath: projectPathConst, token: null }, { input: "setField", field: "isolation" })
      expect(CreateScreenModel.isolationOf(unnamed.on({ input: "stepChoice", delta: -1 }).state)).toBe("none")
      expect(CreateScreenModel.isolationOf(unnamed.on({ input: "stepChoice", delta: -1 }, { input: "stepChoice", delta: 1 }).state))
        .toBe("shared")
    })

    it("offers nothing to join where the session runs in no worktree, or on a remote card", () =>
    {
      expect(Run.opened().state.sharedWorktree).toBeNull()
      expect(CreateScreenModel.shortcutInputOf(Run.opened().state, "j")).toBeNull()
      const remote = Run.prefilled({ target: remoteTargetConst, worktreePath: sharedConst })
      expect(remote.state.sharedWorktree).toBeNull()
      expect(CreateScreenModel.isolationOf(remote.state)).toBe("none")
    })
  })

  // Shift+F3: the same card, and the session it was opened on becomes the new one's parent.
  it("links the new session under the session it was opened on, on a local card only", () =>
  {
    const parent = { sessionId: "s-parent", title: "014 - the wire" }
    const linked = Run.prefilled({ parent })

    expect(CreateScreenModel.specOf(linked.state, "015").parent).toEqual({ sessionId: "s-parent", kind: "subsession" })
    expect(CreateScreenModel.specOf(linked.on({ input: "chooseType", index: 99 }).state, "015").parent)
      .toEqual({ sessionId: "s-parent", kind: "subsession" })
    expect(CreateScreenModel.specOf(Run.numbered().state, "015").parent).toBeUndefined()
    expect(Run.prefilled({ target: remoteTargetConst, parent }).state.parent).toBeNull()
  })

  it("keeps the account of the session it was opened on while that account is offered", () =>
  {
    const opened = Run.prefilled({ agentId: "claude", accountId: "second" })
    const recommended = { ...mainAccount, defaultChoice: { noFreeAccount: false, resetsAt: null } }
    const offered = opened.on({ input: "accountsLoaded", remoteEndpointId: null, accounts: [recommended, secondAccount] })

    expect(offered.state.accountId).toBe("second")
    expect(CreateScreenModel.specOf(offered.state, "015").agent?.accountId).toBe("second")
    const gone = opened.on({ input: "accountsLoaded", remoteEndpointId: null, accounts: [recommended] })
    expect(gone.state.accountId).toBe("main")
  })

  it("disables the agent on a shell and says why, rather than hiding it", () =>
  {
    const shell = Run.shell()

    expect(CreateScreenModel.agentRefusal(shell.state)).toBe("a shell runs no agent")
    expect(shell.on({ input: "chooseAgent", agentId: "codex" }).state.agentId).toBe("claude")
    expect(CreateScreenModel.agentRefusal(Run.numbered().state)).toBeNull()
  })

  // It opens on the name so that the card can be typed into as it appears, which also makes the
  // name the top end the cursor stops at.
  it("walks the rows with the arrows and stops at both ends", () =>
  {
    const run = Run.numbered()
    expect(run.state.field).toBe("name")
    expect(run.on({ input: "moveField", delta: 1 }).state.field).toBe("agent")
    expect(run.on({ input: "moveField", delta: -1 }).state.field).toBe("name")
    expect(run.on({ input: "moveField", delta: -1 }, { input: "moveField", delta: -1 }).state.field)
      .toBe("name")
    expect(run.on(...Array.from({ length: 9 }, () => ({ input: "moveField" as const, delta: 1 }))).state.field).toBe("isolation")
  })

  /** One keystroke, four meanings, decided by the row it is pressed on. */
  it("steps the choice on whichever row the cursor stands on", () =>
  {
    const run = Run.numbered()

    expect(CreateScreenModel.typeOf(run.on(
      { input: "setField", field: "type" }, { input: "stepChoice", delta: 1 },
    ).state).kind).toBe("flow")
    expect(run.on({ input: "setField", field: "isolation" }, { input: "stepChoice", delta: 1 })
      .state.worktree).toBe(true)
    expect(run.on({ input: "setField", field: "agent" }, { input: "stepChoice", delta: 1 })
      .state.agentId).toBe("codex")
    // On the name row the arrows belong to the text.
    expect(run.on({ input: "setField", field: "name" }, { input: "stepChoice", delta: 1 })
      .state.field).toBe("name")
  })

  it("keeps a refused create on the screen and drops the answer that was refused with it", () =>
  {
    const run = Run.numbered().on(
      { input: "activate" },
      {
        input: "submitFailed",
        code: "setup-not-acknowledged",
        detail: "the project asks to run its own commands",
        setup: { commands: ["pnpm install"], hash: "abc" },
      },
    )

    expect(run.state.submitting).toBe(false)
    expect(run.state.submitError?.code).toBe("setup-not-acknowledged")
    expect(run.state.acknowledgeSetup).toBeNull()
  })

  it("answers the one refusal it can, by submitting again with the hash it was shown", () =>
  {
    const run = Run.numbered()
      .on(
        { input: "activate" },
        {
          input: "submitFailed",
          code: "setup-not-acknowledged",
          detail: "asks to run its own commands",
          setup: { commands: ["pnpm install"], hash: "abc" },
        },
        { input: "acknowledgeSetup" },
      )

    expect(run.effects).toEqual([{ effect: "submit" }])
    expect(CreateScreenModel.specOf(run.state, "015").acknowledgeSetup).toBe("abc")
  })

  it("leaves for the project screen on escape", () =>
  {
    expect(Run.numbered().on({ input: "escape" }).effects).toEqual([{ effect: "back" }])
  })

  it("throws on an input it does not know", () =>
  {
    expect(() => CreateScreenModel.transition(
      Run.numbered().state,
      { input: "nope" } as unknown as CreateScreenInput,
    )).toThrow(/Unknown create screen input/)
  })

  /*
   * The third profile. It is the SAME form asked of another computer, so what differs is only the
   * data source, the channel and the rows that mean nothing over there - and every one of the last
   * is said out loud rather than simply absent.
   */
  describe("the remote profile", () =>
  {
    it("offers the session types minus the flows", () =>
    {
      expect(CreateScreenModel.typesOf(CreateProfilesConst.remote)).toEqual([
        { kind: "raw" },
        { kind: "existing" },
        { kind: "shell" },
      ])
    })

    /*
     * A number is a project's own running count, kept by the machine that holds the project. The
     * one thing this card DOES ask for is what the target can start an agent on, which is a
     * question about that computer and cannot be answered from here.
     */
    it("asks this machine for nothing and the target only what it can run", () =>
    {
      expect(Run.remote().effects)
        .toEqual([{ effect: "describeAgents", remoteEndpointId: "endpoint-a" }, { effect: "fetchAccounts", remoteEndpointId: "endpoint-a" }])
      expect(Run.remote().state.token).toBeNull()
      expect(Run.remote().state.models).toEqual({ status: "loading" })
    })

    it("offers remote worktree isolation and requires its source name", () =>
    {
      const run = Run.remote()

      expect(CreateScreenModel.fieldsOf(run.state)).toEqual(["name", "agent", "type", "isolation", "model"])
      expect(CreateScreenModel.worktreeRefusal(run.state)).toBe("a worktree needs a name to be called after")
      const named = run.on({ input: "nameChanged", name: "remote-child" }, { input: "toggleWorktree" })
      expect(named.state.worktree).toBe(true)
      expect(CreateScreenModel.specOf(named.state, null).worktree).toEqual({ slug: "remote-child" })
    })

    it("names every row it does not draw", () =>
    {
      expect(CreateScreenModel.remoteRefusals(Run.remote().state)).toEqual([
        "Flows run where they were defined; this card starts on another computer.",
        "A plain tab lives outside the tree; the remote card starts tree sessions only.",
        "The number belongs to that project on that computer, which names the session itself.",
        "The session opens in a tab here; nothing is opened on the target's own screen.",
      ])
      expect(CreateScreenModel.remoteRefusals(Run.opened().state)).toEqual([])
    })

    // The target's own sessions, off the snapshot it already pushed; no provider history is read.
    it("fills Continue from the target rather than from this machine", () =>
    {
      const chosen = Run.remote().on({ input: "chooseType", index: 1 })

      expect(chosen.effects).toEqual([{
        effect: "fetchRemoteSessions",
        remoteEndpointId: "endpoint-a",
        projectPath: projectConst.mode === "project" ? projectConst.projectPath : "",
      }])

      const loaded = chosen.on({
        input: "remoteSessionsLoaded",
        projectPath: projectConst.mode === "project" ? projectConst.projectPath : "",
        sessions: remoteSessionsConst,
      })
      expect(CreateScreenModel.existingDisplayRowsOf(loaded.state).map((row) => row.label))
        .toEqual(["007 - the wire", "008 - the listener"])
      expect(CreateScreenModel.existingDisplayRowsOf(loaded.state).map((row) => row.times))
        .toEqual([null, null])
    })

    it("drops an answer about a project this card is no longer showing", () =>
    {
      const chosen = Run.remote().on({ input: "chooseType", index: 1 })

      const late = chosen.on({
        input: "remoteSessionsLoaded",
        projectPath: "C:\\Projects\\NodeJs\\SomethingElse",
        sessions: remoteSessionsConst,
      })

      expect(late.state.remoteSessions).toBeNull()
    })

    /*
     * Enter on a running session only opens its tab here; an ended one is asked to reopen on the
     * target first. The same two steps its row in the tree takes, which is what makes the card and
     * the row one behaviour rather than two.
     */
    it("reopens an ended target session and only draws a running one", () =>
    {
      const listed = Run.remote().on(
        { input: "chooseType", index: 1 },
        {
          input: "remoteSessionsLoaded",
          projectPath: projectConst.mode === "project" ? projectConst.projectPath : "",
          sessions: remoteSessionsConst,
        },
      )

      expect(listed.on({ input: "activate" }).effects).toEqual([{
        effect: "openRemoteSession",
        remoteEndpointId: "endpoint-a",
        sessionId: "remote-1",
        tabTitle: "AppJamatV3 - 007",
        running: false,
      }])
      expect(listed.on({ input: "setExistingCursor", index: 1 }, { input: "activate" }).effects)
        .toEqual([{
          effect: "openRemoteSession",
          remoteEndpointId: "endpoint-a",
          sessionId: "remote-2",
          tabTitle: "AppJamatV3 - 008",
          running: true,
        }])
    })

    it("builds a spec with no tab presentation, no worktree and no number", () =>
    {
      const run = Run.remote().on({ input: "nameChanged", name: "the wire" })

      expect(CreateScreenModel.specOf(run.state, null)).toEqual({
        kind: "agent",
        directory: { mode: "project", categoryId: "nodejs", projectPath: projectConst.mode === "project" ? projectConst.projectPath : "" },
        title: "the wire",
        agent: { agentId: "claude", mode: "new" },
        worktree: undefined,
        acknowledgeSetup: undefined,
        presentation: undefined,
      })
    })

    /*
     * The offer comes from the TARGET, not from this machine's catalog, which would name the CLI
     * versions of the wrong computer. `Target default` names what that computer has configured, so
     * leaving the row alone is a decision somebody can read rather than a blank.
     */
    it("offers the target’s own catalog and names what that computer has configured", () =>
    {
      const run = Run.described()

      expect(CreateScreenModel.modelOptionsOf(run.state).map((option) => option.label))
        .toEqual(["Target default (opus)", "Opus (newest)", "Claude Fable 5"])
      expect(CreateScreenModel.modelRefusal(run.state)).toBeNull()
      expect(run.state.modelId).toBeNull()
    })

    /* An id that left the target's catalog keeps working there, so it is drawn - as a bare id. */
    it("draws a configured model outside the target catalog as a bare extra entry", () =>
    {
      const codex = Run.described().on({ input: "chooseAgent", agentId: "codex" })

      expect(CreateScreenModel.modelOptionsOf(codex.state)).toEqual([
        { id: null, label: "Target default (gpt-5.4-retired)", note: null },
        { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", note: null },
        { id: "gpt-5.4-retired", label: "gpt-5.4-retired", note: null },
      ])
    })

    it("carries an explicit model into the spec and nothing at all when left at the default", () =>
    {
      const chosen = Run.described().on({ input: "chooseModel", modelId: "claude-fable-5" })
      const left = Run.described()

      expect(CreateScreenModel.specOf(chosen.state, null).agent)
        .toEqual({ agentId: "claude", mode: "new", model: "claude-fable-5" })
      expect(CreateScreenModel.specOf(left.state, null).agent)
        .toEqual({ agentId: "claude", mode: "new" })
    })

    /*
     * THE degradation. A target that predates `agents.describe` never negotiated the capability, so
     * the ask is refused - and its create validator reads exact keys, so a `model` sent to it would
     * be refused as an invalid request in full rather than ignored. The row therefore says what
     * will happen instead of going quiet, and the field never travels.
     */
    it("never sends a model to a target that did not offer agents.describe, and says so", () =>
    {
      const refused = Run.remote().on({
        input: "agentsDescribeFailed",
        remoteEndpointId: "endpoint-a",
        refused: true,
        detail: "agents.describe is not allowed for remote-peer",
      })

      expect(CreateScreenModel.modelOptionsOf(refused.state)).toEqual([])
      expect(CreateScreenModel.modelRefusal(refused.state))
        .toBe("Studio does not offer model selection; it starts on the model it has configured")
      expect(CreateScreenModel.chosenModelOf(refused.state)).toBeUndefined()
      expect(CreateScreenModel.specOf(refused.state, null).agent)
        .toEqual({ agentId: "claude", mode: "new" })
      // A refusal is that computer's answer and stands: nothing to ask again.
      expect(CreateScreenModel.modelRetryable(refused.state)).toBe(false)
      expect(refused.on({ input: "retryDescribe" }).effects).toEqual([])
    })

    /* A target that could not answer is a different case: the same degradation, plus asking again. */
    it("offers to ask again after an answer that never arrived", () =>
    {
      const lost = Run.remote().on({
        input: "agentsDescribeFailed",
        remoteEndpointId: "endpoint-a",
        refused: false,
        detail: "Remote AppClientUI disconnected",
      })

      expect(CreateScreenModel.modelRefusal(lost.state))
        .toBe("Studio could not be asked which models it offers (Remote AppClientUI disconnected)")
      expect(CreateScreenModel.modelRetryable(lost.state)).toBe(true)
      expect(lost.on({ input: "retryDescribe" }).effects)
        .toEqual([{ effect: "describeAgents", remoteEndpointId: "endpoint-a" }])
      expect(CreateScreenModel.specOf(lost.state, null).agent)
        .toEqual({ agentId: "claude", mode: "new" })
    })

    it("drops an answer about a computer this card is no longer aimed at", () =>
    {
      const late = Run.remote().on({
        input: "agentsDescribed",
        remoteEndpointId: "endpoint-b",
        agents: describedAgentsConst,
      })

      expect(late.state.models).toEqual({ status: "loading" })
    })

    /* The target answers per agent, so a model chosen for one is not one the other has. */
    it("drops the chosen model when the agent changes", () =>
    {
      const switched = Run.described().on(
        { input: "chooseModel", modelId: "claude-fable-5" },
        { input: "chooseAgent", agentId: "codex" },
      )

      expect(switched.state.modelId).toBeNull()
      expect(CreateScreenModel.specOf(switched.state, null).agent)
        .toEqual({ agentId: "codex", mode: "new" })
    })

    it("refuses a model the target never offered and steps only through the ones it did", () =>
    {
      const stale = Run.described().on({ input: "chooseModel", modelId: "claude-opus-9" })
      const stepped = Run.described().on(
        { input: "setField", field: "model" },
        { input: "stepChoice", delta: 1 },
      )

      expect(stale.state.modelId).toBeNull()
      expect(stepped.state.modelId).toBe("opus")
      expect(CreateScreenModel.modelNoteOf(stepped.state)).toBe("always the newest Opus")
    })

    it("has no model row on a local card and refuses one for a shell", () =>
    {
      expect(CreateScreenModel.modelRefusal(Run.opened().state)).toBeNull()
      expect(CreateScreenModel.modelOptionsOf(Run.opened().state)).toEqual([])
      expect(CreateScreenModel.chosenModelOf(Run.opened().state)).toBeUndefined()

      const shell = Run.described().on({ input: "chooseType", index: 2 })
      expect(CreateScreenModel.modelRefusal(shell.state)).toBe("a shell runs no agent")
    })

    /*
     * The whole reason the request is in the state. The far side keys its replay store by the
     * operation id, so a Retry after an answer that never arrived has to send the same id AND the
     * same body or it founds a second session - and every decided answer has to drop it, or a
     * later attempt would replay a decision instead of asking its own question.
     */
    it("keeps the request of an uncertain answer and drops it after a decided one", () =>
    {
      const uncertain = Run.remote().on(
        { input: "activate" },
        {
          input: "submitFailed",
          code: "timeout",
          detail: "no answer",
          retryCreate: { operationId: "op-1", spec: sentSpecConst },
        },
      )
      expect(uncertain.state.pendingCreate)
        .toEqual({ operationId: "op-1", spec: sentSpecConst })
      expect(uncertain.state.submitting).toBe(false)

      const decided = uncertain.on(
        { input: "activate" },
        { input: "submitFailed", code: "invalid-request", detail: "no" },
      )
      expect(decided.state.pendingCreate).toBeNull()
    })

    // A decided answer with a different body next time: the same id would be a conflict, not a replay.
    it("gives a confirmed setup a new operation id", () =>
    {
      const asked = Run.remote().on(
        { input: "activate" },
        {
          input: "submitFailed",
          code: "setup-not-acknowledged",
          detail: "the project asks to run its own commands",
          setup: { commands: ["pnpm install"], hash: "hash-1" },
          retryCreate: { operationId: "op-1", spec: sentSpecConst },
        },
      )
      expect(asked.state.pendingCreate).not.toBeNull()

      const agreed = asked.on({ input: "acknowledgeSetup" })

      expect(agreed.state.pendingCreate).toBeNull()
      expect(agreed.state.acknowledgeSetup).toBe("hash-1")
      expect(agreed.effects).toEqual([{ effect: "submit" }])
    })

    // Losing the computer mid-flow is a state, not a fault: the form stays, the submit stops.
    it("keeps the card and starts nothing once the target is gone", () =>
    {
      const lost = Run.remote().on(
        { input: "nameChanged", name: "the wire" },
        { input: "targetLost" },
      )

      expect(lost.state.targetLost).toBe(true)
      expect(lost.state.name).toBe("the wire")
      expect(lost.on({ input: "activate" }).effects).toEqual([])
    })

    it("throws on a target kind nobody has decided about", () =>
    {
      expect(() => CreateScreenModel.endpointOf({ kind: "relayed" } as never))
        .toThrow(/Unknown launcher target/)
    })
  })

  describe("dialog-wide keyboard shortcuts", () =>
  {
    it("gives every choice across all rows a unique key so shortcuts work from any row", () =>
    {
      const state = Run.numbered().on(
        { input: "accountsLoaded", remoteEndpointId: null, accounts: [mainAccount, secondAccount] },
        { input: "setField", field: "agent" },
      ).state

      // Agent marks (C/X/A)
      expect(CreateScreenModel.shortcutInputOf(state, "c"))
        .toEqual({ input: "chooseAgent", agentId: "claude" })
      expect(CreateScreenModel.shortcutInputOf(state, "X"))
        .toEqual({ input: "chooseAgent", agentId: "codex" })
      expect(CreateScreenModel.shortcutInputOf(state, "a"))
        .toEqual({ input: "chooseAgent", agentId: "antigravity" })

      // Type letters (R/F/O/S) work directly while standing on Agent row — no ArrowDown needed.
      expect(CreateScreenModel.typeShortcutsOf(CreateScreenModel.typesOf(state)))
        .toEqual(["R", "F", "O", "S"])
      expect(CreateScreenModel.shortcutInputOf(state, "r")).toEqual({ input: "chooseType", index: 0 })
      expect(CreateScreenModel.shortcutInputOf(state, "f")).toEqual({ input: "chooseType", index: 1 })
      expect(CreateScreenModel.shortcutInputOf(state, "o")).toEqual({ input: "chooseType", index: 2 })
      expect(CreateScreenModel.shortcutInputOf(state, "s")).toEqual({ input: "chooseType", index: 3 })

      // Isolation (0 = None, W = toggle Worktree) works from any row, including Czech Digit0.
      expect(CreateScreenModel.shortcutInputOf(state, "0"))
        .toEqual({ input: "chooseIsolation", worktree: false })
      expect(CreateScreenModel.shortcutInputOf(state, "é", { code: "Digit0", shiftKey: false }))
        .toEqual({ input: "chooseIsolation", worktree: false })
      expect(CreateScreenModel.shortcutInputOf(state, "w")).toEqual({ input: "toggleWorktree" })

      // Account (1..9) works from any row, including unshifted Czech top-row Digit1/Digit2.
      expect(CreateScreenModel.shortcutInputOf(state, "1"))
        .toEqual({ input: "chooseAccount", accountId: "main" })
      expect(CreateScreenModel.shortcutInputOf(state, "2"))
        .toEqual({ input: "chooseAccount", accountId: "second" })
      expect(CreateScreenModel.shortcutInputOf(state, "+", { code: "Digit1", shiftKey: false }))
        .toEqual({ input: "chooseAccount", accountId: "main" })
      expect(CreateScreenModel.shortcutInputOf(state, "ě", { code: "Digit2", shiftKey: false }))
        .toEqual({ input: "chooseAccount", accountId: "second" })
      expect(CreateScreenModel.shortcutInputOf(state, "3")).toBeNull()

      // Name (N) works from any row.
      expect(CreateScreenModel.shortcutInputOf(state, "n")).toEqual({ input: "nameFocus" })

      // On a card opened on a session, Continue/Fork moves to index 0 and keeps O.
      const forking = Run.forking().state
      expect(CreateScreenModel.typeShortcutsOf(CreateScreenModel.typesOf(forking)))
        .toEqual(["O", "R", "F", "S"])
      expect(CreateScreenModel.shortcutInputOf(forking, "o")).toEqual({ input: "chooseType", index: 0 })
      expect(CreateScreenModel.shortcutInputOf(forking, "r")).toEqual({ input: "chooseType", index: 1 })
    })

    it("filters existing sessions by C/X/A and * from any row in Continue/Fork", () =>
    {
      const state = Run.existing().on({ input: "setField", field: "existingSessions" }).state

      expect(CreateScreenModel.shortcutInputOf(state, "c"))
        .toEqual({ input: "chooseExistingAgent", agentId: "claude" })
      expect(CreateScreenModel.shortcutInputOf(state, "x"))
        .toEqual({ input: "chooseExistingAgent", agentId: "codex" })
      expect(CreateScreenModel.shortcutInputOf(state, "a"))
        .toEqual({ input: "chooseExistingAgent", agentId: "antigravity" })
      expect(CreateScreenModel.shortcutInputOf(state, "*", { code: "Digit8", shiftKey: true }))
        .toEqual({ input: "chooseExistingAgent", agentId: "all" })
      // Isolation 0 is ignored in Continue/Fork where Isolation is not shown.
      expect(CreateScreenModel.shortcutInputOf(state, "0")).toBeNull()
      // Switching back to Raw works directly with R.
      expect(CreateScreenModel.shortcutInputOf(state, "r")).toEqual({ input: "chooseType", index: 0 })
    })

    it("does not select an account with 1..9 when no Account row is drawn", () =>
    {
      const singleAccount = Run.numbered().on(
        { input: "accountsLoaded", remoteEndpointId: null, accounts: [mainAccount] },
        { input: "setField", field: "agent" },
      ).state
      expect(CreateScreenModel.shortcutInputOf(singleAccount, "1")).toBeNull()
    })

    it("picks remote models by D and 1..9 while keeping Account 1..9 when multiple accounts exist", () =>
    {
      const remoteNoAccounts = Run.described().on({ input: "setField", field: "agent" }).state
      expect(CreateScreenModel.shortcutInputOf(remoteNoAccounts, "d"))
        .toEqual({ input: "chooseModel", modelId: null })
      expect(CreateScreenModel.shortcutInputOf(remoteNoAccounts, "1"))
        .toEqual({ input: "chooseModel", modelId: null })
      expect(CreateScreenModel.shortcutInputOf(remoteNoAccounts, "2"))
        .toEqual({ input: "chooseModel", modelId: "opus" })
      expect(CreateScreenModel.shortcutInputOf(remoteNoAccounts, "3"))
        .toEqual({ input: "chooseModel", modelId: "claude-fable-5" })
      expect(CreateScreenModel.shortcutInputOf(remoteNoAccounts, "!", { code: "Digit1", shiftKey: true }))
        .toBeNull()

      const remoteWithAccounts = Run.described().on(
        { input: "accountsLoaded", remoteEndpointId: "endpoint-a", accounts: [mainAccount, secondAccount] },
        { input: "setField", field: "agent" },
      ).state
      expect(CreateScreenModel.shortcutInputOf(remoteWithAccounts, "2"))
        .toEqual({ input: "chooseAccount", accountId: "second" })
      expect(CreateScreenModel.shortcutInputOf({ ...remoteWithAccounts, field: "model" }, "2"))
        .toEqual({ input: "chooseModel", modelId: "opus" })
    })
  })

  it("appends agentLanguage once to the referencePromptOf instruction paragraph before referenceText", () =>
  {
    const referenceText = "AppJamatV3 session\njamat session id: \"s-1\""
    const plain = CreateScreenModel.referencePromptOf(referenceText)
    expect(CreateScreenModel.referencePromptOf(referenceText, undefined)).toBe(plain)
    expect(CreateScreenModel.referencePromptOf(referenceText, "")).toBe(plain)

    const withCzech = CreateScreenModel.referencePromptOf(referenceText, "Czech")
    const sentence = "Write to the person in Czech; code, commits, tickets and documents follow the project's language rules."
    expect(withCzech).toContain(` ${sentence}\n\n${referenceText}`)
    expect(withCzech.split(sentence)).toHaveLength(2)
  })

  describe("SVN start preview facts (WS-CRT-16, WS-CRT-17)", () =>
  {
    it("names the start revision, uncommitted file count and checkout size, and drops size when null", () =>
    {
      const chosen = Run.numbered().on({ input: "chooseIsolation", worktree: true })
      const full = chosen.on({
        input: "worktreePreviewLoaded",
        path: projectPathConst,
        answer: {
          ok: true,
          preview: {
            kind: "svn",
            ownerDir: projectPathConst,
            owner: "project",
            token: "015",
            start: {
              revision: 2709,
              uncommitted: [".aidocs/plans/plan.md", "src/a.ts", "src/b.ts"],
              uncommittedMore: 0,
              checkoutBytes: 1_400_000_000,
            },
          },
        },
      })
      expect(CreateScreenModel.worktreeStartOf(full.state)).toEqual({
        summary: "Starts from HEAD r2709; 3 uncommitted files stay in the main copy; checkout about 1.4 GB",
        uncommitted: [".aidocs/plans/plan.md", "src/a.ts", "src/b.ts"],
        uncommittedMore: 0,
      })

      const noSize = chosen.on({
        input: "worktreePreviewLoaded",
        path: projectPathConst,
        answer: {
          ok: true,
          preview: {
            kind: "svn",
            ownerDir: projectPathConst,
            owner: "project",
            token: "015",
            start: {
              revision: 2709,
              uncommitted: ["plan.md"],
              uncommittedMore: 0,
              checkoutBytes: null,
            },
          },
        },
      })
      expect(CreateScreenModel.worktreeStartOf(noSize.state)).toEqual({
        summary: "Starts from HEAD r2709; 1 uncommitted file stays in the main copy",
        uncommitted: ["plan.md"],
        uncommittedMore: 0,
      })

      const clean = chosen.on({
        input: "worktreePreviewLoaded",
        path: projectPathConst,
        answer: {
          ok: true,
          preview: {
            kind: "svn",
            ownerDir: projectPathConst,
            owner: "project",
            token: "015",
            start: {
              revision: 42,
              uncommitted: [],
              uncommittedMore: 0,
              checkoutBytes: 5_200_000,
            },
          },
        },
      })
      expect(CreateScreenModel.worktreeStartOf(clean.state)).toEqual({
        summary: "Starts from HEAD r42; checkout about 5.2 MB",
        uncommitted: [],
        uncommittedMore: 0,
      })

      const git = chosen.on({
        input: "worktreePreviewLoaded",
        path: projectPathConst,
        answer: {
          ok: true,
          preview: { kind: "git", ownerDir: projectPathConst, owner: "project", token: "015" },
        },
      })
      expect(CreateScreenModel.worktreeStartOf(git.state)).toBeNull()
    })
  })
})
