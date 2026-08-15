import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { SessionDefaultLayer, SessionService } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { Service as Goal, defaultLayer as goalDefaultLayer } from "@/goal/goal"
import { Service as InboxService, defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { Service as Schedule, defaultLayer as scheduleDefaultLayer } from "@/schedule/schedule"
import { GoalCheckpoint, productionGoalCheckpointLayer } from "@/session/harness-goal"
import { Database, eq, and, isNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import { GoalTable } from "@/goal/goal.sql"
import { ScheduleTable } from "@/schedule/schedule.sql"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { ScheduleTool } from "@/tool/schedule"
import { Truncate } from "@/tool"
import { Agent } from "@/agent/agent"
import { MAX_TASK_GATE_MAIN_REACT } from "@/task/gate"
import { MessageID, SessionID } from "@/session/schema"

const base = Layer.mergeAll(
  NodeFileSystem.layer,
  CrossSpawnSpawner.defaultLayer,
  SessionDefaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
)
const inboxLayer = inboxDefaultLayer.pipe(Layer.provide(base), Layer.provideMerge(base))
const checkpointLayer = productionGoalCheckpointLayer.pipe(
  Layer.provide(inboxLayer),
  Layer.provide(goalDefaultLayer),
)
const infra = Layer.mergeAll(
  inboxLayer,
  goalDefaultLayer,
  checkpointLayer,
  scheduleDefaultLayer.pipe(Layer.provide(inboxLayer)),
)

const it = testEffect(infra)
const itTool = testEffect(Layer.mergeAll(infra, Truncate.defaultLayer, Agent.defaultLayer))

function inboxRows(sessionID: string, actorID: string) {
  return Database.use((db) =>
    db
      .select()
      .from(InboxTable)
      .where(
        and(
          eq(InboxTable.receiver_session_id, sessionID as any),
          eq(InboxTable.receiver_actor_id, actorID),
          isNull(InboxTable.claimed_at),
        ),
      )
      .all(),
  )
}

const toolCtx = (sessionID: string) => ({
  sessionID: SessionID.make(sessionID),
  messageID: MessageID.ascending(),
  agent: "build",
  abort: new AbortController().signal,
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

describe("P2+.U1: schedule clock semantics", () => {
  it.live("every_seconds below the 300s minimum is rejected", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        const exit = yield* Schedule.use((s) =>
          s.create({
            sessionID: sess.id,
            actorID: "main",
            kind: "every_seconds",
            payload: {},
            everySeconds: 299,
          }),
        ).pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
        expect((yield* Schedule.use((s) => s.list(sess.id, "main"))).length).toBe(0)
      }),
    ),
  )

  it.live("past-due at dispatches immediately and does not recur", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        yield* Schedule.use((s) =>
          s.create({
            sessionID: sess.id,
            actorID: "main",
            kind: "at",
            payload: { message: "wake up" },
            at: Date.now() - 1_000,
          }),
        )

        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(1)
        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.length).toBe(1)
        expect(rows[0]!.type).toBe("schedule")

        const after = yield* Schedule.use((s) => s.list(sess.id, "main"))
        expect(after[0]!.state).toBe("dispatched")
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(0)
      }),
    ),
  )

  it.live("overdue every_seconds re-arms forward from the dispatch instant, never backwards", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Schedule.use((s) =>
          s.create({
            sessionID: sess.id,
            actorID: "main",
            kind: "every_seconds",
            payload: { everySeconds: 300 },
            everySeconds: 300,
          }),
        )

        yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .update(ScheduleTable)
              .set({ next_due_at: Date.now() - 60_000 })
              .where(eq(ScheduleTable.id, id))
              .run(),
          ),
        )

        const before = Date.now()
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(1)

        const rows = yield* Schedule.use((s) => s.list(sess.id, "main"))
        expect(rows[0]!.state).toBe("scheduled")
        expect(rows[0]!.next_due_at!).toBeGreaterThanOrEqual(before + 300_000)
        expect(yield* Schedule.use((s) => s.hasDue())).toBe(false)
      }),
    ),
  )
})

