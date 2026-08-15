import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { Session } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { HarnessLoop, RunLoop, HasPending, HarnessConfigService, layer as harnessLoopLayer } from "@/session/harness-loop"
import { layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import type { RunLoopInput, Phase } from "@/session/harness-loop"
import { SessionID } from "@/session/schema"
import * as PhaseTrace from "@test/harness/assert/phase-trace"

const testConfig = Layer.succeed(HarnessConfigService, {
  circuitBreakerThreshold: 3,
  healthCheckBaseMs: 50,
  healthCheckCapMs: 200,
  wakeSourcesMax: 100,
})

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const base = Layer.mergeAll(
  Session.defaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
  harnessLoopLayer.pipe(Layer.provide(testConfig)),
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

const sid = () => SessionID.zod.parse("ses-health")
const trace = () => PhaseTrace.recordPhase("harness.phase_changed")

const waitPhase = (pr: PhaseTrace.PhaseRecorder, phase: string, ms = 10000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* pr.timeline).some((e) => e.phase === phase)) return
      yield* Effect.sleep(5)
    }
  })

const waitIdle = (harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> }, agentID: string, ms = 10000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sid(), agentID)) === "idle") return
      yield* Effect.sleep(5)
    }
  })

describe("P0-U3: health check backoff (test uses 50ms/200ms)", () => {
  it.live("dead → health check probes → success → idle (backoff recovery)", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.fail("boom"))
    fake.push(Effect.fail("boom"))
    fake.push(Effect.fail("boom"))
    fake.push(Effect.void)

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-0" })
        yield* waitIdle(harness, "webhook")
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-1" })
        yield* waitIdle(harness, "webhook")
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-2" })

        yield* waitPhase(pr, "dead", 5000)

        yield* waitIdle(harness, "webhook", 5000)

        const tl = yield* pr.timeline
        const phases = tl.map((e) => e.phase)
        expect(phases).toContain("dead")
        const deadIdx = phases.lastIndexOf("dead")
        const idleAfterDead = phases.indexOf("idle", deadIdx)
        expect(idleAfterDead).toBeGreaterThan(-1)

        expect(fake.calls()).toBe(4)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("health check backoff: first probe fails, second succeeds (exponential)", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.fail("boom"))
    fake.push(Effect.fail("boom"))
    fake.push(Effect.fail("boom"))
    fake.push(Effect.fail("still down"))
    fake.push(Effect.void)

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-0" })
        yield* waitIdle(harness, "webhook")
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-1" })
        yield* waitIdle(harness, "webhook")
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-2" })

        yield* waitPhase(pr, "dead", 5000)

        yield* waitIdle(harness, "webhook", 8000)

        const tl = yield* pr.timeline
        const phases = tl.map((e) => e.phase)
        expect(phases).toContain("dead")

        expect(fake.calls()).toBe(5)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})
