import { describe, expect, it } from "vitest"

import type {
  SessionFavoriteRecord,
  SessionInfo,
  SessionsSnapshot,
} from "../../../../lib-orchestrator/sessionManager/sessionManagerApi.types"
import { SessionsFavoritesModel } from "./sessionsFavoritesModel"

describe("app-client-ui/renderer/views/sessionsTree/sessionsFavoritesModel", () =>
{
  const categoriesConst: SessionsSnapshot["categories"] = [
    { id: "personal", label: "Personal", path: "Q:/Personal" },
    { id: "apps", label: "Applications", path: "D:/Work" },
  ]

  function liveSession(overrides: Partial<SessionInfo> = {}): SessionInfo
  {
    return {
      sessionId: "s-live",
      kind: "agent",
      title: "001 - hypoteka",
      titleParts: { number: "001", name: "hypoteka" },
      tabTitle: "researchHouse: 001 - hypoteka",
      directory: { mode: "project", categoryId: "personal", projectPath: "Q:/Personal/researchHouse" },
      project: { kind: "project", categoryId: "personal", projectName: "researchHouse", projectPath: "Q:/Personal/researchHouse" },
      agent: { agentId: "claude", nativeSessionId: "nat-live", accountLabel: "MHC-Claude" },
      life: "live",
      activity: "idle",
      admits: ["finalize", "restart", "fork"],
      ...overrides,
    } as SessionInfo
  }

  function archivedRecord(overrides: Partial<SessionFavoriteRecord> = {}): SessionFavoriteRecord
  {
    return {
      sessionId: "s-archived",
      title: "003 - apostyla",
      tabTitle: "researchParaguay: 003 - apostyla",
      project: { kind: "project", categoryId: "personal", projectName: "researchParaguay", projectPath: "Q:/Personal/researchParaguay" },
      category: { id: "personal", label: "Personal", path: "Q:/Personal" },
      agentId: "claude",
      nativeSessionId: "nat-arch",
      model: "claude-opus",
      color: null,
      createdAt: 1_000,
      lastActivity: 2_000,
      endedAt: 3_000,
      active: false,
      retiredWorktree: false,
      ...overrides,
    }
  }

  it("composes live running favorites, ended-in-tree favorites as not running, and archived favorites", () =>
  {
    const snapshot: SessionsSnapshot = {
      revision: 1,
      reconciled: true,
      host: { presence: "running", hostVersion: "1.0", hostInstanceId: "h1", liveCount: 1, lastStartError: null },
      categories: categoriesConst,
      sessions: [
        liveSession({ sessionId: "s-live", life: "live", activity: "working" }),
        liveSession({ sessionId: "s-errored", title: "004 - broken", life: "ended", endedAt: 5_000 }),
      ],
      orphans: [],
    }
    const items = SessionsFavoritesModel.compose(
      new Set(["s-live", "s-errored", "s-archived", "s-missing"]),
      snapshot,
      [archivedRecord({ sessionId: "s-archived" })],
      new Set(["s-live"]),
    )
    expect(items.map((item) => [item.sessionId, item.running, item.glyph])).toEqual([
      ["s-live", true, "working"],
      ["s-errored", false, null],
      ["s-archived", false, null],
    ])
    expect(items[0]?.marked).toBe(true)
    expect(items[0]?.accountLabel).toBe("MHC-Claude")
  })

  it("filters across category, project, title and agent, and builds category/project tree including AD-HOC", () =>
  {
    const items = SessionsFavoritesModel.compose(
      new Set(["s-1", "s-2", "s-adhoc"]),
      {
        revision: 1,
        reconciled: true,
        host: { presence: "running", hostVersion: "1.0", hostInstanceId: "h1", liveCount: 0, lastStartError: null },
        categories: categoriesConst,
        sessions: [],
        orphans: [],
      },
      [
        archivedRecord({ sessionId: "s-1", title: "001 - supplements", project: { kind: "project", categoryId: "personal", projectName: "houseMedicalSupplements", projectPath: "Q:/Personal/houseMedicalSupplements" } }),
        archivedRecord({ sessionId: "s-2", title: "003 - apostyla" }),
        archivedRecord({
          sessionId: "s-adhoc",
          title: "Instrukce: diagramy",
          project: { kind: "adHoc", path: "Q:/Tooling/agent_extensions" },
          category: null,
          agentId: "codex",
        }),
      ],
      new Set(),
    )

    expect(SessionsFavoritesModel.filter(items, "personal apostyla").map((i) => i.sessionId)).toEqual(["s-2"])
    expect(SessionsFavoritesModel.filter(items, "ad-hoc codex").map((i) => i.sessionId)).toEqual(["s-adhoc"])

    const tree = SessionsFavoritesModel.tree(items, categoriesConst)
    expect(tree.map((c) => c.label)).toEqual(["Personal", "AD-HOC"])
    expect(tree[0]?.projects.map((p) => p.label)).toEqual(["houseMedicalSupplements", "researchParaguay"])
    expect(SessionsFavoritesModel.flatOrder(tree, new Set()).map((i) => i.sessionId)).toEqual(["s-1", "s-2", "s-adhoc"])
    expect(SessionsFavoritesModel.flatOrder(tree, new Set(["category:personal"])).map((i) => i.sessionId)).toEqual(["s-adhoc"])
  })

  it("formats relative ages and produces open specs only for catalog project sessions with a native id", () =>
  {
    const now = Date.parse("2026-12-11T12:00:00Z")
    const hour = 3_600_000
    const day = 24 * hour
    expect(SessionsFavoritesModel.ageLabel(now - 30_000, null, 0, now)).toBe("<1m")
    expect(SessionsFavoritesModel.ageLabel(now - 5 * 60_000, null, 0, now)).toBe("5m")
    expect(SessionsFavoritesModel.ageLabel(now - 3 * hour, null, 0, now)).toBe("3h")
    expect(SessionsFavoritesModel.ageLabel(now - 2 * day, null, 0, now)).toBe("2d")
    expect(SessionsFavoritesModel.ageLabel(now - 21 * day, null, 0, now)).toBe("3w")
    expect(SessionsFavoritesModel.ageLabel(now - 75 * day, null, 0, now)).toBe("2mo")

    const [proj, adhoc] = SessionsFavoritesModel.compose(
      new Set(["s-proj", "s-adhoc"]),
      null,
      [
        archivedRecord({ sessionId: "s-proj" }),
        archivedRecord({ sessionId: "s-adhoc", project: { kind: "adHoc", path: "Q:/Tooling/agent_extensions" }, category: null }),
      ],
      new Set(),
    )
    expect(SessionsFavoritesModel.openSpecOf(proj!, "rerun")).toMatchObject({
      directory: { mode: "project", categoryId: "personal", projectPath: "Q:/Personal/researchParaguay" },
      nativeSessionId: "nat-arch",
      action: "rerun",
    })
    expect(SessionsFavoritesModel.openSpecOf(adhoc!, "rerun")).toBeNull()
  })
})
