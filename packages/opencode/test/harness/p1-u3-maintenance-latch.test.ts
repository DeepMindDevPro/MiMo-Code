import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { Session } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { HarnessLoop, RunLoop, HasPending, layer as harnessLoopLayer } from "@/session/harness-loop"
import { MaintenanceTaskRegistry, layer as maintenanceTaskLayer, type MaintenanceTask } from "@/session/maintenance-task"
import type { RunLoopInput, Phase } from "@/session/harness-loop"
import { SessionID } from "@/session/schema"
import * as PhaseTrace from "@test/harness/assert/phase-trace"

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const base = Layer.mergeAll(
  Session.defaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
  harnessLoopLayer,
  Layer.succeed(RunLoop, () => Effect.void),
  Layer.succeed(HasPending, () => Effect.succeed(true)),
  maintenanceTaskLayer,
)
const it = testEffect(base)

interface Scripted {
  run: (input: RunLoopInput) => Effect.Effect<void>
  push: (eff: Effect.Effect<unknown, unknown, unknown>) => void
  calls: () => number
}

function scriptedRunLoop(): Scripted {
  const script: Effect.Effect<unknown, unknown, unknown>[] = []
  let n = 0
  const run = (_input: RunLoopInput) =>
    Effect.gen(function* () {
      n++
      const head = script.shift()
      if (head) yield* (head as Effect.Effect<void, unknown, unknown>)
    })
  return {
    run: run as unknown as (input: RunLoopInput) => Effect.Effect<void>,
    push: (eff) => void script.push(eff),
    calls: () => n,
  }
}

const sid = () => SessionID.zod.parse("ses-latch")
const trace = () => PhaseTrace.recordPhase("harness.phase_changed")

const waitPhase = (pr: PhaseTrace.PhaseRecorder, phase: string, ms = 10000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* pr.timeline).some((e) => e.phase === phase)) return
      yield* Effect.sleep(5)
    }
  })

const waitIdle = (harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> }, ms = 10000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sid(), "webhook")) === "idle") return
      yield* Effect.sleep(5)
    }
  })

describe("P1-U3: maintenance wake latch — 10 burst zero loss", () => {
  it.live("10 wakes during maintenance all latched and replayed", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.void)
    fake.push(Effect.void)

    let releaseMaintenance: () => void = () => {}
    const maintenanceGate = new Promise<void>((res) => (releaseMaintenance = res))

    const blockingTask: MaintenanceTask<never> = {
      name: "blocking-maintenance",
      priority: 50,
      run: () => Effect.promise(() => maintenanceGate),
    }

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()
        const registry = yield* MaintenanceTaskRegistry
        yield* registry.register(blockingTask)

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "initial" })
        yield* waitPhase(pr, "maintenance", 5000)

        expect(yield* harness.getPhase(sid(), "webhook")).toBe("maintenance")

        for (let i = 0; i < 10; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `burst-${i}` })
        }

        expect(yield* harness.isWakeLatched(sid(), "webhook")).toBe(true)

        releaseMaintenance()

        yield* waitIdle(harness, 10000)

        const tl = yield* pr.timeline
        const phases = tl.map((e) => e.phase)

        const maintenanceCount = phases.filter((p) => p === "maintenance").length
        expect(maintenanceCount).toBeGreaterThanOrEqual(2)

        const runningCount = phases.filter((p) => p === "running").length
        expect(runningCount).toBeGreaterThanOrEqual(2)

        expect(fake.calls()).toBe(2)

        yield* pr.expectNoOverlapRunning()

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})
