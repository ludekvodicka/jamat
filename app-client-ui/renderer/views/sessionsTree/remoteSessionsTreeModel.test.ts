import { SessionsFilterState } from "../../../shared/sessionsFilterState"
import { describe, expect, it } from "vitest"

import type { AgentTaskInfo } from "../../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import type {
  RemoteConnectionsSnapshot,
  RemoteInboundConnectionDto,
  RemoteOutboundEndpointDto,
} from "../../../../lib-orchestrator/remoteControl/remoteConnectionsApi.types"
import type {
  SessionInfo,
  SessionsSnapshot,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { TerminalTargetCodec } from "../../../shared/terminalTarget"
import { UncommittedStore } from "../../versioning/uncommittedStore"
import { RemoteSessionsTreeModel } from "./remoteSessionsTreeModel"
import { SessionsTreeModel, type TreeNode } from "./sessionsTreeModel"

describe("app-client-ui/renderer/views/sessionsTree/remoteSessionsTreeModel", () =>
{
  it.each(["pinned", "priority", "waiting", "blocked"] as const)("scopes %s assignments to one remote endpoint", (group) =>
  {
    const sessions = RemoteSessionsTreeFixtures.snapshot([
      RemoteSessionsTreeFixtures.session("same-session", "Alpha"),
    ])
    const remote = RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("a", "a", "endpoint-a", "A", sessions),
      RemoteSessionsTreeFixtures.outbound("b", "b", "endpoint-b", "B", sessions),
    ])
    const all = RemoteSessionsTreeModel.build(remote, sessions, RemoteSessionsTreeFixtures.view(), new Set(), new Map())
    const root = all.outbound[0].endpoints[0].tree.nodes[0]
    const session = RemoteSessionsTreeFixtures.sessionNode([root])
    for (const key of [SessionsTreeModel.groupKeyOf(session), root.id])
    {
      const view = { ...RemoteSessionsTreeFixtures.view(), assignments: new Map([[key, group]]), group }
      const pinned = RemoteSessionsTreeModel.build(remote, sessions, view, new Set(), new Map())
      expect(pinned.outbound.map((computer) => computer.remoteComputerId)).toEqual(["a"])
      const rest = RemoteSessionsTreeModel.build(remote, sessions, { ...view, group: "none" }, new Set(), new Map())
      expect(rest.outbound.map((computer) => computer.remoteComputerId)).toEqual(["b"])
    }
  })

  it("marks a pending review on a watched local session and on a remote session", () =>
  {
    const local = RemoteSessionsTreeFixtures.snapshot([RemoteSessionsTreeFixtures.session("watched", "Alpha")])
    const remote = RemoteSessionsTreeFixtures.remote(
      [RemoteSessionsTreeFixtures.outbound("profile", "computer-a", "endpoint-a", "A",
        RemoteSessionsTreeFixtures.snapshot([RemoteSessionsTreeFixtures.session("far", "Beta")]))],
      [RemoteSessionsTreeFixtures.inbound("connection", "computer-b", "endpoint-b", ["watched"])],
    )
    const open = new Set(["watched", TerminalTargetCodec.key({ kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "far" })])
    const result = RemoteSessionsTreeModel.build(remote, local, RemoteSessionsTreeFixtures.view(), new Set(), new Map(), new Map(), open)
    expect(RemoteSessionsTreeFixtures.sessionNode(result.outbound[0]?.endpoints[0]?.tree.nodes).badges.commitOpen).toBe(true)
    expect(RemoteSessionsTreeFixtures.sessionNode(result.inbound[0]?.endpoints[0]?.tree.nodes).badges.commitOpen).toBe(true)
    const none = RemoteSessionsTreeModel.build(remote, local, RemoteSessionsTreeFixtures.view(), new Set(), new Map())
    expect(RemoteSessionsTreeFixtures.sessionNode(none.inbound[0]?.endpoints[0]?.tree.nodes).badges.commitOpen).toBe(false)
  })

  it("marks uncommitted files of a remote session with its count only, and nothing for a peer that sends no field", () =>
  {
    const marked = { ...RemoteSessionsTreeFixtures.session("far", "Beta"), uncommittedFiles: 3 }
    const older = RemoteSessionsTreeFixtures.session("old", "Gamma")
    const remote = RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("profile-a", "computer-a", "endpoint-a", "A", RemoteSessionsTreeFixtures.snapshot([marked])),
      RemoteSessionsTreeFixtures.outbound("profile-b", "computer-b", "endpoint-b", "B", RemoteSessionsTreeFixtures.snapshot([older])),
    ])
    const local = { local: { files: 1, sample: ["a.ts"] } }
    const uncommitted = UncommittedStore.withRemote(local, remote)
    expect(uncommitted).toEqual({ ...local,
      [TerminalTargetCodec.key({ kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "far" })]: { files: 3, sample: [] } })
    expect(UncommittedStore.withRemote(local, RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("profile-b", "computer-b", "endpoint-b", "B", RemoteSessionsTreeFixtures.snapshot([older])),
    ]))).toBe(local)
    const result = RemoteSessionsTreeModel.build(remote, RemoteSessionsTreeFixtures.snapshot([]), RemoteSessionsTreeFixtures.view(),
      new Set(), new Map(), new Map(), new Set(), uncommitted)
    const far = RemoteSessionsTreeFixtures.sessionNode(result.outbound[0]?.endpoints[0]?.tree.nodes)
    expect(far.badges.uncommitted).toEqual({ files: 3, sample: [] })
    expect(UncommittedStore.titleOf(far.badges.uncommitted!)).toBe("Uncommitted session changes: 3 files")
    expect(RemoteSessionsTreeFixtures.sessionNode(result.outbound[1]?.endpoints[0]?.tree.nodes).badges.uncommitted).toBeNull()
  })

  it("groups connected outbound endpoints by stable computer identity and omits offline profiles", () =>
  {
    const remote = RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("profile-b", "computer-a", "endpoint-b", "Workstation", null,
        "offline"),
      RemoteSessionsTreeFixtures.outbound("profile-a", "computer-a", "endpoint-a", "Workstation",
        RemoteSessionsTreeFixtures.snapshot([
          RemoteSessionsTreeFixtures.session("same-session", "Alpha"),
        ])),
    ])

    const result = RemoteSessionsTreeModel.build(
      remote,
      RemoteSessionsTreeFixtures.snapshot([]),
      RemoteSessionsTreeFixtures.view(),
      new Set(),
      new Map(),
    )

    expect(result.outbound).toHaveLength(1)
    expect(result.outbound[0]?.id).toBe("remote-computer:computer-a")
    expect(result.outbound[0]?.endpoints.map((entry) => [entry.remoteEndpointId, entry.status]))
      .toEqual([["endpoint-a", "connected"]])
  })

  it("adds only selected sessions with their category and project, and keeps them after a disconnect", () =>
  {
    const sessions = RemoteSessionsTreeFixtures.snapshot([
      RemoteSessionsTreeFixtures.session("chosen", "Alpha"),
      RemoteSessionsTreeFixtures.session("not-chosen", "Beta"),
    ])
    const endpoint = RemoteSessionsTreeFixtures.outbound("profile", "computer", "endpoint", "Computer", sessions)
    const build = (selectedSessionIds: string[], status: RemoteOutboundEndpointDto["status"]) => RemoteSessionsTreeModel.build(
      RemoteSessionsTreeFixtures.remote([{ ...endpoint, selectedSessionIds, status }]),
      RemoteSessionsTreeFixtures.snapshot([]), RemoteSessionsTreeFixtures.view(), new Set(), new Map(),
    )
    expect(build([], "connected").outbound).toEqual([])
    for (const status of ["connected", "offline"] as const)
    {
      const tree = build(["chosen"], status)
      expect(tree.outbound).toHaveLength(1)
      expect(JSON.stringify(tree.outbound)).toContain("chosen")
      expect(JSON.stringify(tree.outbound)).not.toContain("not-chosen")
      expect(JSON.stringify(tree.outbound)).not.toContain("Beta")
    }
  })

  it("keeps identical session IDs from two endpoints distinct and strips local path operations", () =>
  {
    const remote = RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("profile-a", "computer-a", "endpoint-a", "Same name",
        RemoteSessionsTreeFixtures.snapshot([
          RemoteSessionsTreeFixtures.session("same-session", "Alpha"),
        ])),
      RemoteSessionsTreeFixtures.outbound("profile-b", "computer-b", "endpoint-b", "Same name",
        RemoteSessionsTreeFixtures.snapshot([
          RemoteSessionsTreeFixtures.session("same-session", "Beta"),
        ])),
    ])

    const result = RemoteSessionsTreeModel.build(
      remote,
      RemoteSessionsTreeFixtures.snapshot([]),
      RemoteSessionsTreeFixtures.view(),
      new Set(),
      new Map(),
    )
    const left = RemoteSessionsTreeFixtures.sessionNode(result.outbound[0]?.endpoints[0]?.tree.nodes)
    const right = RemoteSessionsTreeFixtures.sessionNode(result.outbound[1]?.endpoints[0]?.tree.nodes)
    const project = RemoteSessionsTreeFixtures.projectNode(
      result.outbound[0]?.endpoints[0]?.tree.nodes,
    )
    const category = result.outbound[0]?.endpoints[0]?.tree.nodes[0]

    expect(result.outbound.map((computer) => computer.remoteComputerId))
      .toEqual(["computer-a", "computer-b"])
    expect(left.id).not.toBe(right.id)
    expect(left.target).toEqual({
      kind: "remote",
      remoteEndpointId: "endpoint-a",
      sessionId: "same-session",
    })
    expect(right.target).toEqual({
      kind: "remote",
      remoteEndpointId: "endpoint-b",
      sessionId: "same-session",
    })
    expect(left.operationScope).toBe("remote")
    expect(left.actions).toEqual(["finalize"])
    expect(project).toMatchObject({ launch: null, folderSessionId: null })
    expect(category).toMatchObject({ kind: "category", categoryId: null })
  })

  it("uses the main-computed closure for nested and cross-project descendants", () =>
  {
    const parent = RemoteSessionsTreeFixtures.session("root", "Alpha")
    const child = { ...RemoteSessionsTreeFixtures.session("child", "Beta"), parent: { sessionId: "root", kind: "worker" as const, sameProject: false } }
    const grandchild = { ...RemoteSessionsTreeFixtures.session("grandchild", "Beta"), parent: { sessionId: "child", kind: "worktree" as const, sameProject: true } }
    const sessions = RemoteSessionsTreeFixtures.snapshot([parent, child, grandchild, RemoteSessionsTreeFixtures.session("hidden", "Beta")])
    const endpoint = RemoteSessionsTreeFixtures.outbound("profile", "computer", "endpoint", "Computer", sessions)
    const result = RemoteSessionsTreeModel.build(
      RemoteSessionsTreeFixtures.remote([{ ...endpoint, selectedSessionIds: ["root"], reachableSessionIds: ["root", "child", "grandchild"] }]),
      sessions, RemoteSessionsTreeFixtures.view(), new Set(), new Map(),
    )
    expect([...RemoteSessionsTreeFixtures.sessionIds(result.outbound[0].endpoints[0].tree.nodes)].sort())
      .toEqual(["child", "grandchild", "root"])
  })

  /**
   * The connected-only rule, pinned rather than merely implemented.
   *
   * Drawing the other three states here is the obvious change to make - the snapshot carries them,
   * each one has a reason, and a greyed row would say "this computer exists". It was decided
   * against: the tree is what is running now, and a computer that is not connected is a settings
   * matter. Settings -> Remote Control lists every paired computer with its last success, its next
   * retry, its version and a manual Retry. Whoever comes to add rows here should change that
   * decision first, not this test.
   */
  it.each([
    ["connecting", "connecting"],
    ["offline", "offline"],
    ["idle", "idle"],
  ] as const)("draws no row at all for a computer that is %s", (_name, status) =>
  {
    const remote = RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("profile-a", "computer-a", "endpoint-a", "Workstation",
        // Sessions and diagnosis both: what is left out is left out however much of it there is.
        RemoteSessionsTreeFixtures.snapshot([
          RemoteSessionsTreeFixtures.session("session-a", "Still listed"),
        ]), status),
    ])

    const result = RemoteSessionsTreeModel.build(
      remote,
      RemoteSessionsTreeFixtures.snapshot([]),
      RemoteSessionsTreeFixtures.view(),
      new Set(),
      new Map(),
    )

    expect(result.outbound).toEqual([])
    expect(result.previous.size).toBe(0)
  })

  it("keeps the connected computer of a pair whose other endpoints are not", () =>
  {
    const remote = RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("profile-a", "computer-a", "endpoint-a", "Workstation",
        RemoteSessionsTreeFixtures.snapshot([
          RemoteSessionsTreeFixtures.session("session-a", "Alpha"),
        ])),
      RemoteSessionsTreeFixtures.outbound("profile-b", "computer-a", "endpoint-b", "Workstation",
        null, "offline"),
    ])

    const result = RemoteSessionsTreeModel.build(
      remote,
      RemoteSessionsTreeFixtures.snapshot([]),
      RemoteSessionsTreeFixtures.view(),
      new Set(),
      new Map(),
    )

    expect(result.outbound.map((computer) => computer.endpoints.map((entry) =>
      entry.remoteEndpointId))).toEqual([["endpoint-a"]])
  })

  it("keeps marks and active filtering scoped to the remote endpoint", () =>
  {
    const remote = RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("profile-a", "computer-a", "endpoint-a", "A",
        RemoteSessionsTreeFixtures.snapshot([
          RemoteSessionsTreeFixtures.session("same-session", "Alpha"),
        ])),
      RemoteSessionsTreeFixtures.outbound("profile-b", "computer-b", "endpoint-b", "B",
        RemoteSessionsTreeFixtures.snapshot([
          RemoteSessionsTreeFixtures.session("same-session", "Beta"),
        ])),
    ])
    const marked = TerminalTargetCodec.key({
      kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "same-session",
    })
    const active = TerminalTargetCodec.key({
      kind: "remote", remoteEndpointId: "endpoint-b", sessionId: "same-session",
    })

    const result = RemoteSessionsTreeModel.build(
      remote,
      RemoteSessionsTreeFixtures.snapshot([]),
      {
        ...RemoteSessionsTreeFixtures.view(),
        filters: { ...SessionsFilterState.allConst, states: ["attention"] },
        inFront: new Set([active]),
      },
      new Set([marked]),
      new Map(),
    )
    const left = RemoteSessionsTreeFixtures.sessionNode(result.outbound[0]?.endpoints[0]?.tree.nodes)
    const right = RemoteSessionsTreeFixtures.sessionNode(result.outbound[1]?.endpoints[0]?.tree.nodes)
    expect(left.badges.attention).toBe(true)
    expect(right.badges.attention).toBe(false)
  })

  it("shows only locally attached inbound sessions and keeps one branch per peer", () =>
  {
    const local = RemoteSessionsTreeFixtures.snapshot([
      RemoteSessionsTreeFixtures.session("shared-session", "Shared"),
      RemoteSessionsTreeFixtures.session("not-attached", "Hidden"),
    ])
    const remote = RemoteSessionsTreeFixtures.remote([], [
      RemoteSessionsTreeFixtures.inbound("connection-a", "computer-a", "endpoint-a",
        ["shared-session"]),
      RemoteSessionsTreeFixtures.inbound("connection-b", "computer-b", "endpoint-b",
        ["shared-session"]),
    ])

    const result = RemoteSessionsTreeModel.build(
      remote,
      local,
      RemoteSessionsTreeFixtures.view(),
      new Set(),
      new Map(),
    )
    const left = RemoteSessionsTreeFixtures.sessionNode(result.inbound[0]?.endpoints[0]?.tree.nodes)
    const right = RemoteSessionsTreeFixtures.sessionNode(result.inbound[1]?.endpoints[0]?.tree.nodes)

    expect(result.inbound).toHaveLength(2)
    expect(left.target).toEqual({ kind: "local", sessionId: "shared-session" })
    expect(right.target).toEqual({ kind: "local", sessionId: "shared-session" })
    expect(left.id).not.toBe(right.id)
    expect(RemoteSessionsTreeFixtures.sessionIds(result.inbound[0]?.endpoints[0]?.tree.nodes))
      .toEqual(["shared-session"])
  })

  it("brings the runs of a selected or attached session along, nested under it", () =>
  {
    const run = (sessionId: string, parentId: string): SessionInfo => ({
      ...RemoteSessionsTreeFixtures.session(sessionId, `Setup ${parentId}`),
      script: { parentId, phase: "before", scriptId: "setup" },
    })
    const sessions = RemoteSessionsTreeFixtures.snapshot([
      RemoteSessionsTreeFixtures.session("chosen", "Alpha"),
      run("chosen-install", "chosen"),
      RemoteSessionsTreeFixtures.session("not-chosen", "Beta"),
      run("other-install", "not-chosen"),
    ])
    const endpoint = RemoteSessionsTreeFixtures.outbound("profile", "computer", "endpoint", "Computer", sessions)
    const remote = RemoteSessionsTreeFixtures.remote(
      [{ ...endpoint, selectedSessionIds: ["chosen"] }],
      [RemoteSessionsTreeFixtures.inbound("connection-a", "computer-a", "endpoint-a", ["chosen"])],
    )

    const result = RemoteSessionsTreeModel.build(remote, sessions, RemoteSessionsTreeFixtures.view(), new Set(), new Map())

    for (const nodes of [result.outbound[0]?.endpoints[0]?.tree.nodes, result.inbound[0]?.endpoints[0]?.tree.nodes])
    {
      const parent = RemoteSessionsTreeFixtures.sessionNode(nodes)
      expect(parent.sessionId).toBe("chosen")
      expect(parent.children.map((child) => child.kind === "session" ? child.sessionId : child.id))
        .toEqual(["chosen-install"])
      expect(RemoteSessionsTreeFixtures.sessionIds(nodes)).toEqual(["chosen", "chosen-install"])
    }
  })

  it("takes an attached session out of the local tree unless it is marked Shown when remote", () =>
  {
    const run: SessionInfo = { ...RemoteSessionsTreeFixtures.session("marked-install", "Setup"),
      script: { parentId: "marked", phase: "before", scriptId: "setup" } }
    const local = RemoteSessionsTreeFixtures.snapshot([
      RemoteSessionsTreeFixtures.session("marked", "Marked"),
      run,
      RemoteSessionsTreeFixtures.session("attached", "Attached"),
      RemoteSessionsTreeFixtures.session("idle", "Not attached"),
    ])
    const remote = RemoteSessionsTreeFixtures.remote([], [
      RemoteSessionsTreeFixtures.inbound("connection-a", "computer-a", "endpoint-a", ["marked", "attached"]),
    ])
    const shown = new Set(["session:attached"])

    expect(RemoteSessionsTreeModel.locallyShown(local, remote, shown).sessions.map((session) => session.sessionId))
      .toEqual(["attached", "idle"])
    expect(RemoteSessionsTreeModel.locallyShown(local, null, new Set())).toBe(local)
    expect(RemoteSessionsTreeModel.locallyShown(local, remote, new Set(["session:marked", "session:attached"]))).toBe(local)
    const inbound = RemoteSessionsTreeModel.build(remote, local, RemoteSessionsTreeFixtures.view(), new Set(), new Map())
    expect(RemoteSessionsTreeFixtures.sessionIds(inbound.inbound[0]?.endpoints[0]?.tree.nodes))
      .toEqual(expect.arrayContaining(["marked", "marked-install", "attached"]))
  })

  it("keeps an inbound connection visible when it has no active attach", () =>
  {
    const remote = RemoteSessionsTreeFixtures.remote([], [
      RemoteSessionsTreeFixtures.inbound("connection-a", "computer-a", "endpoint-a", []),
    ])

    const result = RemoteSessionsTreeModel.build(
      remote,
      RemoteSessionsTreeFixtures.snapshot([
        RemoteSessionsTreeFixtures.session("session-a", "Local"),
      ]),
      RemoteSessionsTreeFixtures.view(),
      new Set(),
      new Map(),
    )

    expect(result.inbound).toHaveLength(1)
    expect(result.inbound[0]?.endpoints[0]?.tree.emptyState).toBe("noSessions")
  })

  it("draws a peer's agent task rows only while the peer lists agentTasks.list, and the session row once a session holds the task id (U23)", () =>
  {
    const sessions = RemoteSessionsTreeFixtures.snapshot([RemoteSessionsTreeFixtures.session("parent", "Alpha")])
    const task = (taskId: string): AgentTaskInfo => ({
      taskId, kind: "svn-resolver", title: "Resolve update", parentSessionId: "parent", agentId: "claude", accountId: "main", model: null, effort: null,
      cwd: "C:\\work", state: "waiting-person", nativeSessionId: "native-1", cliVersion: null, createdAt: 1, updatedAt: 2, endedAt: null,
      pending: [{ kind: "permission", requestId: "p1", at: 2, tool: "Bash", summary: "svn status" }], decisions: [], outcome: null,
      actions: ["permission", "cancel", "open-in-terminal"] })
    const rowsOf = (operations: RemoteOutboundEndpointDto["optionalOperations"], snapshot: SessionsSnapshot, tasks: readonly AgentTaskInfo[]) =>
    {
      const endpoint = { ...RemoteSessionsTreeFixtures.outbound("profile", "computer", "endpoint-a", "Computer", snapshot), optionalOperations: operations,
        selectedSessionIds: ["parent"] }
      const result = RemoteSessionsTreeModel.build(RemoteSessionsTreeFixtures.remote([endpoint]), RemoteSessionsTreeFixtures.snapshot([]),
        RemoteSessionsTreeFixtures.view(), new Set(), new Map(), new Map(), new Set(), {}, new Map([["endpoint-a", new Map([["parent", tasks]])]]))
      const parent = RemoteSessionsTreeFixtures.flatten(result.outbound[0].endpoints[0].tree.nodes)
        .find((node): node is Extract<TreeNode, { kind: "session" }> => node.kind === "session" && node.sessionId === "parent")
      return parent?.processes?.rows ?? []
    }

    expect(rowsOf(["sessions.transcript", "agentTasks.list", "agentTasks.read"], sessions, [task("t-1")])).toEqual([{ kind: "agent-task",
      row: { id: "task:parent:agent-task:t-1", sessionId: "parent", task: { kind: "agent-task", taskId: "t-1" }, agentId: "claude", title: "Resolve update", state: "waiting-person" } }])
    expect(rowsOf(["sessions.transcript"], sessions, [task("t-1")])).toEqual([])
    const handedOff = RemoteSessionsTreeFixtures.snapshot([RemoteSessionsTreeFixtures.session("parent", "Alpha"), RemoteSessionsTreeFixtures.session("t-1", "Resolve update")])
    expect(rowsOf(["agentTasks.list"], handedOff, [task("t-1")])).toEqual([])
  })

  it("keeps a peer's interrupted agent task past 5 s until closed in closedAgentTasks", () =>
  {
    const sessions = RemoteSessionsTreeFixtures.snapshot([RemoteSessionsTreeFixtures.session("parent", "Alpha")])
    const ended = RemoteSessionsTreeFixtures.nowConst - 20_000
    const interrupted: AgentTaskInfo = {
      taskId: "t-int", kind: "svn-resolver", title: "Resolve update", parentSessionId: "parent", agentId: "claude", accountId: "main", model: null, effort: null,
      cwd: "C:\\work", state: "interrupted", nativeSessionId: "native-1", cliVersion: null, createdAt: ended - 1_000, updatedAt: ended, endedAt: ended,
      pending: [], decisions: [], outcome: { kind: "interrupted" }, actions: ["open-in-terminal"] }
    const endpoint = { ...RemoteSessionsTreeFixtures.outbound("profile", "computer", "endpoint-a", "Computer", sessions),
      optionalOperations: ["agentTasks.list", "agentTasks.read"] as RemoteOutboundEndpointDto["optionalOperations"], selectedSessionIds: ["parent"] }
    const build = (closedAgentTasks?: ReadonlyMap<string, number>) =>
    {
      const result = RemoteSessionsTreeModel.build(RemoteSessionsTreeFixtures.remote([endpoint]), RemoteSessionsTreeFixtures.snapshot([]),
        { ...RemoteSessionsTreeFixtures.view(), ...(closedAgentTasks === undefined ? {} : { closedAgentTasks }) },
        new Set(), new Map(), new Map(), new Set(), {}, new Map([["endpoint-a", new Map([["parent", [interrupted]]])]]))
      const parent = RemoteSessionsTreeFixtures.flatten(result.outbound[0].endpoints[0].tree.nodes)
        .find((node): node is Extract<TreeNode, { kind: "session" }> => node.kind === "session" && node.sessionId === "parent")
      return parent?.processes?.rows ?? []
    }

    expect(build()).toEqual([{ kind: "agent-task",
      row: { id: "task:parent:agent-task:t-int", sessionId: "parent", task: { kind: "agent-task", taskId: "t-int" }, agentId: "claude", title: "Resolve update", state: "interrupted", closeStamp: ended } }])
    const key = SessionsTreeModel.taskKeyOf({ kind: "remote", remoteEndpointId: "endpoint-a", sessionId: "parent" }, { kind: "agent-task", taskId: "t-int" })
    expect(build(new Map([[key, ended]]))).toEqual([])
  })

  it("draws summary chip on remote sessions when present and keeps today's row when absent (D14, U15, V11)", () =>
  {
    const withChip = {
      ...RemoteSessionsTreeFixtures.session("wt-remote", "312 - Export"),
      chip: { who: "you" as const, state: "checks failed", primary: "Run checks again" },
    }
    const withoutChip = RemoteSessionsTreeFixtures.session("legacy-remote", "313 - Plain")
    const remote = RemoteSessionsTreeFixtures.remote([
      RemoteSessionsTreeFixtures.outbound("p1", "c1", "e1", "Peer A", RemoteSessionsTreeFixtures.snapshot([withChip])),
      RemoteSessionsTreeFixtures.outbound("p2", "c2", "e2", "Peer B", RemoteSessionsTreeFixtures.snapshot([withoutChip])),
    ])
    const result = RemoteSessionsTreeModel.build(remote, RemoteSessionsTreeFixtures.snapshot([]), RemoteSessionsTreeFixtures.view(), new Set(), new Map())
    const nodeWithChip = RemoteSessionsTreeFixtures.sessionNode(result.outbound[0]?.endpoints[0]?.tree.nodes)
    expect(nodeWithChip.actionsMark).toEqual({
      text: "YOU · checks failed",
      title: "YOU · checks failed",
      waiting: true,
      who: "you",
      primary: "Run checks again",
    })
    const nodeWithoutChip = RemoteSessionsTreeFixtures.sessionNode(result.outbound[1]?.endpoints[0]?.tree.nodes)
    expect(nodeWithoutChip.actionsMark).toBeUndefined()
  })
})