describe("P2+.U3: schedule tool persistence double barrier", () => {
  itTool.live("lost flush returns persistence_uncertain and guides schedule list", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        const real = yield* Schedule
        const flushFail = Schedule.of({
          ...real,
          create: (input) =>
            real
              .create(input)
              .pipe(
                Effect.flatMap((id) =>
                  Effect.sync(() =>
                    Database.use((db) => db.delete(ScheduleTable).where(eq(ScheduleTable.id, id)).run()),
                  ).pipe(Effect.as(id)),
                ),
              ),
        })

        const info = yield* Effect.provideService(ScheduleTool, Schedule, flushFail)
        const tool = yield* info.init()
        const result = yield* tool.execute(
          { operation: "create", kind: "after_seconds", message: "check status", after_seconds: 60 },
          toolCtx(sess.id),
        )

        expect(result.metadata.error).toBe("persistence_uncertain")
        expect(result.metadata.id).toBeTruthy()
        expect(result.output).toContain("schedule list")

        const list = yield* tool.execute({ operation: "list" }, toolCtx(sess.id))
        expect(list.metadata.count).toBe(0)
      }),
    ),
  )
})

describe("P2+.U5: three-layer budget", () => {
  it.live("taskGate(3) and goalGate(12) are separate constants; driver rounds bounded by max_goal_rounds", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        expect(MAX_TASK_GATE_MAIN_REACT).toBe(3)

        const source = yield* Effect.promise(() =>
          Bun.file(path.join(import.meta.dir, "..", "..", "src", "session", "prompt.ts")).text(),
        )
        expect(source).toContain("const MAX_GOAL_REACT = 12")

        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        const row = yield* Goal.use((g) => g.get(sess.id, "main"))

        expect(yield* Goal.use((g) => g.reserveRound(id, row!.revision, 3))).toBe(1)
        expect(yield* Goal.use((g) => g.reserveRound(id, row!.revision, 3))).toBe(2)
        expect(yield* Goal.use((g) => g.reserveRound(id, row!.revision, 3))).toBe(3)
        expect(yield* Goal.use((g) => g.reserveRound(id, row!.revision, 3))).toBeNull()

        const after = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(after!.rounds_started).toBe(3)
      }),
    ),
  )
})

describe("P2+.U6: reservation revision mismatch", () => {
  it.live("stale revision voids the reservation, rounds_started unchanged", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(yield* Goal.use((g) => g.reserveRound(id, row!.revision + 999, row!.max_goal_rounds))).toBeNull()
        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.rounds_started).toBe(0)
      }),
    ),
  )
})

describe("P2+.U7: checkpoint fail-closed conditions", () => {
  it.live("(a) revision mismatch: reservation voided, no round consumed", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        const row = yield* Goal.use((g) => g.get(sess.id, "main"))

        yield* Goal.use((g) => g.judge(id, "revise"))

        expect(yield* Goal.use((g) => g.reserveRound(id, row!.revision, row!.max_goal_rounds))).toBeNull()
        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.rounds_started).toBe(0)
      }),
    ),
  )

  it.live("(b) goal not armed: checkpoint returns false without consuming a round", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )

        const checkpoint = yield* GoalCheckpoint
        expect(yield* checkpoint({ sessionID: sess.id, agentID: "main" })).toBe(false)

        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.rounds_started).toBe(0)
        expect((yield* Effect.sync(() => inboxRows(sess.id, "main"))).length).toBe(0)
      }),
    ),
  )

  it.live("(c) goal blocked: checkpoint returns false without consuming a round", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        yield* Goal.use((g) => g.block(id, "judge-failed"))

        const checkpoint = yield* GoalCheckpoint
        expect(yield* checkpoint({ sessionID: sess.id, agentID: "main" })).toBe(false)

        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row!.rounds_started).toBe(0)
        expect(row!.blocked_code).toBe("judge-failed")
      }),
    ),
  )

  it.live("(d) budget exhausted: checkpoint returns false without consuming a round", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 2 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        yield* Goal.use((g) => g.incrementRounds(id))
        yield* Goal.use((g) => g.incrementRounds(id))

        const checkpoint = yield* GoalCheckpoint
        expect(yield* checkpoint({ sessionID: sess.id, agentID: "main" })).toBe(false)

        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row!.rounds_started).toBe(2)
        expect(row!.blocked_code).toBe("round-limit")
      }),
    ),
  )

  it.live("(e) pending inbox rows: checkpoint returns false without consuming a round", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        yield* InboxService.use((inbox) =>
          inbox.send({
            receiverSessionID: sess.id,
            receiverActorID: "main",
            senderActorID: "user",
            content: "human interjection",
          }),
        )

        const checkpoint = yield* GoalCheckpoint
        expect(yield* checkpoint({ sessionID: sess.id, agentID: "main" })).toBe(false)

        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.rounds_started).toBe(0)
        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.length).toBe(1)
        expect(rows[0]!.type).toBe("text")
      }),
    ),
  )
})

