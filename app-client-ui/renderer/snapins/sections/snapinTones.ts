import type { SnapinTone } from "../../../../lib-orchestrator/snapins/snapinsApi.types"

export class SnapinTones
{
  static className(tone: SnapinTone | undefined): string
  {
    switch (tone)
    {
      case undefined: case "neutral": return "snapins__tone--neutral"
      case "active": return "snapins__tone--active"
      case "attention": return "snapins__tone--attention"
      case "done": return "snapins__tone--done"
      case "error": return "snapins__tone--error"
      default: throw new Error(`Unknown snap-in tone ${String(tone satisfies never)}`)
    }
  }
}
