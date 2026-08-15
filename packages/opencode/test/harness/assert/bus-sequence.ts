import { Effect } from "effect"
import { expect } from "bun:test"
import { Bus } from "@/bus"

/**
 * Bus-sequence asserter. Subscribes to ALL bus events, collects them in
 * publish order, and offers exact-sequence / contains assertions.
 *
 * Used for wake-timing (§4.2 P0-U10: wake('webhook') precedes InboxArrived)
 * and maintenance event sequencing (§6.5 P1).
 */

export interface CapturedEvent {
  readonly type: string
  readonly properties: unknown
  readonly seq: number
}

export interface Recorder {
  readonly events: Effect.Effect<CapturedEvent[]>
  readonly expectSequence: (types: string[]) => Effect.Effect<void>
  readonly expectContains: (type: string, count?: number) => Effect.Effect<void>
  readonly waitForCount: (n: number, timeoutMs?: number) => Effect.Effect<void>
  readonly unsubscribe: Effect.Effect<void>
}

const unwrap = (event: unknown): { type: string; properties: unknown } => {
  if (typeof event === "object" && event !== null) {
    const e = event as { type?: unknown; properties?: unknown }
    if (typeof e.type === "string") {
      return { type: e.type, properties: e.properties ?? event }
    }
  }
  return { type: "unknown", properties: event }
}

export const record = (): Effect.Effect<Recorder, never, Bus.Service> =>
  Effect.gen(function* () {
    const captured: CapturedEvent[] = []
    let seq = 0
    const bus = yield* Bus.Service
    const unsubscribe = yield* bus.subscribeAllCallback((event: unknown) => {
      const u = unwrap(event)
      captured.push({ type: u.type, properties: u.properties, seq: seq++ })
    })
    const events: Effect.Effect<CapturedEvent[]> = Effect.sync(() => [...captured])
    const expectSequence = (types: string[]) =>
      Effect.gen(function* () {
        const got = (yield* events).map((e) => e.type)
        expect(got).toEqual(types)
      })
    const expectContains = (type: string, count = 1) =>
      Effect.gen(function* () {
        const got = (yield* events).filter((e) => e.type === type).length
        expect(got).toBeGreaterThanOrEqual(count)
      })
    const waitForCount = (n: number, timeoutMs = 2000): Effect.Effect<void> =>
      Effect.gen(function* () {
        const deadline = Date.now() + timeoutMs
        while (true) {
          if ((yield* events).length >= n) return
          if (Date.now() > deadline) {
            throw new Error(`bus-sequence: timed out waiting for ${n} event(s)`)
          }
          yield* Effect.sleep(5)
        }
      })
    return { events, expectSequence, expectContains, waitForCount, unsubscribe: Effect.sync(unsubscribe) }
  })
