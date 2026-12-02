import { DetectionRefusal } from "../shared/detectionRefusal"
import { realpath } from "node:fs/promises"
import { basename, isAbsolute, join } from "node:path"

import type { WebContents } from "electron"
import type { ServiceCaller } from "../shared/serviceTransport.types"
import type { FileViewerOpenResult } from "../../../lib-orchestrator/fileViewer/fileViewerApi.types"

import { FileViewer } from "../../../lib-orchestrator/fileViewer/fileViewer"
import type { OrchestratorNativeApi } from "../../../lib-orchestrator/clientApi/orchestratorProcess.types"

type NativeDetector = { detect: OrchestratorNativeApi["detect"]; pathOf: OrchestratorNativeApi["detectionPath"]; markOpened: OrchestratorNativeApi["markOpened"] }
type NativeSessions = { workingContext: OrchestratorNativeApi["workingContext"]; snapshot: OrchestratorNativeApi["sessionsSnapshot"]; conflictRootOf: OrchestratorNativeApi["conflictRoot"] }
import { PathCompare } from "../../../lib-orchestrator/shared/pathCompare"
import { TortoiseConflictEditor } from "../../../lib-orchestrator/shared/tortoiseConflictEditor"
import type {
  TerminalDetectionHit,
} from "../../../lib-orchestrator/terminalDetector/terminalDetector"
import { TerminalDetectorLimits } from "../../../lib-orchestrator/terminalDetector/terminalDetectorLimits"
import { ElectronServiceIpcBase } from "../shell/electronServiceIpcBase"
import { ExternalOpener } from "./externalOpener"
import type { ServiceTerminalIpc } from "./serviceTerminalIpc"
import { VsCodeLauncher } from "./vsCodeLauncher"
import { VsCodeWorkspace } from "./vsCodeWorkspace"

/**
 * The action half of the terminal menu, and the reason the renderer never names a path here.
 *
 * A detection answers with ids, and every open channel below turns an id back into a path through
 * the detector's own store and nowhere else. Two proofs guard that: the attach must belong to the
 * sender before anything is detected, and the request must belong to the sender before anything is
 * opened.
 *
 * What that is NOT is a confinement of which paths can be reached. The capture the detect is given
 * is a renderer string, and any absolute path that exists on disk becomes a detection - so the
 * proofs bind the request to the window that made it, and nothing binds the path to what the
 * terminal actually printed. It costs nothing that it does not: a renderer able to forge a capture
 * also holds `terminal.input`, so it can type any command into the agent's own shell.
 *
 * `terminal:menu-open-project-vscode` has neither proof and does not need the first: it names a
 * session rather than a detection, and the path it opens is the one the library reports for that
 * session: its cwd, or for a worktree session the worktree root, since the cwd of such a session may
 * be one member of a product group. Either root opens as the workspace file it holds, else as the
 * folder. The session tree and the tab menu send it too (`session.openInVsCode`). The only check it
 * makes is that the sender is a window this app knows.
 *
 * The two conflict openers of the workflow name a session and a path relative to where its SVN
 * action works: the path is resolved inside the main copy of a main-copy UPDATE, else inside the
 * session's worktree root, as the library places it, and refused when it leaves it. `menu-open-conflict-file` grants the file to the viewer as a workspace file with a
 * Diff mode, whose BASE after the update holds the incoming side (also of an add/add file);
 * `menu-open-conflict-editor` hands it to TortoiseSVN's conflict editor. `menu-open-merge-brief`
 * grants the merger's brief the session's action names, outside the worktree.
 */
export class ServiceTerminalMenuIpc extends ElectronServiceIpcBase<
  typeof ServiceTerminalMenuIpc.channelsConst