class RemoteSessionsTreeFixtures
{
  static readonly nowConst = 1_754_400_000_000

  static view()
  {
    return {
      filters: SessionsFilterState.allConst,
      filterText: "",
      inFront: new Set<string>(),
      tabbed: new Set<string>(),
      now: RemoteSessionsTreeFixtures.nowConst,
    }
  }

  static remote(
    outbound: readonly RemoteOutboundEndpointDto[],
    inbound: readonly RemoteInboundConnectionDto[] = [],
  ): RemoteConnectionsSnapshot
  {
    return { revision: 1, outbound, inbound }
  }

  static outbound(
    profileId: string,
    remoteComputerId: string,
    remoteEndpointId: string,
    displayName: string,
    sessions: SessionsSnapshot | null,
    status: RemoteOutboundEndpointDto["status"] = "connected",
  ): RemoteOutboundEndpointDto
  {
    return {
      profileId,
      remoteComputerId,
      remoteEndpointId,
      configIdentity: `config-${remoteEndpointId}`,
      runtimeChannel: "development",
      displayName,
      endpoint: { host: "127.0.0.1", port: 47_150 },
      status,
      error: null,
      // Filled in as the connector fills them: a computer that has been reached knows when, and one
      // that is waiting knows when the next dial is due. The tree draws none of it, which is what
      // the pin below is about.
      lastConnectedAt: status === "connected" ? 1_700_000_000_000 : null,
      nextRetryAt: status === "offline" ? 1_700_000_030_000 : null,
      applicationVersion: status === "connected" ? "2026.08.31.10.00" : null,
      optionalOperations: status === "connected" ? ["sessions.transcript"] : null,
      connectionId: status === "connected" ? `connection-${profileId}` : null,
      sessions,
      selectedSessionIds: status === "connected" ? sessions?.sessions.map((session) => session.sessionId) ?? [] : [],
    }
  }

