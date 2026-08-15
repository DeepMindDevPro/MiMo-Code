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
import { layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import { ExternalTrigger } from "@/session/harness-events"
import * as BusSequence from "@test/harness/assert/bus-sequence"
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

const sid = () => "ses-timing" as any

describe("P0-U10: wake timing — wake('webhook') precedes InboxArrived", () => {
  it.live("direct wake('webhook') → HarnessPhaseChanged published immediately", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* PhaseTrace.recordPhase("harness.phase_changed")
        const rec = yield* BusSequence.record()

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "external_trigger" })

        yield* pr.waitForCount(1, 5000)

        const events = yield* rec.events
        const types = events.map((e) => e.type)

        expect(types).toContain("harness.phase_changed")
        const phaseIdx = types.indexOf("harness.phase_changed")
        const props = (events[phaseIdx]!.properties) as { phase: string }
        expect(props.phase).toBe("running")

        yield* pr.unsubscribe
        yield* rec.unsubscribe
      }),
    ),
  )

  it.live("wake publishes HarnessPhaseChanged with source traceability", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* PhaseTrace.recordPhase("harness.phase_changed")
        const rec = yield* BusSequence.record()

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "external_trigger:git_push" })
        yield* pr.waitForCount(1, 5000)

        const events = yield* rec.events
        const phaseEvents = events.filter((e) => e.type === "harness.phase_changed")
        expect(phaseEvents.length).toBeGreaterThanOrEqual(1)

        const props = phaseEvents[0]!.properties as { phase: string; source?: string }
        expect(props.phase).toBe("running")
        expect(props.source).toContain("external_trigger")

        yield* pr.unsubscribe
        yield* rec.unsubscribe
      }),
    ),
  )
})
