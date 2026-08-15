import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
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
import * as BusSequence from "@test/harness/assert/bus-sequence"
import { Service as InboxService, defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { Service as GoalService, defaultLayer as goalDefaultLayer } from "@/goal/goal"
import { Service as ScheduleService, defaultLayer as scheduleDefaultLayer } from "@/schedule/schedule"
import { GoalCheckpoint, productionGoalCheckpointLayer, defaultLayer as goalCheckpointDefaultLayer } from "@/session/harness-goal"
import { Database, eq, isNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import { GoalTable } from "@/goal/goal.sql"
import { ScheduleTable } from "@/schedule/schedule.sql"

const testConfig = Layer.succeed(HarnessConfigService, {
  circuitBreakerThreshold: 10,
  healthCheckBaseMs: 50,
  healthCheckCapMs: 200,
  wakeSourcesMax: 100,
})

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const baseWithInbox = Layer.mergeAll(
  SessionDefaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
  inboxDefaultLayer,
)
const fullBase = Layer.mergeAll(
  baseWithInbox,
  goalDefaultLayer,
  scheduleDefaultLayer.pipe(Layer.provide(baseWithInbox)),
  goalCheckpointDefaultLayer.pipe(Layer.provide(baseWithInbox)),
)
const base = Layer.mergeAll(
  fullBase,
  harnessLoopLayer.pipe(Layer.provide(testConfig)),
  Layer.succeed(RunLoop, () => Effect.void),
  Layer.succeed(HasPending, () => Effect.succeed(true)),
  maintenanceTaskLayer,
)
const it = testEffect(base)

const sid = () => SessionID.zod.parse("ses-e2e")
const trace = () => PhaseTrace.recordPhase("harness.phase_changed")

const waitIdle = (harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> }, agentID: string, ms = 10000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sid(), agentID)) === "idle") return
      yield* Effect.sleep(5)
    }
  })

describe("P3 E2E: full-chain webhook → maintenance → schedule → goal → idle", () => {
  it.live("E2E-1: webhook wake → maintenance phase → idle (phase trace)", () => {
    const fakeRun = (_input: RunLoopInput) => Effect.void
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "external_trigger", message: '{"triggerType":"git_push"}' })
        yield* waitIdle(harness, "webhook")

        const tl = yield* pr.timeline
        const phases = tl.map((e) => e.phase)

        expect(phases[0]).toBe("running")
        expect(phases).toContain("maintenance")
        expect(phases[phases.length - 1]).toBe("idle")

        yield* pr.expectNoOverlapRunning()
        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fakeRun)),
    )
  })

  it.live("E2E-2: inbox + schedule + goal DB tables all populated correctly", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "e2e" }))
        const sessionID = sess.id

        yield* InboxService.use((inbox) =>
          inbox.send({
            receiverSessionID: sessionID,
            receiverActorID: "main",
            senderActorID: "user",
            content: "hello from webhook",
            target: "next-turn",
            type: "schedule",
          }),
        )

        const inboxRows = yield* Effect.sync(() =>
          Database.use((db) =>
            db.select().from(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).all(),
          ),
        )
        expect(inboxRows.length).toBe(1)
        expect(inboxRows[0]!.target).toBe("next-turn")
        expect(inboxRows[0]!.type).toBe("schedule")

        const goalID = yield* GoalService.use((g) =>
          g.set({ sessionID, actorID: "main", description: "E2E objective", maxGoalRounds: 5 }),
        )
        yield* GoalService.use((g) => g.resume(goalID, "manual"))

        const goalRow = yield* GoalService.use((g) => g.get(sessionID, "main"))
        expect(goalRow).not.toBeNull()
        expect(goalRow!.armed).toBe(1)
        expect(goalRow!.max_goal_rounds).toBe(5)

        const schedID = yield* ScheduleService.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "after_seconds",
            payload: { message: "check status" },
            afterSeconds: 60,
          }),
        )
        expect(schedID).toBeTruthy()

        const schedRows = yield* ScheduleService.use((s) => s.list(sessionID, "main"))
        expect(schedRows.length).toBe(1)
        expect(schedRows[0]!.state).toBe("scheduled")
      }),
    ),
  )

  it.live("E2E-3: goal round injection + schedule dispatch + DB integration", () => {
    const fakeRun = (_input: RunLoopInput) => Effect.void
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "e2e-interleave" }))
        const sessionID = sess.id

        const goalID = yield* GoalService.use((g) =>
          g.set({ sessionID, actorID: "main", description: "achieve E2E", maxGoalRounds: 3 }),
        )
        yield* GoalService.use((g) => g.resume(goalID, "manual"))

        yield* ScheduleService.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "at",
            payload: { message: "scheduled wake" },
            at: Date.now() - 1000,
          }),
        )

        const goalRow = yield* GoalService.use((g) => g.get(sessionID, "main"))
        expect(goalRow).not.toBeNull()
        expect(goalRow!.armed).toBe(1)

        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID, agentID: "main" })
        if (injected) {
          const rows = yield* Effect.sync(() =>
            Database.use((db) =>
              db.select().from(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).all(),
            ),
          )
          expect(rows.some((r) => r.type === "goal_round")).toBe(true)
          const after = yield* GoalService.use((g) => g.get(sessionID, "main"))
          expect(after!.rounds_started).toBe(1)
        }

        const dueCount = yield* ScheduleService.use((s) => s.dispatchDue())
        expect(dueCount).toBeGreaterThanOrEqual(1)

        const schedRows = yield* ScheduleService.use((s) => s.list(sessionID, "main"))
        expect(schedRows[0]!.state).toBe("dispatched")

        const inboxAfter = yield* Effect.sync(() =>
          Database.use((db) =>
            db.select().from(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).all(),
          ),
        )
        expect(inboxAfter.some((r) => r.type === "schedule")).toBe(true)
      }),
    )
  })
})
