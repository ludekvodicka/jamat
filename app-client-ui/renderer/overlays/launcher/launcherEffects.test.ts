import { afterEach, describe, expect, it, vi } from "vitest"

import type { AppClientUiBridge } from "../../../shared/appClientUiIpc"
import type { TerminalTarget } from "../../../shared/terminalTarget"
import type { PanelOpenOutcome } from "../../shell/appShell.types"
import type { CreateScreenInput, CreateScreenState } from "./create/createScreenModel"
import { CreateScreenModel } from "./create/createScreenModel"
import { LauncherFixtures } from "./fixtures/launcherFixtures"
import { LauncherEffects, type LauncherPorts } from "./launcherEffects"
import type { LauncherInput } from "./projects/launcherModel"
import { ControlBridgeFixture } from "../../ipc/fixtures/controlBridgeFixture"
import { AppControl } from "../../ipc/appControl"
import { WorkflowPortsOf } from "../../workflow/workflowPorts"

/**
 * The I/O layer of the launcher, and the one thing about it that cannot be seen from the models: an
 * answer has to say which project it is an answer ABOUT. The models drop a mismatch, and a model
 * cannot tell that the effect handed it the wrong name in the first place.
 */
describe("app-client-ui/renderer/overlays/launcher/launcherEffects", () =>
{
  it("loads local account views through the shared operation registry", async () =>
  {
    const accounts = [{ agentId: "claude", accountId: "second", label: "Second", isMain: false,
      state: "active", identity: null, profileProblem: null }]
    installControl(new ControlBridgeFixture().on("accounts.list", { ok: true, value: accounts }))
    const create = vi.fn()
    await LauncherEffects.runCreate({ effect: "fetchAccounts", remoteEndpointId: null },
      CreateScreenModel.opened({ mode: "adHoc", path: "Q:/fixture" }).state, { create } as unknown as LauncherPorts)
    expect(create).toHaveBeenCalledWith({ input: "accountsLoaded", remoteEndpointId: null, accounts })
  })

  it("adds the local quota routes after the accounts", async () =>
  {
    const accounts = [{ agentId: "claude", accountId: "main", label: "Main", isMain: true,
      state: "active", identity: null, profileProblem: null }]
    const routes = [{ ...accounts[0], accountId: "antigravity", label: "Antigravity", isMain: false,
      route: { agentId: "antigravity", model: "claude-opus-5-5-high" } }]
    installControl(new ControlBridgeFixture().on("accounts.list", { ok: true, value: accounts }).on("accounts.routes", { ok: true, value: routes }))
    const create = vi.fn()
    await LauncherEffects.runCreate({ effect: "fetchAccounts", remoteEndpointId: null },
      CreateScreenModel.opened({ mode: "adHoc", path: "Q:/fixture" }).state, { create } as unknown as LauncherPorts)
    expect(create).toHaveBeenCalledWith({ input: "accountsLoaded", remoteEndpointId: null, accounts: [...accounts, ...routes] })
  })

  it.each([true, false])("reads the target account offer and handles an old peer, offered=%s", async offered =>
  {
    const accounts = [{ agentId: "claude", accountId: "second", label: "Second", isMain: false,
      state: "active", identity: null, profileProblem: null }]
    const listAccounts = vi.fn(() => Promise.resolve({ ok: true, value: offered ? { ok: true, value: accounts }
      : { ok: false, error: { code: "forbidden", detail: "Remote peer did not grant agents.accounts" } } }))
    ;(window as unknown as { appClient: unknown }).appClient = { remote: { listAccounts } }
    const create = vi.fn()
    const state = CreateScreenModel.opened({ mode: "adHoc", path: "Q:/fixture" },
      { target: { kind: "remote", remoteEndpointId: "peer", displayName: "Peer" } }).state
    await LauncherEffects.runCreate({ effect: "fetchAccounts", remoteEndpointId: "peer" }, state, { create } as unknown as LauncherPorts)
    expect(listAccounts).toHaveBeenCalledWith("peer")
    expect(create).toHaveBeenCalledWith({ input: "accountsLoaded", remoteEndpointId: "peer", accounts: offered ? accounts : [] })
  })

  afterEach(() =>
  {
    vi.restoreAllMocks()
    delete (window as unknown as { appClient?: unknown }).appClient
  })

  it("fetches the session reference and passes it as initialPrompt on a local reference create, without burning a number on failure", async () =>
  {
    const referenceText = "AppJamatV3 session\nreference version: 2\njamat session id: \"s-src\""
    const control = new ControlBridgeFixture()
      .on("sessions.reference", { ok: true, value: { text: referenceText } })
      .on("sessions.allocateNumber", { ok: true, value: { token: "015" } })
    installControl(control)
    const createSession = vi.spyOn(AppControl, "createSession")
      .mockResolvedValue({ ok: true, value: { ok: true, value: { sessionId: "s-new", tabTitle: "AppJamatV3 - wire" } } })
    const ports = { openTerminal: vi.fn(() => Promise.resolve({ kind: "opened", panelId: "terminal:s-new" })), create: vi.fn(),
      markHandedOff: vi.fn(), close: vi.fn() } as unknown as LauncherPorts
    const state = {
      ...CreateScreenModel.opened(
        { mode: "project", categoryId: "nodejs", projectName: "AppJamatV3", projectPath: "C:/Projects/AppJamatV3" },
        { agentId: "antigravity", name: "wire", reference: { sessionId: "s-src", title: "014 - wire" } },
      ).state,
      token: "015",
    }
    await LauncherEffects.runCreate({ effect: "submit" }, state, ports)
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      kind: "agent",
      title: "015 - wire",
      agent: expect.objectContaining({
        agentId: "antigravity",
        mode: "new",
        initialPrompt: CreateScreenModel.referencePromptOf(referenceText),
      }) as unknown,
    }))

    const refusing = new ControlBridgeFixture()
      .on("sessions.reference", ControlBridgeFixture.library({ ok: false, code: "not-found", detail: "Session s-src does not exist" }))
      .on("sessions.allocateNumber", { ok: true, value: { token: "016" } })
    installControl(refusing)
    createSession.mockClear()
    const failed = vi.fn()
    await LauncherEffects.runCreate({ effect: "submit" }, state, { ...ports, create: failed })
    expect(refusing.bodiesOf("sessions.allocateNumber")).toEqual([])
    expect(createSession).not.toHaveBeenCalled()
    expect(failed).toHaveBeenCalledWith({
      input: "submitFailed",
      code: "reference",
      detail: "Reading session reference failed: not-found: Session s-src does not exist",
    })
  })

  it("passes target-local reference text as initialPrompt on a remote reference create", async () =>
  {
    const calls: unknown[][] = []
    ;(window as unknown as { appClient: unknown }).appClient = {
      remote: {
        selectSession: () => Promise.resolve({ ok: true, value: { ok: true, value: undefined } }),
        createSession: (...args: unknown[]) =>
        {
          calls.push(args)
          return Promise.resolve({ ok: true, value: { ok: true, value: { session: { sessionId: "r-new", tabTitle: "Studio - wire" } } } })
        },
      },
    }
    const referenceText = "AppJamatV3 session\nsession: \"014 - wire\"\njamat session id: \"r-src\""
    const ports = { openTerminal: vi.fn(() => Promise.resolve({ kind: "opened", panelId: "terminal:r-new" })), create: vi.fn(),
      markHandedOff: vi.fn(), close: vi.fn() } as unknown as LauncherPorts
    const state = CreateScreenModel.opened(
      { mode: "project", categoryId: "nodejs", projectName: "AppJamatV3", projectPath: "C:/Projects/AppJamatV3" },
      {
        target: { kind: "remote", remoteEndpointId: "endpoint-a", displayName: "Studio" },
        agentId: "codex",
        name: "wire",
        reference: { sessionId: "r-src", title: "014 - wire", referenceText },
      },
    ).state
    await LauncherEffects.runCreate({ effect: "submit" }, state, ports)
    expect(calls).toEqual([[
      "endpoint-a",
      expect.objectContaining({
        kind: "agent",
        agent: expect.objectContaining({
          agentId: "codex",
          mode: "new",
          initialPrompt: CreateScreenModel.referencePromptOf(referenceText),
        }) as unknown,
      }) as unknown,
      expect.any(String) as unknown,
    ]])
  })

  it("includes configured agentLanguage in local and remote reference creates and tolerates agentSettings.get failure", async () =>
  {
    const referenceText = "AppJamatV3 session\njamat session id: \"s-src\""
    const control = new ControlBridgeFixture()
      .on("sessions.reference", { ok: true, value: { text: referenceText } })
      .on("sessions.allocateNumber", { ok: true, value: { token: "015" } })
      .on("agentSettings.get", { ok: true, value: {
        claude: { yolo: false }, codex: { yolo: false }, antigravity: { yolo: false }, agentLanguage: "Czech",
      } })
    installControl(control)
    const createSession = vi.spyOn(AppControl, "createSession")
      .mockResolvedValue({ ok: true, value: { ok: true, value: { sessionId: "s-new", tabTitle: "AppJamatV3 - wire" } } })
    const ports = { openTerminal: vi.fn(() => Promise.resolve({ kind: "opened", panelId: "terminal:s-new" })), create: vi.fn(),
      markHandedOff: vi.fn(), close: vi.fn() } as unknown as LauncherPorts
    const localState = {
      ...CreateScreenModel.opened(
        { mode: "project", categoryId: "nodejs", projectName: "AppJamatV3", projectPath: "C:/Projects/AppJamatV3" },
        { agentId: "claude", name: "wire", reference: { sessionId: "s-src", title: "014 - wire" } },
      ).state,
      token: "015",
    }
    await LauncherEffects.runCreate({ effect: "submit" }, localState, ports)
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({
        initialPrompt: CreateScreenModel.referencePromptOf(referenceText, "Czech"),
      }) as unknown,
    }))

    // Failing agentSettings.get must never block local reference creation.
    const failingControl = new ControlBridgeFixture()
      .on("sessions.reference", { ok: true, value: { text: referenceText } })
      .on("sessions.allocateNumber", { ok: true, value: { token: "016" } })
      .failChannel("agentSettings.get", "unavailable")
    installControl(failingControl)
    createSession.mockClear()
    await LauncherEffects.runCreate({ effect: "submit" }, localState, ports)
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({
        initialPrompt: CreateScreenModel.referencePromptOf(referenceText),
      }) as unknown,
    }))

    // Remote reference create reads local agentLanguage when control bridge is available.
    const remoteCalls: unknown[][] = []
    ;(window as unknown as { appClient: unknown }).appClient = {
      control: control.bridge(),
      remote: {
        selectSession: () => Promise.resolve({ ok: true, value: { ok: true, value: undefined } }),
        createSession: (...args: unknown[]) =>
        {
          remoteCalls.push(args)
          return Promise.resolve({ ok: true, value: { ok: true, value: { session: { sessionId: "r-new", tabTitle: "Studio - wire" } } } })
        },
      },
    }
    const remoteState = CreateScreenModel.opened(
      { mode: "project", categoryId: "nodejs", projectName: "AppJamatV3", projectPath: "C:/Projects/AppJamatV3" },
      {
        target: { kind: "remote", remoteEndpointId: "endpoint-a", displayName: "Studio" },
        agentId: "codex",
        name: "wire",
        reference: { sessionId: "r-src", title: "014 - wire", referenceText },
      },
    ).state
    await LauncherEffects.runCreate({ effect: "submit" }, remoteState, ports)
    expect(remoteCalls).toEqual([[
      "endpoint-a",
      expect.objectContaining({
        agent: expect.objectContaining({
          initialPrompt: CreateScreenModel.referencePromptOf(referenceText, "Czech"),
        }) as unknown,
      }) as unknown,
      expect.any(String) as unknown,
    ]])
  })

  it("opens Session actions after a local worktree create and leaves ordinary creates alone", async () =>
  {
    vi.spyOn(AppControl, "createSession").mockResolvedValue({ ok: true, value: { ok: true, value: { sessionId: "s1", tabTitle: "Work" } } })
    const open = vi.spyOn(WorkflowPortsOf, "openWorkflow").mockImplementation(() => {})
    const ports = { openTerminal: vi.fn(() => Promise.resolve({ kind: "opened", panelId: "terminal:s1" })), create: vi.fn(),
      markHandedOff: vi.fn(), close: vi.fn() } as unknown as LauncherPorts
    const state = CreateScreenModel.opened({ mode: "adHoc", path: "Q:/Work" }, { name: "task" }).state
    await LauncherEffects.runCreate({ effect: "submit" }, state, ports)
    expect(open).not.toHaveBeenCalled()
    await LauncherEffects.runCreate({ effect: "submit" }, { ...state, worktree: true }, ports)
    expect(open).toHaveBeenCalledWith("s1")
  })

  it("asks the library where a worktree would stand and names the directory it answered for", async () =>
  {
    const preview = { kind: "svn", ownerDir: "Q:/Work", owner: "project", token: "001" }
    const control = new ControlBridgeFixture()
      .on("sessions.worktreePreview", ControlBridgeFixture.library({ ok: true, value: preview }))
    installControl(control)
    const reported: CreateScreenInput[] = []
    const ports = { create: (input: CreateScreenInput) => reported.push(input) } as unknown as LauncherPorts
    const state = CreateScreenModel.opened({ mode: "adHoc", path: "Q:/Work/src" }).state
    await LauncherEffects.runCreate({ effect: "fetchWorktreePreview", directory: { mode: "adHoc", path: "Q:/Work/src" } }, state, ports)
    expect(reported).toEqual([{ input: "worktreePreviewLoaded", path: "Q:/Work/src", answer: { ok: true, preview } }])

    const refusing = new ControlBridgeFixture().on("sessions.worktreePreview",
      ControlBridgeFixture.library({ ok: false, code: "invalid-spec", detail: "a collection of independent projects" }))
    installControl(refusing)
    reported.length = 0
    await LauncherEffects.runCreate({ effect: "fetchWorktreePreview", directory: { mode: "adHoc", path: "Q:/Work/src" } }, state, ports)
    expect(reported).toEqual([{ input: "worktreePreviewLoaded", path: "Q:/Work/src",
      answer: { ok: false, detail: "a collection of independent projects" } }])
  })

  /** Only what a history read touches; everything else on the bridge would be noise here. */
  function install(answer: "ok" | "refused" | "unreachable"): void
  {
    const control = new ControlBridgeFixture()
      .on("sessions.historyReferences", { ok: true, value: { references: [] } })
    if (answer === "unreachable") control.failChannel("projects.sessions", "the main process is gone")
    else if (answer === "refused")
      control.on("projects.sessions", ControlBridgeFixture.library({ ok: false, code: "not-found", detail: "no such project" }))
    else control.on("projects.sessions", { ok: true, value: { merged: [], claude: [], codex: [] } })
    installControl(control)
  }

  function installControl(control: ControlBridgeFixture): void
  {
    ;(window as unknown as { appClient: Pick<AppClientUiBridge, "control"> }).appClient = { control: control.bridge() }
  }

  async function read(answer: "ok" | "refused" | "unreachable"): Promise<CreateScreenInput[]>
  {
    install(answer)
    const reported: CreateScreenInput[] = []
    const ports = {
      create: (input: CreateScreenInput) => reported.push(input),
    } as unknown as LauncherPorts
    await LauncherEffects.runCreate(
      {
        effect: "fetchExistingSessions",
        categoryId: "nodejs",
        projectName: "AppJamatV3",
        projectPath: "C:/Projects/NodeJs/AppJamatV3",
      },
      CreateScreenModel.opened({
        mode: "project",
        categoryId: "nodejs",
        projectName: "AppJamatV3",
        projectPath: "C:/Projects/NodeJs/AppJamatV3",
      }).state,
      ports,
    )
    return reported
  }

  it("names the project its summaries are of", async () =>
  {
    expect(await read("ok")).toEqual([{
      input: "existingSessionsLoaded",
      categoryId: "nodejs",
      projectName: "AppJamatV3",
      summaries: [],
    }])
  })

  it("asks for a fresh listing when the effect says so, so a card shows a project made since the last one (UA1-J13-7)", async () =>
  {
    const control = new ControlBridgeFixture().on("projects.listing", { ok: true, value: LauncherFixtures.web() })
    installControl(control)

    await LauncherEffects.run(
      { effect: "fetchProjects", categoryId: "web", sort: "alpha", remoteEndpointId: null, fresh: true },
      { dispatch: () => undefined } as unknown as LauncherPorts,
    )

    expect(control.bodiesOf("projects.listing")).toEqual([{ categoryId: "web", sort: "alpha", fresh: true }])
  })

  it("returns the sort that produced a project listing", async () =>
  {
    const control = new ControlBridgeFixture().on("projects.listing", { ok: true, value: LauncherFixtures.web() })
    installControl(control)
    const reported: LauncherInput[] = []

    await LauncherEffects.run(
      { effect: "fetchProjects", categoryId: "web", sort: "alpha", remoteEndpointId: null },
      { dispatch: (input: LauncherInput) => reported.push(input) } as unknown as LauncherPorts,
    )

    expect(control.bodiesOf("projects.listing")).toEqual([{ categoryId: "web", sort: "alpha" }])
    expect(reported).toEqual([{
      input: "projectsLoaded",
      categoryId: "web",
      sort: "alpha",
      listing: LauncherFixtures.web(),
    }])
  })

  it("returns the category and sort that a project listing failure belongs to", async () =>
  {
    installControl(new ControlBridgeFixture().failChannel("projects.listing", "bridge down"))
    const reported: LauncherInput[] = []

    await LauncherEffects.run(
      { effect: "fetchProjects", categoryId: "web", sort: "alpha", remoteEndpointId: null },
      { dispatch: (input: LauncherInput) => reported.push(input) } as unknown as LauncherPorts,
    )

    expect(reported).toEqual([{
      input: "projectsLoadFailed",
      categoryId: "web",
      sort: "alpha",
      detail: "bridge down",
    }])
  })

  // Both failures too: a failure written into another project's screen is a red line about a
  // project that is fine, on a screen that is still waiting for its own answer.
  it("names the project a refusal is about", async () =>
  {
    expect(await read("refused")).toEqual([{
      input: "existingSessionsFailed",
      categoryId: "nodejs",
      projectName: "AppJamatV3",
      detail: "not-found: no such project",
    }])
  })

  it("names the project a channel failure is about", async () =>
  {
    expect(await read("unreachable")).toEqual([{
      input: "existingSessionsFailed",
      categoryId: "nodejs",
      projectName: "AppJamatV3",
      detail: "the main process is gone",
    }])
  })

  /*
   * The remote half. What is proven here is the thing no model can prove: which computer was asked,
   * with which id, and whether a second attempt is the same operation or another one.
   */
  describe("a card aimed at another computer", () =>
  {
    const remoteTargetConst = {
      kind: "remote" as const,
      remoteEndpointId: "endpoint-a",
      displayName: "Studio",
    }
    const bindingConst = {
      mode: "project" as const,
      categoryId: "nodejs",
      projectName: "AppJamatV3",
      projectPath: "C:/Projects/NodeJs/AppJamatV3",
    }

    function remoteState(overrides: Partial<CreateScreenState> = {})
    {
      return {
        ...CreateScreenModel.opened(bindingConst, { target: remoteTargetConst }).state,
        ...overrides,
      }
    }

    function installRemote(answers: {
      createSession?: unknown
      describeAgents?: unknown
      listProjects?: unknown
      snapshot?: unknown
    }, record: { calls: unknown[][] })
    {
      ;(window as unknown as { appClient: unknown }).appClient = {
        remote: {
          selectSession: () => Promise.resolve({ ok: true, value: { ok: true, value: undefined } }),
          createSession: (...args: unknown[]) =>
          {
            record.calls.push(["createSession", ...args])
            return Promise.resolve(answers.createSession)
          },
          describeAgents: (...args: unknown[]) =>
          {
            record.calls.push(["describeAgents", ...args])
            return Promise.resolve(answers.describeAgents)
          },
          listProjects: (...args: unknown[]) =>
          {
            record.calls.push(["listProjects", ...args])
            return Promise.resolve(answers.listProjects)
          },
          snapshot: () =>
          {
            record.calls.push(["snapshot"])
            return Promise.resolve(answers.snapshot)
          },
        },
      }
    }

    function portsOf(
      reported: CreateScreenInput[],
      openTerminal: (target: TerminalTarget) => Promise<PanelOpenOutcome> = () =>
        Promise.resolve({ kind: "opened", panelId: "terminal" }),
    ): LauncherPorts
    {
      return {
        create: (input: CreateScreenInput) => reported.push(input),
        openTerminal,
        markHandedOff: () => undefined,
        close: () => undefined,
      } as unknown as LauncherPorts
    }

    /**
     * The one that matters. A create whose answer never arrived is retried with the id the screen
     * kept, so the far side's replay store answers with what it decided rather than founding a
     * second session. A fresh id per call is exactly the bug this holds shut.
     */
    it("sends the same operation id again after an uncertain answer", async () =>
    {
      const record = { calls: [] as unknown[][] }
      installRemote({
        createSession: { ok: true, value: { ok: false, error: { code: "timeout", detail: "no answer" } } },
      }, record)
      const reported: CreateScreenInput[] = []

      await LauncherEffects.runCreate({ effect: "submit" }, remoteState(), portsOf(reported))
      const first = reported[0]
      if (first?.input !== "submitFailed") throw new Error("The first attempt did not fail")
      expect(first.retryCreate?.operationId).toBeTypeOf("string")

      // The name is typed into between the two attempts: the retry must still send what the first
      // one sent, because the same id with a different body is a conflict rather than a replay.
      await LauncherEffects.runCreate(
        { effect: "submit" },
        remoteState({ pendingCreate: first.retryCreate ?? null, name: "typed after the timeout" }),
        portsOf(reported),
      )

      const sent = record.calls.filter((call) => call[0] === "createSession")
      expect(sent).toHaveLength(2)
      expect(sent[0]?.[1]).toBe("endpoint-a")
      expect(sent[1]?.[3]).toBe(sent[0]?.[3])
      expect(sent[1]?.[3]).toBe(first.retryCreate?.operationId)
      expect(sent[1]?.[2]).toEqual(sent[0]?.[2])
    })

    it("opens a shared setup view after creating a remote worktree and releases its temporary lease", async () =>
    {
      const record = { calls: [] as unknown[][] }
      installRemote({ createSession: { ok: true, value: { ok: true, value: { session: { sessionId: "child", tabTitle: "Child" } } } } }, record)
      const openView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: { viewId: "setup-view" } } }))
      const openSharedItem = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: {} } }))
      const closeView = vi.fn(() => Promise.resolve({ ok: true, value: { ok: true, value: null } }))
      Object.assign(window.appClient.remote, { openView, openSharedItem, closeView })
      const opened = vi.fn((): Promise<PanelOpenOutcome> => Promise.resolve({ kind: "opened", panelId: "child" }))
      await LauncherEffects.runCreate({ effect: "submit" }, remoteState({ name: "Child", worktree: true }), portsOf([], opened))
      expect(record.calls[0]).toEqual(["createSession", "endpoint-a", expect.objectContaining({ worktree: { slug: "Child" }, deferSetupAgreement: true }) as unknown, expect.any(String) as unknown])
      expect(openView).toHaveBeenCalledWith("endpoint-a", "child")
      expect(openSharedItem).toHaveBeenCalledWith("endpoint-a", "setup-view", { openId: expect.any(String) as unknown, item: { kind: "workflow" } })
      expect(closeView).toHaveBeenCalledWith("endpoint-a", "setup-view")
      expect(opened).toHaveBeenCalledWith({ kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "child" }, "Child")
    })

    // A decided refusal is not replayed: the id is dropped, and the next attempt mints its own.
    it("drops the operation id when the answer was a decision", async () =>
    {
      const record = { calls: [] as unknown[][] }
      installRemote({
        createSession: {
          ok: true,
          value: { ok: false, error: { code: "invalid-request", detail: "the spec is wrong" } },
        },
      }, record)
      const reported: CreateScreenInput[] = []

      await LauncherEffects.runCreate({ effect: "submit" }, remoteState(), portsOf(reported))

      expect(reported).toEqual([{
        input: "submitFailed",
        code: "invalid-request",
        detail: "the spec is wrong",
      }])
    })

    // The channel failing says nothing about whether the request reached that computer.
    it("treats a channel failure as the most uncertain answer there is", async () =>
    {
      const record = { calls: [] as unknown[][] }
      installRemote({ createSession: { ok: false, error: "the main process is gone" } }, record)
      const reported: CreateScreenInput[] = []

      await LauncherEffects.runCreate({ effect: "submit" }, remoteState(), portsOf(reported))

      const failure = reported[0]
      if (failure?.input !== "submitFailed") throw new Error("The attempt did not fail")
      expect(failure.code).toBe("transport")
      expect(failure.retryCreate?.operationId).toBe(record.calls[0]?.[3])
    })

    it("draws the tab of a session founded on that computer, through that endpoint", async () =>
    {
      const record = { calls: [] as unknown[][] }
      installRemote({
        createSession: {
          ok: true,
          value: {
            ok: true,
            value: { session: { sessionId: "remote-9", tabTitle: "AppJamatV3 - 009" } },
          },
        },
      }, record)
      const opened: [TerminalTarget, string][] = []
      const ports = portsOf([], (target) =>
      {
        opened.push([target, "AppJamatV3 - 009"])
        return Promise.resolve({ kind: "opened", panelId: "terminal" })
      })

      await LauncherEffects.runCreate({ effect: "submit" }, remoteState(), ports)

      expect(opened).toEqual([[
        { kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "remote-9" },
        "AppJamatV3 - 009",
      ]])
    })

    /*
     * The reading half of the model row, and the one answer that decides the whole feature.
     * `forbidden` comes back WITHOUT a round trip - the peer channel never negotiated the
     * capability - and it is reported as a refusal rather than as a failure, because a refusal is
     * that target's final answer and the offer must never be drawn for it.
     */
    it("reads the target’s agents and marks a target without the capability as refused", async () =>
    {
      const record = { calls: [] as unknown[][] }
      const reported: CreateScreenInput[] = []
      installRemote({
        describeAgents: {
          ok: true,
          value: {
            ok: true,
            value: {
              agents: [
                { agentId: "claude", configuredModel: "opus", models: [] },
                // Not an agent this build knows, and one with no catalog at all: both are dropped
                // rather than drawn, because the value crossed two processes and a network.
                { agentId: "gemini", configuredModel: null, models: [] },
                { agentId: "codex", configuredModel: null, models: "all of them" },
              ],
            },
          },
        },
      }, record)

      await LauncherEffects.runCreate(
        { effect: "describeAgents", remoteEndpointId: "endpoint-a" },
        remoteState(),
        portsOf(reported),
      )

      expect(record.calls).toEqual([["describeAgents", "endpoint-a"]])
      expect(reported).toEqual([{
        input: "agentsDescribed",
        remoteEndpointId: "endpoint-a",
        agents: [{ agentId: "claude", configuredModel: "opus", models: [] }],
      }])

      const refused: CreateScreenInput[] = []
      installRemote({
        describeAgents: {
          ok: true,
          value: {
            ok: false,
            error: { code: "forbidden", detail: "Remote peer did not grant agents.describe" },
          },
        },
      }, record)
      await LauncherEffects.runCreate(
        { effect: "describeAgents", remoteEndpointId: "endpoint-a" },
        remoteState(),
        portsOf(refused),
      )

      expect(refused).toEqual([{
        input: "agentsDescribeFailed",
        remoteEndpointId: "endpoint-a",
        refused: true,
        detail: "Remote peer did not grant agents.describe",
      }])
    })

    /* Anything but `forbidden` may answer differently next time, so the row offers to ask again. */
    it("marks an unreachable target as askable rather than as a refusal", async () =>
    {
      const record = { calls: [] as unknown[][] }
      const reported: CreateScreenInput[] = []
      installRemote({
        describeAgents: {
          ok: true,
          value: { ok: false, error: { code: "timeout", detail: "no answer" } },
        },
      }, record)

      await LauncherEffects.runCreate(
        { effect: "describeAgents", remoteEndpointId: "endpoint-a" },
        remoteState(),
        portsOf(reported),
      )

      expect(reported).toEqual([{
        input: "agentsDescribeFailed",
        remoteEndpointId: "endpoint-a",
        refused: false,
        detail: "no answer",
      }])
    })

    it("seeds the whole catalog from one call and names the computer it asked", async () =>
    {
      const record = { calls: [] as unknown[][] }
      installRemote({
        listProjects: {
          ok: true,
          value: {
            ok: true,
            value: {
              categories: [
                {
                  category: LauncherFixtures.categories()[0],
                  listing: { ok: true, value: LauncherFixtures.nodejs() },
                },
                {
                  category: LauncherFixtures.categories()[1],
                  listing: { ok: false, code: "not-found", detail: "gone" },
                },
              ],
            },
          },
        },
      }, record)
      const reported: LauncherInput[] = []

      await LauncherEffects.run(
        { effect: "fetchCategories", remoteEndpointId: "endpoint-a" },
        { dispatch: (input: LauncherInput) => reported.push(input) } as unknown as LauncherPorts,
      )

      expect(record.calls).toEqual([["listProjects", "endpoint-a", {}]])
      expect(reported).toEqual([
        {
          input: "projectsLoaded",
          remoteEndpointId: "endpoint-a",
          categoryId: "nodejs",
          sort: "recent",
          listing: LauncherFixtures.nodejs(),
        },
        { input: "projectsLoadFailed", remoteEndpointId: "endpoint-a", categoryId: "web", sort: "recent", detail: "not-found: gone" },
        { input: "categoriesLoaded", remoteEndpointId: "endpoint-a", categories: LauncherFixtures.categories().slice(0, 2) },
      ])
    })

    it("reads the target sessions of one project off the snapshot, without asking over the wire", async () =>
    {
      const record = { calls: [] as unknown[][] }
      installRemote({
        snapshot: {
          ok: true,
          value: {
            revision: 1,
            inbound: [],
            outbound: [{
              remoteEndpointId: "endpoint-a",
              status: "connected",
              sessions: {
                sessions: [
                  {
                    sessionId: "remote-1",
                    tabTitle: "AppJamatV3 - 007",
                    title: "007 - the wire",
                    life: "ended",
                    agent: { agentId: "claude" },
                    project: { kind: "project", projectPath: bindingConst.projectPath },
                  },
                  {
                    sessionId: "other-1",
                    tabTitle: "Elsewhere - 001",
                    title: "001 - elsewhere",
                    life: "live",
                    project: { kind: "project", projectPath: "Q:/elsewhere" },
                  },
                  {
                    sessionId: "tab-1",
                    tabTitle: "AppJamatV3 - tab",
                    title: "a tab",
                    life: "live",
                    project: { kind: "project", projectPath: bindingConst.projectPath },
                  },
                ],
              },
            }],
          },
        },
      }, record)
      const reported: CreateScreenInput[] = []

      await LauncherEffects.runCreate(
        {
          effect: "fetchRemoteSessions",
          remoteEndpointId: "endpoint-a",
          projectPath: bindingConst.projectPath,
        },
        remoteState(),
        portsOf(reported),
      )

      expect(reported).toEqual([{
        input: "remoteSessionsLoaded",
        projectPath: bindingConst.projectPath,
        sessions: [
          {
            sessionId: "remote-1",
            tabTitle: "AppJamatV3 - 007",
            title: "007 - the wire",
            agentId: "claude",
            running: false,
          },
          {
            sessionId: "tab-1",
            tabTitle: "AppJamatV3 - tab",
            title: "a tab",
            agentId: null,
            running: true,
          },
        ],
      }])
    })

    it("says so rather than listing nothing when the computer has gone", async () =>
    {
      const record = { calls: [] as unknown[][] }
      installRemote({
        snapshot: {
          ok: true,
          value: {
            revision: 1,
            inbound: [],
            outbound: [{ remoteEndpointId: "endpoint-a", status: "offline", sessions: null }],
          },
        },
      }, record)
      const reported: CreateScreenInput[] = []

      await LauncherEffects.runCreate(
        {
          effect: "fetchRemoteSessions",
          remoteEndpointId: "endpoint-a",
          projectPath: bindingConst.projectPath,
        },
        remoteState(),
        portsOf(reported),
      )

      expect(reported).toEqual([{
        input: "remoteSessionsFailed",
        projectPath: bindingConst.projectPath,
        detail: "That computer is no longer connected.",
      }])
    })
  })
})