  static inbound(
    connectionId: string,
    remoteComputerId: string,
    remoteEndpointId: string,
    activeSessionIds: readonly string[],
  ): RemoteInboundConnectionDto
  {
    return {
      connectionId,
      connectedAt: 1,
      identity: {
        remoteComputerId,
        remoteEndpointId,
        configIdentity: `config-${remoteEndpointId}`,
        runtimeChannel: "development",
        displayName: `Computer ${remoteComputerId}`,
      },
      activeSessionIds,
    }
  }

  static snapshot(sessions: SessionInfo[]): SessionsSnapshot
  {
    return {
      revision: 1,
      reconciled: true,
      host: {
        presence: "running",
        hostVersion: "test",
        hostInstanceId: "host",
        liveCount: sessions.filter((session) => session.life === "live").length,
        lastStartError: null,
      },
      categories: [{ id: "nodejs", label: "NodeJS", path: "C:\\Projects\\NodeJs" }],
      sessions,
      orphans: [],
    }
  }

  static session(sessionId: string, title: string): SessionInfo
  {
    return {
      sessionId,
      kind: "agent",
      title,
      titleParts: { number: null, name: title },
      tabTitle: `AppJamatV3 - ${title}`,
      directory: {
        mode: "project",
        categoryId: "nodejs",
        projectPath: "C:\\Projects\\NodeJs\\AppJamatV3",
      },
      project: {
        kind: "project",
        categoryId: "nodejs",
        projectName: "AppJamatV3",
        projectPath: "C:\\Projects\\NodeJs\\AppJamatV3",
      },
      agent: { agentId: "codex" },
      life: "live",
      activity: "waiting",
      admits: ["finalize"],
    }
  }

  static sessionNode(nodes: readonly TreeNode[] | undefined): Extract<TreeNode, { kind: "session" }>
  {
    const found = RemoteSessionsTreeFixtures.flatten(nodes ?? [])
      .find((node): node is Extract<TreeNode, { kind: "session" }> => node.kind === "session")
    if (!found) throw new Error("No session node")
    return found
  }

  static projectNode(nodes: readonly TreeNode[] | undefined): Extract<TreeNode, { kind: "project" }>
  {
    const found = RemoteSessionsTreeFixtures.flatten(nodes ?? [])
      .find((node): node is Extract<TreeNode, { kind: "project" }> => node.kind === "project")
    if (!found) throw new Error("No project node")
    return found
  }

  static sessionIds(nodes: readonly TreeNode[] | undefined): readonly string[]
  {
    return RemoteSessionsTreeFixtures.flatten(nodes ?? [])
      .filter((node): node is Extract<TreeNode, { kind: "session" }> => node.kind === "session")
      .map((node) => node.sessionId)
  }

  static flatten(nodes: readonly TreeNode[]): readonly TreeNode[]
  {
    return nodes.flatMap((node) => [node, ...RemoteSessionsTreeFixtures.flatten(node.children)])
  }
}
