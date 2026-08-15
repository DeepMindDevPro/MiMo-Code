import { describe, expect } from "bun:test"
import { Effect, Layer, Clock, Exit } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance, provideTmpdirServer } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { TestLLMServer } from "@test/lib/llm-server"
import { Session } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import type { SessionID } from "@/session/schema"
import z from "zod"
import * as FakeLLM from "@test/harness/inject/fake-llm"
import * as CrashInjector from "@test/harness/inject/crash-injector"
import * as FakeClock from "@test/harness/inject/fake-clock"
import * as DbSnapshot from "@test/harness/assert/db-snapshot"
import * as BusSequence from "@test/harness/assert/bus-sequence"
import * as PhaseTrace from "@test/harness/assert/phase-trace"

const Smoke = BusEvent.define("harness.smoke", z.object({ msg: z.string() }))
const Phase = BusEvent.define(
  "harness.phase_changed",
  z.object({ phase: z.string(), at: z.number(), source: z.string().optional() }),
)

// provideTmpdirInstance/Server internally spawn a subprocess, so every layer
// needs the spawner + filesystem infra (same pattern as fork-agent-compat.test.ts).
const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const base = Layer.mergeAll(
  Session.defaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
)
const it = testEffect(base)

const llmBase = Layer.mergeAll(
  Session.defaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  TestLLMServer.layer,
  infra,
)
const llmIt = testEffect(llmBase)

describe("harness injectors — smoke", () => {
  it.effect("FakeClock advances virtual time", () =>
    Effect.gen(function* () {
      yield* FakeClock.setTime(1000)
      yield* FakeClock.advance(500)
      const t = yield* Clock.currentTimeMillis
      expect(t).toBe(1500)
    }),
  )

  it.live("CrashInjector L1 defects the fiber", () =>
    Effect.gen(function* () {
      const exit = yield* CrashInjector.die("smoke").pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  llmIt.live("FakeLLM scripts queued items onto the server", () =>
    provideTmpdirServer(({ llm }) =>
      Effect.gen(function* () {
        yield* FakeLLM.success("ok")(llm)
        const pending = yield* FakeLLM.pending(llm)
        expect(pending).toBeGreaterThanOrEqual(1)
        const calls = yield* FakeLLM.calls(llm)
        expect(calls).toBe(0)
      }),
    ),
  )
})

describe("harness asserters — smoke", () => {
  it.live("DbSnapshot reads an empty inbox", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const n = yield* DbSnapshot.inboxCount(
          "smoke-sid" as unknown as SessionID,
          "coding",
        )
        expect(n).toBe(0)
      }),
    ),
  )

  it.live("BusSequence records published events", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const rec = yield* BusSequence.record()
        yield* bus.publish(Smoke, { msg: "hi" })
        yield* rec.waitForCount(1)
        yield* rec.expectSequence(["harness.smoke"])
        yield* rec.unsubscribe
      }),
    ),
  )

  it.live("PhaseTrace reconstructs a timeline", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const pr = yield* PhaseTrace.recordPhase("harness.phase_changed")
        yield* bus.publish(Phase, { phase: "running", at: 1 })
        yield* bus.publish(Phase, { phase: "idle", at: 2 })
        yield* pr.waitForCount(2)
        const tl = yield* pr.timeline
        expect(tl.length).toBe(2)
        yield* pr.expectNoOverlapRunning()
        yield* pr.unsubscribe
      }),
    ),
  )
})
