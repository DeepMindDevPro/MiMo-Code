import { describe, test, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { Session } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { SessionID } from "@/session/schema"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import {
  ExternalTrigger,
  HarnessPhaseChanged,
  WakeLatched,
  MaintenanceTaskStarted,
  MaintenanceTaskCompleted,
} from "@/session/harness-events"
import * as BusSequence from "@test/harness/assert/bus-sequence"

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const base = Layer.mergeAll(Session.defaultLayer, ActorRegistry.defaultLayer, Bus.defaultLayer, infra)
const it = testEffect(base)

describe("harness-events — schemas", () => {
  test("ExternalTrigger accepts a valid payload", () => {
    const r = ExternalTrigger.properties.parse({
      triggerType: "git_push",
      receivedAt: 1,
      repository: "r",
      branch: "main",
    })
    expect(r.triggerType).toBe("git_push")
    expect(r.repository).toBe("r")
  })

  test("ExternalTrigger rejects an unknown triggerType", () => {
    expect(() =>
      ExternalTrigger.properties.parse({ triggerType: "bogus", receivedAt: 1 }),
    ).toThrow()
  })

  test("HarnessPhaseChanged accepts all four phases", () => {
    for (const p of ["idle", "running", "maintenance", "dead"] as const) {
      const r = HarnessPhaseChanged.properties.parse({
        sessionID: "ses-1",
        agentID: "a",
        phase: p,
        at: 1,
      })
      expect(r.phase).toBe(p)
    }
  })

  test("MaintenanceTaskCompleted accepts success/failed and rejects others", () => {
    expect(
      MaintenanceTaskCompleted.properties.parse({
        sessionID: "ses-1",
        agentID: "a",
        taskName: "t",
        status: "success",
      }).status,
    ).toBe("success")
    expect(() =>
      MaintenanceTaskCompleted.properties.parse({
        sessionID: "ses-1",
        agentID: "a",
        taskName: "t",
        status: "bogus",
      }),
    ).toThrow()
  })

  test("WakeLatched carries source", () => {
    const r = WakeLatched.properties.parse({ sessionID: "ses-1", agentID: "a", source: "inbox" })
    expect(r.source).toBe("inbox")
  })

  test("MaintenanceTaskStarted minimal payload", () => {
    const r = MaintenanceTaskStarted.properties.parse({ sessionID: "ses-1", agentID: "a", taskName: "compaction" })
    expect(r.taskName).toBe("compaction")
  })
})

describe("harness-events — bus round-trip", () => {
  it.live("HarnessPhaseChanged is published and received with its payload", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const rec = yield* BusSequence.record()
        const sid = SessionID.zod.parse("sess-harness-1")
        yield* bus.publish(HarnessPhaseChanged, {
          sessionID: sid,
          agentID: "webhook",
          phase: "running",
          at: 1,
          source: "external_trigger",
        })
        yield* rec.waitForCount(1)
        yield* rec.expectSequence(["harness.phase_changed"])
        const [ev] = yield* rec.events
        const props = ev.properties as { phase: string }
        expect(props.phase).toBe("running")
        yield* rec.unsubscribe
      }),
    ),
  )
})
