import type { RateMonitorSnapshot } from "../../../lib-orchestrator/rateMonitor/rateMonitorApi.types"
import type { AttentionSnapshot } from "../../shared/attention"
import type { AppInfo } from "../../shared/appClientUiIpc"
import type { AutoUpdateApi } from "../../shared/electron/autoUpdate/common/autoUpdateApi"
import type { WindowInfo } from "../../shared/windowInfo"
import type { SessionCompact } from "../contextCompaction/sessionCompact"
import { SnapshotStore } from "../ipc/snapshotStore"
import type { AppShellHostStatus } from "../shell/appShell.types"
import { HostStatusItem } from "./hostStatusItem"
import { CurrentProjectItem, type CurrentProject } from "./currentProjectItem"
import { RateStatusItem, type RateStatusPorts } from "./rateStatusItem"
import { SessionModelItem } from "./sessionModelItem"
import type { SessionModelCurrent } from "../sessionModel/sessionModelStore"
import type { StatusBarItem } from "./statusBar"
import { UpdateStatusItem, VersionStatusItem } from "./updateStatusItem"
import { AgentCliUpdateStatusItem, type AgentCliUpdatePorts } from "./agentCliUpdateStatusItem"
import { AttentionStatusItem, AttentionTimingItem, type AttentionStatusPorts } from "./attentionStatusItem"
import type { ActiveAgentTerminal } from "./useActiveAgentTerminal"

/**
 * What a workspace's status bar carries, on each side. Beside the bar it fills rather than in the
 * shell that calls it: it draws items and reads nothing, which is the bar's own job, and the shell
 * was the only place anybody could find it.
 */
export class AppShellItems
{
  /**
   * The version, the update beside it, and the Host: all three say what this window is running on,
   * so they are read in one place rather than one at each end of the bar. The Host and update items
   * do not wait for app:info - each reads its own state and says so itself, which is the point of
   * the bar staying layout-only.
   */
  static left(
    appInfo: AppInfo | null,
    update: AutoUpdateApi,
    hostStatus: AppShellHostStatus | null,
    currentProject: CurrentProject | null,
    cliUpdates: AgentCliUpdatePorts,
  ): readonly StatusBarItem[]
  {
    const items: StatusBarItem[] = []
    // Before app:info answers there is no version to draw, rather than a placeholder reading.
    if (appInfo)
      items.push({ key: "version", node: <VersionStatusItem version={appInfo.appVersion} api={update} /> })
    items.push({ key: "update", node: <UpdateStatusItem api={update} /> })
    items.push({ key: "cli-updates", node: <AgentCliUpdateStatusItem ports={cliUpdates} /> })
    if (hostStatus !== null)
      items.push({
        key: "host",
        node: <HostStatusItem ports={hostStatus.ports} snapshotStore={hostStatus.snapshot} />,
      })
    if (currentProject !== null)
      items.push({ key: "project", node: <CurrentProjectItem current={currentProject} /> })
    return items
  }

  /**
   * `window · sessionModel · rate · channel · attention`. The attention item sits at the far right
   * edge so switching tabs (where `sessionModel` and `rate` appear, disappear or change width) never
   * moves the click target horizontally. It is drawn in every window only while something waits: an
   * empty slot would leave its separator behind.
   *
   * The two terminal widgets sit between the window's name
   * and the channel, because what they say changes while the window is open and the two beside them
   * never do.
   *
   * Both are about the tab in front, so both are drawn only when that tab is an agent's terminal.
   * This supersedes the earlier decision to draw the usage widget unconditionally ("a slot that
   * disappears is how a user never learns the reading exists"): V1 hid it, the user asked for V1's
   * behaviour, and the placeholder was the thing that had to go. They appear and disappear on the
   * SAME signal, so the right group reflows once per switch rather than twice, and both draw
   * monospace, so moving from one agent's tab to another's does not move them at all.
   *
   * The model widget also needs something read before it can say anything, and a widget that renders
   * nothing still leaves its slot and its separator behind - so whether it exists is decided here,
   * where the slot is, rather than inside it.
   */
  static right(
    appInfo: AppInfo | null,
    windowInfo: WindowInfo | null,
    focus: ActiveAgentTerminal | null,
    widgets: {
      sessionModel: SessionModelCurrent | null
      /**
       * The operation the model widget's Compact button shares with the panel and command menu.
       */
      compact: SessionCompact
      rate: { ports: RateStatusPorts; store: SnapshotStore<RateMonitorSnapshot> }
      attention: { snapshot: AttentionSnapshot | null; ports: AttentionStatusPorts }
    },
  ): readonly StatusBarItem[]
  {
    const items: StatusBarItem[] = []
    if (windowInfo?.name !== null && windowInfo?.name !== undefined)
      items.push({ key: "window", node: <span>{windowInfo.name}</span> })
    if (focus !== null)
    {
      if (widgets.sessionModel !== null)
        items.push({
          key: "session-model",
          node: <SessionModelItem reading={widgets.sessionModel} compact={widgets.compact} />,
        })
      if (!focus.remoteEndpointId && (focus.agentId === "claude" || focus.agentId === "codex" || focus.agentId === "antigravity")) items.push({
        key: "rate",
        node: (
          <RateStatusItem
            agentId={focus.agentId}
            accountId={focus.accountId}
            model={widgets.sessionModel?.focus.sessionId === focus.sessionId ? widgets.sessionModel.info.model : undefined}
            ports={widgets.rate.ports}
            store={widgets.rate.store}
          />
        ),
      })
    }
    if (appInfo)
      items.push({ key: "channel", node: <span>{appInfo.runtimeChannel}</span> })
    const timing = widgets.attention.snapshot?.timing
    if (timing !== undefined)
      items.push({ key: "attention-timing", node: <AttentionTimingItem timing={timing} /> })
    const waiting = widgets.attention.snapshot?.items ?? []
    if (waiting.length > 0)
      items.push({ key: "attention", node: <AttentionStatusItem items={waiting} ports={widgets.attention.ports} /> })
    return items
  }
}
