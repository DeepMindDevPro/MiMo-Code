import { describe, expect } from "bun:test"
import { Effect, Layer, Ref } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { SessionDefaultLayer, SessionService } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { HarnessLoop, RunLoop, HasPending, HarnessConfigService, layer as harnessLoopLayer } from "@/session/harness-loop"
import { layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import type { RunLoopInput, Phase } from "@/session/harness-loop"
import { SessionID } from "@/session/schema"
import * as PhaseTrace from "@test/harness/assert/phase-trace"
import { Database, eq, isNotNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"

const testConfig = Layer.succeed(HarnessConfigService, {
  circuitBreakerThreshold: 10,
  healthCheckBaseMs: 50,
  healthCheckCapMs: 200,
  wakeSourcesMax: 100,
})

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const base = Layer.mergeAll(
  SessionDefaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
  harnessLoopLayer.pipe(Layer.provide(testConfig)),
  Layer.succeed(RunLoop, () => Effect.void),
  Layer.succeed(HasPending, () => Effect.succeed(true)),
  maintenanceTaskLayer,
)
const it = testEffect(base)

const sid = () => SessionID.zod.parse("ses-soak")
const trace = () => PhaseTrace.recordPhase("harness.phase_changed")

const waitIdle = (harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> }, agentID: string, ms = 15000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sid(), agentID)) === "idle") return
      yield* Effect.sleep(5)
    }
  })

describe("P3 soak: sustained wake burst with invariant checks", () => {
  it.live("SOAK-1: 50 sequential wakes — zero stranded claimed rows + no overlap", () => {
    const fakeRun = (_input: RunLoopInput) => Effect.void
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        for (let i = 0; i < 50; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `soak-${i}` })
          yield* waitIdle(harness, "webhook", 5000)
        }

        yield* pr.expectNoOverlapRunning()

        const tl = yield* pr.timeline
        const runningCount = tl.filter((e) => e.phase === "running").length
        const idleCount = tl.filter((e) => e.phase === "idle").length
        expect(runningCount).toBe(50)
        expect(idleCount).toBe(50)

        const stranded = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select({ id: InboxTable.id })
              .from(InboxTable)
              .where(eq(InboxTable.receiver_session_id, sid()))
              .all(),
          ),
        )
        expect(stranded.length).toBe(0)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fakeRun)),
    )
  })

  it.live("SOAK-2: 20 concurrent wakes per batch × 5 batches — zero loss + no overlap", () => {
    const fakeRun = (_input: RunLoopInput) => Effect.void
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        for (let batch = 0; batch < 5; batch++) {
          for (let i = 0; i < 20; i++) {
            yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `batch-${batch}-${i}` })
          }
          yield* waitIdle(harness, "webhook", 10000)
        }

        yield* pr.expectNoOverlapRunning()

        const tl = yield* pr.timeline
        const runningCount = tl.filter((e) => e.phase === "running").length
        expect(runningCount).toBeGreaterThanOrEqual(5)

        const stranded = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select({ id: InboxTable.id })
              .from(InboxTable)
              .where(eq(InboxTable.receiver_session_id, sid()))
              .all(),
          ),
        )
        expect(stranded.length).toBe(0)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fakeRun)),
    )
  })

  it.live("SOAK-3: interleaved fail + success — circuit breaker resets on success", () => {
    const script: Effect.Effect<unknown>[] = []
    let n = 0
    const fakeRun = (_input: RunLoopInput) =>
      Effect.gen(function* () {
        n++
        const head = script.shift()
        if (head) yield* head as Effect.Effect<void>
      })

    for (let cycle = 0; cycle < 10; cycle++) {
      script.push(Effect.fail("transient") as unknown as Effect.Effect<unknown>)
      script.push(Effect.void)
    }

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        for (let cycle = 0; cycle < 10; cycle++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `fail-${cycle}` })
          yield* waitIdle(harness, "webhook", 5000)
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `ok-${cycle}` })
          yield* waitIdle(harness, "webhook", 5000)
        }

        const tl = yield* pr.timeline
        const phases = tl.map((e) => e.phase)
        expect(phases).not.toContain("dead")

        const finalPhase = yield* harness.getPhase(sid(), "webhook")
        expect(finalPhase).toBe("idle")

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fakeRun as any)),
    )
  })
})
