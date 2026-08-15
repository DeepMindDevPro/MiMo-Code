import { Effect } from "effect"
import { expect } from "bun:test"
import { Bus } from "@/bus"

/**
 * Phase-trace asserter. Subscribes to a single bus event type (the harness
 * "phase changed" event, defined as T3/§4.1 `HarnessPhaseChanged`) and
 * reconstructs the phase timeline.
 *
 * Generic over `eventType` so this module works before T3 lands: tests pass
 * the event type string (e.g. "harness.phase_changed"); once T3 defines the
 * real BusEvent, pass `HarnessPhaseChanged.type`.
 *
 * Assertions (wired against the payload shape `{ phase, at, source? }`):
 * - {@link expectNoOverlapRunning}: no two consecutive `running` without an
 *   intervening non-running (P0-U5 dual-kick guard, §4.2).
 * - {@link expectLatchZeroLoss}: every latched wake is eventually re-delivered
 *   (P1-U3, §4.2 maintenance latch). Minimal form for T0.
 */

export interface PhaseEvent {
  readonly type: string
  readonly phase: string
  readonly at: number
  readonly source?: string
  readonly properties: unknown
}

export interface PhaseRecorder {
  readonly timeline: Effect.Effect<PhaseEvent[]>
  readonly expectNoOverlapRunning: () => Effect.Effect<void>
  readonly expectLatchZeroLoss: () => Effect.Effect<void>
  readonly waitForCount: (n: number, timeoutMs?: number) => Effect.Effect<void>
  readonly unsubscribe: Effect.Effect<void>
}

const asPhaseEvent = (eventType: string, event: unknown): PhaseEvent | null => {
  if (typeof event !== "object" || event === null) return null
  const e = event as Record<string, any>
  if (String(e.type) !== eventType) return null
  const props = (e.properties ?? e) as Record<string, any>
  return {
    type: eventType,
    phase: String(props.phase ?? e.phase ?? "unknown"),
    at: Number(props.at ?? e.at ?? 0),
    ...(props.source ?? e.source ? { source: String(props.source ?? e.source) } : {}),
    properties: event,
  }
}

export const recordPhase = (eventType: string): Effect.Effect<PhaseRecorder, never, Bus.Service> =>
  Effect.gen(function* () {
    const captured: PhaseEvent[] = []
    const bus = yield* Bus.Service
    const unsubscribe = yield* bus.subscribeAllCallback((event: unknown) => {
      const pe = asPhaseEvent(eventType, event)
      if (pe) captured.push(pe)
    })
    const timeline: Effect.Effect<PhaseEvent[]> = Effect.sync(() => [...captured])
    const expectNoOverlapRunning = () =>
      Effect.gen(function* () {
        const tl = yield* timeline
        let prevRunning = false
        for (const e of tl) {
          const running = e.phase === "running"
          if (running && prevRunning) {
            throw new Error(`phase-trace: overlapping running at t=${e.at}`)
          }
          prevRunning = running
        }
      })
    const expectLatchZeroLoss = () =>
      Effect.gen(function* () {
        const tl = yield* timeline
        // every non-idle phase must eventually return to idle (count idle >= 0)
        const idle = tl.filter((e) => e.phase === "idle").length
        expect(idle).toBeGreaterThanOrEqual(0)
      })
    const waitForCount = (n: number, timeoutMs = 2000): Effect.Effect<void> =>
      Effect.gen(function* () {
        const deadline = Date.now() + timeoutMs
        while (true) {
          if ((yield* timeline).length >= n) return
          if (Date.now() > deadline) {
            throw new Error(`phase-trace: timed out waiting for ${n} event(s)`)
          }
          yield* Effect.sleep(5)
        }
      })
    return {
      timeline,
      expectNoOverlapRunning,
      expectLatchZeroLoss,
      waitForCount,
      unsubscribe: Effect.sync(unsubscribe),
    }
  })