>
{
  static readonly channelsConst = {
    "terminal:menu-detect": true,
    "terminal:menu-open-file": true,
    "terminal:menu-open-directory": true,
    "terminal:menu-open-external": true,
    "terminal:menu-open-vscode": true,
    "terminal:menu-open-project-vscode": true,
    "terminal:menu-open-conflict-file": true,
    "terminal:menu-open-conflict-editor": true,
    "terminal:menu-open-merge-brief": true,
  } as const

  private readonly ownersByRequest = new Map<string, WebContents>()
  private readonly callers: Map<string, WebContents>
  private readonly detector: NativeDetector
  private readonly viewer: Pick<FileViewer, "openDetected" | "releaseGrant">
  private readonly sessions: NativeSessions
  private readonly terminals: ServiceTerminalIpc
  private readonly ownerIdOf: (sender: WebContents) => string | null
  private readonly conflictEditor: Pick<TortoiseConflictEditor, "open">

  constructor(
    detector: NativeDetector,
    viewer: Pick<FileViewer, "openDetected" | "releaseGrant">,
    sessions: NativeSessions,
    terminals: ServiceTerminalIpc,
    ownerIdOf: (sender: WebContents) => string | null,
    conflictEditor: Pick<TortoiseConflictEditor, "open"> = new TortoiseConflictEditor(),
  )
  {
    super()
    this.callers = new Map()
    this.detector = detector
    this.viewer = viewer
    this.sessions = sessions
    this.terminals = terminals
    this.ownerIdOf = ownerIdOf
    this.conflictEditor = conflictEditor
  }

  initialize(): void
  {
    this.transport.onCaller("gone", caller =>
    {
      const sender = this.callers.get(caller.id)
      this.callers.delete(caller.id)
      if (sender) this.releaseAll(sender)
    })
    this.register("terminal:menu-detect", async (event, attachId, capture) =>
    {
      const sessionId = await this.terminals.authorize(this.sender(event), attachId)
      if (sessionId === null)
        throw new Error(`Terminal attach has no session: ${attachId}`)
      const result = await this.detector.detect(sessionId, capture)
      // Detection can finish after reload; the departed caller must not reclaim its request.
      if (!this.transport.isCurrent(event)) return result
      this.claimRequest(result.requestId, event)
      return result
    })
    this.register("terminal:menu-open-file", async (event, requestId, detectionId) =>
    {
      const ownerId = this.ownerId(this.sender(event))
      const hit = await this.provenHit(event, requestId, detectionId)
      if (hit === null)
        return {
          ok: false,
          code: "proof-expired",
          detail: DetectionRefusal.detailOf("file"),
        }
      if (hit.kind !== "file")
        return { ok: false, code: "not-file", detail: `The detection is a ${hit.kind}` }
      const context = await this.sessions.workingContext(hit.sessionId)
      this.requireCurrent(event)
      const answer = await this.granted(event, ownerId, this.viewer.openDetected(
        ownerId,
        hit.sessionId,
        context.ok ? context.value.cwd : null,
        hit.path,
      ))
      if (answer.ok) this.detector.markOpened(answer.value.path, "file")
      return answer
    })
    this.register("terminal:menu-open-directory", async (event, requestId, detectionId) =>
    {
      const hit = await this.provenHit(event, requestId, detectionId)
      if (hit === null)
        return {
          ok: false,
          code: "expired",
          detail: DetectionRefusal.detailOf("directory"),
        }
      if (hit.kind !== "directory")
        return { ok: false, code: "not-directory", detail: `The detection is a ${hit.kind}` }
      // Resolved before it is registered: `directory-at` proves a panel against the real path, so a
      // register holding a link path would refuse the very directory this open just proved.
      let path: string
      try { path = await realpath(hit.path) }
      catch
      {
        return { ok: false, code: "not-directory", detail: "The detected directory no longer exists" }
      }
      this.requireCurrent(event)
      this.detector.markOpened(path, "directory")
      return {
        ok: true,
        value: {
          sessionId: hit.sessionId,
          path,
          directoryKey: FileViewer.panelKeyOf(hit.sessionId, path),
        },
      }
    })
    this.register("terminal:menu-open-external", async (event, requestId, detectionId) =>
    {
      const hit = await this.provenHit(event, requestId, detectionId)
      if (hit === null)
        return { ok: false, code: "expired", detail: DetectionRefusal.detailOf("file") }
      // The detector answers this the same way it answered the row, so a renderer asking for the
      // desktop over anything else is asking for a row it was never shown - and the desktop is the
      // one door here that runs what it opens.
      if (!hit.opensExternally)
        return { ok: false, code: "not-external", detail: "The detection is not opened outside" }
      const refusal = await ExternalOpener.open(hit.path)
      if (refusal !== null) return { ok: false, code: "failed", detail: refusal }
      return { ok: true }
    })
    this.register("terminal:menu-open-vscode", async (event, requestId, detectionId) =>
    {
      const hit = await this.provenHit(event, requestId, detectionId)
      if (hit === null) return false
      if (hit.kind === "file") VsCodeLauncher.open(hit.path, hit.line)
      else if (hit.kind === "directory") VsCodeLauncher.open(hit.path, null)
      else if (hit.kind === "url") return false
      else
        throw new Error(`Unknown detection kind: ${JSON.stringify(hit)}`)
      return true
    })
    this.register("terminal:menu-open-project-vscode", async (event, sessionId) =>
    {
      // Called for its refusal: a sender from no known window throws here. The id it returns is of
      // no use, because the path comes from the session's own working context below.
      this.ownerId(this.sender(event))
      const context = await this.sessions.workingContext(sessionId)
      if (!context.ok) return false
      this.requireCurrent(event)
      const launcher = { open: (path: string, line: number | null): void =>
      {
        this.requireCurrent(event)
        VsCodeLauncher.open(path, line)
      } }
      const worktree = context.value.worktree
      if (worktree === null) await VsCodeWorkspace.open(launcher, context.value.cwd, basename(context.value.cwd))
      else await VsCodeWorkspace.open(launcher, worktree.worktreePath, basename(worktree.repositoryRoot))
      return true
    })
    this.register("terminal:menu-open-conflict-file", async (event, sessionId, path) =>
    {
      const ownerId = this.ownerId(this.sender(event))
      const place = await this.conflictPlaceOf(sessionId, path)
      if (!place.ok) return { ok: false, code: "outside-root", detail: place.detail }
      this.requireCurrent(event)
      return this.granted(event, ownerId, this.viewer.openDetected(ownerId, sessionId, place.root, place.absolute, true))
    })
    this.register("terminal:menu-open-conflict-editor", async (event, sessionId, path) =>
    {
      this.ownerId(this.sender(event))
      const place = await this.conflictPlaceOf(sessionId, path)
      if (!place.ok) return place
      this.requireCurrent(event)
      const opened = await this.conflictEditor.open(place.absolute)
      return opened.ok ? { ok: true } : { ok: false, detail: opened.detail }
    })
    this.register("terminal:menu-open-merge-brief", async (event, sessionId) =>
    {
      const ownerId = this.ownerId(this.sender(event))
      const snapshot = await this.sessions.snapshot()
      this.requireCurrent(event)
      const brief = snapshot.sessions.find((session) => session.sessionId === sessionId)?.svnAction?.mergeBrief
      if (typeof brief !== "string") return { ok: false, code: "not-found", detail: `Session ${sessionId} has no merger brief` }
      return this.granted(event, ownerId, this.viewer.openDetected(ownerId, sessionId, null, brief))
    })
    this.assertComplete(ServiceTerminalMenuIpc.channelsConst)
  }

  private requireCurrent(caller: ServiceCaller): void
  {
    if (!this.transport.isCurrent(caller)) throw new Error("The renderer is no longer available")
  }

  private async granted(caller: ServiceCaller, ownerId: string, pending: Promise<FileViewerOpenResult>): Promise<FileViewerOpenResult>
  {
    const result = await pending
    if (this.transport.isCurrent(caller)) return result
    if (result.ok) this.viewer.releaseGrant(ownerId, result.value.documentId)
    throw new Error("The renderer is no longer available")
  }

  /** A root-relative path of a session's conflict, as an absolute path inside its main copy or worktree. */
  private async conflictPlaceOf(sessionId: string, path: string)
    : Promise<{ ok: true; root: string; absolute: string } | { ok: false; detail: string }>
    {
    const place = await this.sessions.conflictRootOf(sessionId)
    if (!place.ok) return { ok: false, detail: place.detail }
    const { root } = place.value
    const absolute = path === "." ? root : join(root, ...path.split("/"))
    if (path === "" || isAbsolute(path) || !PathCompare.isInside(root, absolute))
      return { ok: false, detail: `${path} is not inside the ${place.value.place} ${root}` }
    return { ok: true, root, absolute }
  }

  /**
   * A request another window opened is a thrown channel, not a refusal: the renderer asking for it
   * is out of contract. An id this window does own but the store has forgotten is only expired.
   */
  private async provenHit(
    caller: ServiceCaller,
    requestId: string,
    detectionId: string,
  ): Promise<TerminalDetectionHit | null>
  {
    const sender = this.sender(caller)
    const owner = this.ownersByRequest.get(requestId)
    // Forgotten is not the same as somebody else's, which is what the comment above has always said
    // and what this line did not do: the ring drops the oldest owner past its ceiling, so an id this
    // window really did own came back as a thrown channel - the wording reserved for a renderer out
    // of contract - instead of the expiry refusal a person who right-clicked often enough deserves.
    if (owner === undefined) return null
    if (owner !== sender)
      throw new Error(`Terminal detection is not owned by this renderer: ${requestId}`)
    const hit = await this.detector.pathOf(requestId, detectionId)
    this.requireCurrent(caller)
    if (this.ownersByRequest.get(requestId) !== sender) return null
    return hit
  }

  private claimRequest(requestId: string, caller: ServiceCaller): void
  {
    const sender = this.sender(caller)
    this.callers.set(caller.id, sender)
    this.ownersByRequest.set(requestId, sender)
    for (const oldest of this.ownersByRequest.keys())
    {
      if (this.ownersByRequest.size <= TerminalDetectorLimits.requestsMax) break
      this.ownersByRequest.delete(oldest)
    }
  }

  private releaseAll(sender: WebContents): void
  {
    for (const [requestId, owner] of this.ownersByRequest)
      if (owner === sender) this.ownersByRequest.delete(requestId)
  }

  private ownerId(sender: WebContents): string
  {
    const ownerId = this.ownerIdOf(sender)
    if (ownerId === null) throw new Error("Terminal menu request came from an unknown workspace")
    return ownerId
  }
}
