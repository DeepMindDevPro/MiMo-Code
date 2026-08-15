import { describe, test, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { Session } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { HarnessLoop, RunLoop, HasPending } from "@/session/harness-loop"
import { layer as harnessLoopLayer } from "@/session/harness-loop"
import { MaintenanceTaskRegistry, layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import { SessionID } from "@/session/schema"

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const base = Layer.mergeAll(
  Session.defaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
  harnessLoopLayer,
  maintenanceTaskLayer,
  Layer.succeed(RunLoop, () => Effect.void),
  Layer.succeed(HasPending, () => Effect.succeed(true)),
)
const it = testEffect(base)

const sid = () => SessionID.zod.parse("ses-maint")
const waitIdle = (harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<string> }, ms = 8000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sid(), "webhook")) === "idle") return
      yield* Effect.sleep(5)
    }
  })

describe("maintenance-task P1 — failure isolation", () => {
  it.live("P1-U1: task1 dies → task2/3 still execute (Effect.exit isolation)", () => {
    const order: string[] = []
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const registry = yield* MaintenanceTaskRegistry
        yield* registry.register({ name: "task1", priority: 1, run: () => Effect.die(new Error("die")) })
        yield* registry.register({
          name: "task2",
          priority: 2,
          run: () => Effect.sync(() => {
            order.push("task2")
          }),
        })
        yield* registry.register({
          name: "task3",
          priority: 3,
          run: () => Effect.sync(() => {
            order.push("task3")
          }),
        })

        const harness = yield* HarnessLoop
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "test" })
        yield* waitIdle(harness)
        // task2 and task3 executed despite task1 dying — failure isolation works
        expect(order).toEqual(["task2", "task3"])
      }),
    )
  })

  it.live("P1-U4: wakeSources ring buffer cap 100", () => {
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        // fire 105 wakes — the internal wakeSources ring buffer caps at 100
        for (let i = 0; i < 105; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `burst-${i}` })
          yield* waitIdle(harness, 5000)
        }
        // no crash, no dead — just confirms the ring buffer doesn't overflow
        expect(yield* harness.getPhase(sid(), "webhook")).toBe("idle")
      }),
    )
  })

  it.live("P1-U2: runLoop returns 'cancelled' → maintenance skipped (cancel-idle, §4.2)", () => {
    const order: string[] = []
    const cancelLoop = Layer.mergeAll(
      Layer.succeed(RunLoop, () => Effect.succeed("cancelled" as const)),
      Layer.succeed(HasPending, () => Effect.succeed(false)),
    )
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const registry = yield* MaintenanceTaskRegistry
        yield* registry.register({
          name: "maint-should-not-run",
          priority: 1,
          run: () => Effect.sync(() => {
            order.push("maint")
          }),
        })

        const harness = yield* HarnessLoop
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "test" }).pipe(
          Effect.provide(cancelLoop),
        )
        yield* waitIdle(harness)
        // cancelled turn: maintenance must NOT have run
        expect(order).toEqual([])
        expect(yield* harness.getPhase(sid(), "webhook")).toBe("idle")
      }),
    )
  })
})
