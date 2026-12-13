import { afterEach, describe, expect, it, vi } from "vitest"

import type { AgentTaskInfo } from "../../../lib-orchestrator/agentTasks/agentTasksApi.types"
import { IpcSnapshotReader } from "../ipc/ipcSnapshotReader"
import { AgentTasksStore, type AgentTasksPorts } from "./agentTasksStore"

function taskOf(taskId: string, parentSessionId: string | null): AgentTaskInfo
{
  return { taskId, parentSessionId, title: taskId, state: "running" } as AgentTaskInfo
}

describe("app-client-ui/renderer/agentTasks/agentTasksStore", () =>
{
  afterEach(() => vi.useRealTimers())

  it("groups the listed tasks by parent session and reads again on the push, once per burst", async () =>
  {
    vi.useFakeTimers()
    let tasks = [taskOf("t1", "s1"), taskOf("t2", "s2"), taskOf("t3", "s1")]
    let changed: () => void = () => undefined
    const list = vi.fn(async () => ({ ok: true as const, value: { ok: true as const, value: { tasks } } }))
    const ports: AgentTasksPorts = { list, subscribe: (listener) => { changed = listener; return () => { changed = () => undefined } }, reportError: () => undefined }
    const store = new AgentTasksStore(ports)
    const seen = vi.fn()
    store.subscribe(seen)
    const stop = store.start()
    const second = store.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(list).toHaveBeenCalledTimes(1)
    expect([...store.current().entries()].map(([parent, held]) => [parent, held.map((task) => task.taskId)]))
      .toEqual([["s1", ["t1", "t3"]], ["s2", ["t2"]]])

    tasks = [taskOf("t2", "s2")]
    changed()
    changed()
    await vi.advanceTimersByTimeAsync(IpcSnapshotReader.coalesceMillisecondsConst)
    expect(list).toHaveBeenCalledTimes(2)
    expect([...store.current().keys()]).toEqual(["s2"])
    expect(seen).toHaveBeenCalledTimes(2)
    second()
    stop()
  })

  it("omits parentless tasks so byParent holds no entry for null", () =>
  {
    const grouped = AgentTasksStore.byParentOf([taskOf("bg-1", null), taskOf("t1", "s1")])
    expect([...grouped.entries()].map(([parent, held]) => [parent, held.map((task) => task.taskId)])).toEqual([["s1", ["t1"]]])
    expect(grouped.has(null as unknown as string)).toBe(false)
    expect(grouped.has("null")).toBe(false)
    expect(AgentTasksStore.byParentOf([taskOf("bg-1", null)]).size).toBe(0)
  })
})
