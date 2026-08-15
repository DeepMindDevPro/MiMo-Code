import { test, expect, describe } from "bun:test"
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
import { layer as maintenanceTaskLayer } from "@/session/maintenance-task"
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

const sid = () => SessionID.zod.parse("ses-harness")
const trace = () => PhaseTrace.recordPhase("harness.phase_changed")
const waitPhase = (pr: PhaseTrace.PhaseRecorder, phase: string, ms = 8000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* pr.timeline).some((e) => e.phase === phase)) break
      yield* Effect.sleep(5)
    }
  })

const waitIdle = (
  harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> },
  ms = 8000,
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sid(), "webhook")) === "idle") return
      yield* Effect.sleep(5)
    }
  })

describe("harness-loop P0 — core mechanics", () => {
  it.live("P0-U1: wake idle → running → maintenance → idle", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "test" })
        yield* pr.waitForCount(3)
        const tl = yield* pr.timeline
        expect(tl.map((e) => e.phase)).toEqual(["running", "maintenance", "idle"])
        yield* pr.expectNoOverlapRunning()
        expect(fake.calls()).toBe(1)
        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("P0-U2: circuit breaker — 10 consecutive fails → dead, runLoop stops", () => {
    const fake = scriptedRunLoop()
    for (let i = 0; i < 10; i++) fake.push(Effect.fail("boom"))
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()
        // 9 sequential failing wake cycles → idle each time (9 < threshold)
        for (let i = 0; i < 9; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `w${i}` })
          yield* waitIdle(harness)
        }
        // 10th failing wake trips the breaker
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "w9" })
        yield* waitPhase(pr, "dead")
        expect((yield* pr.timeline).some((e) => e.phase === "dead")).toBe(true)
        expect(yield* harness.getPhase(sid(), "webhook")).toBe("dead")
        expect(fake.calls()).toBe(10)
        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("P0-U4: orDie — die increments the failure counter", () => {
    const fake = scriptedRunLoop()
    for (let i = 0; i < 9; i++) fake.push(Effect.die(new Error("die")))
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()
        // 9 sequential die cycles → idle each time (9 < threshold): die is counted.
        for (let i = 0; i < 9; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `d${i}` })
          yield* waitIdle(harness)
        }
        expect(fake.calls()).toBe(9)
        expect((yield* pr.timeline).some((e) => e.phase === "dead")).toBe(false)
        // a 10th die now trips the breaker — proves die counts toward it.
        fake.push(Effect.die(new Error("die10")))
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "d9" })
        yield* waitPhase(pr, "dead")
        expect((yield* pr.timeline).some((e) => e.phase === "dead")).toBe(true)
        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("P0-U5: TOCTOU — wake while running latches; kick re-check consumes it", () => {
    const fake = scriptedRunLoop()
    let release: () => void = () => {}
    const gate = new Promise<void>((res) => (release = res))
    fake.push(Effect.promise(() => gate))
    fake.push(Effect.void)
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "w1" })
        yield* pr.waitForCount(1)
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "w2" })
        expect(yield* harness.isWakeLatched(sid(), "webhook")).toBe(true)
        release()
        yield* waitPhase(pr, "idle")
        expect(fake.calls()).toBe(2)
        yield* pr.expectNoOverlapRunning()
        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("P0-U6: no empty turn — hasPending=false → idle without runLoop", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "test" })
        yield* waitPhase(pr, "idle")
        expect(fake.calls()).toBe(0)
        expect(yield* harness.getPhase(sid(), "webhook")).toBe("idle")
        yield* pr.unsubscribe
      }).pipe(
        Effect.provideService(RunLoop, fake.run),
        Effect.provideService(HasPending, () => Effect.succeed(false)),
      ),
    )
  })
})