describe("P2+.U8: judge circuit breaker", () => {
  it.live("block(judge-failed) disarms, checkpoint fails closed, manual resume recovers", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X" }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        yield* Goal.use((g) => g.block(id, "judge-failed"))
        let row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row!.armed).toBe(0)
        expect(row!.blocked_code).toBe("judge-failed")

        const checkpoint = yield* GoalCheckpoint
        expect(yield* checkpoint({ sessionID: sess.id, agentID: "main" })).toBe(false)
        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.rounds_started).toBe(0)

        yield* Goal.use((g) => g.resume(id, "manual"))
        row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row!.armed).toBe(1)
        expect(row!.blocked_code).toBeNull()
      }),
    ),
  )
})

describe("P2+.U9: crash resume whitelist", () => {
  it.live("only manual or sub-half-budget whitelisted sources may resume", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 10 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        yield* Goal.use((g) => g.disarmOnCrash())

        yield* Goal.use((g) => g.resume(id, "schedule_dispatch"))
        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.armed).toBe(1)

        yield* Goal.use((g) => g.disarmOnCrash())
        yield* Goal.use((g) => g.resume(id, "startup_recovery"))
        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.armed).toBe(1)

        yield* Goal.use((g) => g.disarmOnCrash())
        const unknown = yield* Goal.use((g) => g.resume(id, "cron")).pipe(Effect.exit)
        expect(unknown._tag).toBe("Failure")

        yield* Effect.forEach([1, 2, 3, 4, 5], () => Goal.use((g) => g.incrementRounds(id)))
        const atHalfBudget = yield* Goal.use((g) => g.resume(id, "schedule_dispatch")).pipe(Effect.exit)
        expect(atHalfBudget._tag).toBe("Failure")

        yield* Goal.use((g) => g.resume(id, "manual"))
        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.armed).toBe(1)
      }),
    ),
  )
})

describe("P2+.U10: synthetic type markers", () => {
  it.live("checkpoint rows carry type=goal_round, dispatched schedules carry type=schedule", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X" }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        const checkpoint = yield* GoalCheckpoint
        expect(yield* checkpoint({ sessionID: sess.id, agentID: "main" })).toBe(true)

        yield* Schedule.use((s) =>
          s.create({
            sessionID: sess.id,
            actorID: "main",
            kind: "at",
            payload: { message: "tick" },
            at: Date.now() - 1_000,
          }),
        )
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(1)

        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.find((r) => r.type === "goal_round")).toBeDefined()
        expect(rows.find((r) => r.type === "schedule")).toBeDefined()
      }),
    ),
  )

  it.live("inbox.send rows carry the exact type passed; default stays text", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        yield* InboxService.use((i) =>
          i.send({
            receiverSessionID: sess.id,
            receiverActorID: "main",
            senderActorID: "harness",
            type: "goal_round",
            target: "next-turn",
            content: "<goal_round>objective</goal_round>",
          }),
        )
        yield* InboxService.use((i) =>
          i.send({
            receiverSessionID: sess.id,
            receiverActorID: "main",
            senderActorID: "harness",
            type: "schedule",
            target: "next-turn",
            content: "tick",
          }),
        )
        yield* InboxService.use((i) =>
          i.send({
            receiverSessionID: sess.id,
            receiverActorID: "main",
            senderActorID: "user",
            content: "plain text",
          }),
        )

        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.filter((r) => r.type === "goal_round").length).toBe(1)
        expect(rows.filter((r) => r.type === "schedule").length).toBe(1)
        expect(rows.filter((r) => r.type === "text").length).toBe(1)
      }),
    ),
  )
})

describe("P2+.U11: goal fork boundary", () => {
  it.live("forked sessions do not inherit goal rows", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "parent" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X" }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        const fork = yield* SessionService.use((s) => s.fork({ sessionID: sess.id }))
        expect(fork.id).not.toBe(sess.id)

        expect(yield* Goal.use((g) => g.get(fork.id, "main"))).toBeNull()
        const forkRows = yield* Effect.sync(() =>
          Database.use((db) => db.select().from(GoalTable).where(eq(GoalTable.session_id, fork.id)).all()),
        )
        expect(forkRows.length).toBe(0)

        expect((yield* Goal.use((g) => g.get(sess.id, "main")))!.id).toBe(id)
      }),
    ),
  )
})
