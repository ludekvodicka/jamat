import { monitorEventLoopDelay } from 'node:perf_hooks'

export interface EventLoopSummary {
  readonly maxStallMs: number
  readonly meanMs: number
  readonly reviewWrites: number
}

/**
 * Seam `event-loop-monitor`: measures longest event-loop stall and `commit-reviews.json` write count.
 */
export class EventLoopMonitor {
  private readonly histogram: ReturnType<typeof monitorEventLoopDelay>
  private writes = 0
  private running = false

  constructor(resolutionMs = 20) {
    this.histogram = monitorEventLoopDelay({ resolution: resolutionMs })
  }

  start(): void {
    if (this.running) return
    this.histogram.reset()
    this.histogram.enable()
    this.running = true
  }

  recordReviewWrite(): void {
    this.writes += 1
  }

  stop(): EventLoopSummary {
    if (this.running) {
      this.histogram.disable()
      this.running = false
    }
    return {
      maxStallMs: Math.round((this.histogram.max / 1e6) * 100) / 100,
      meanMs: Math.round((this.histogram.mean / 1e6) * 100) / 100,
      reviewWrites: this.writes,
    }
  }
}
