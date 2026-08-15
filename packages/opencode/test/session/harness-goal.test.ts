import { describe, expect, test } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { SessionDefaultLayer, SessionService } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { Service as Goal, defaultLayer as goalDefaultLayer } from "@/goal/goal"
import { Service as InboxService, defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { Database, and, eq, isNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import {
  GoalCheckpoint,
  renderGoalRoundPrompt,
  runIfProvided,
  productionGoalCheckpointLayer,
} from "@/session/harness-goal"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"

// P2+.3 anchor tests (§4.8): the idle goal-round checkpoint.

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
const infra = Layer.mergeAll(inboxLayer, goalDefaultLayer, checkpointLayer)

const it = testEffect(infra)

// NOTE: Session.create() auto-registers the session's "main" actor
// (session.ts:475), so no manual ActorRegistry registration is needed for
// the "main" agentID used throughout these tests.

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

describe("renderGoalRoundPrompt (§4.8-3)", () => {
  test("format: objective + round budget + evidence guidance", () => {
    const prompt = renderGoalRoundPrompt("achieve X", 2, 8)
    expect(prompt).toContain("<goal_round>")
    expect(prompt).toContain("</goal_round>")
    expect(prompt).toContain("Objective: achieve X")
    expect(prompt).toContain("Round: 2/8")
    expect(prompt).toContain("gather evidence")
  })
})

describe("runIfProvided (optional service resolution)", () => {
  test("absent service is a no-op returning false", async () => {
    const result = await Effect.runPromise(runIfProvided(Option.none(), { sessionID: "ses_1" as any, agentID: "main" }))
    expect(result).toBe(false)
  })

  test("present service is delegated to", async () => {
    const result = await Effect.runPromise(
      runIfProvided(Option.some(() => Effect.succeed(true)), { sessionID: "ses_1" as any, agentID: "main" }),
    )
    expect(result).toBe(true)
  })
})

describe("Goal idle checkpoint (P2+.3 / §4.8-2/4/5)", () => {
  it.live("armed goal within budget: injects goal_round and consumes one round", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID: sess.id, agentID: "main" })
        expect(injected).toBe(true)

        // exactly one synthetic row, unclaimed, next-turn
        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.length).toBe(1)
        expect(rows[0]!.type).toBe("goal_round")
        expect(rows[0]!.target).toBe("next-turn")
        const text = (rows[0]!.content as { text: string }).text
        expect(text).toContain("Objective: achieve X")
        expect(text).toContain("Round: 1/3")

        // reservation consumed exactly one round
        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row!.rounds_started).toBe(1)
        expect(row!.armed).toBe(1)
      }),
    ),
  )

  it.live("no goal: returns false without touching inbox", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID: sess.id, agentID: "main" })
        expect(injected).toBe(false)

        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.length).toBe(0)
      }),
    ),
  )

  it.live("disarmed goal (armed=0): returns false, no injection (§4.8-8)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X" }),
        )
        // freshly created goals are armed=0 (crash-disarm default)
        yield* Goal.use((g) => g.resume(id, "manual"))
        yield* Goal.use((g) => g.disarmOnCrash())

        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID: sess.id, agentID: "main" })
        expect(injected).toBe(false)

        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.length).toBe(0)

        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row!.rounds_started).toBe(0)
      }),
    ),
  )

  it.live("blocked goal: returns false, manual resume only", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X" }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        yield* Goal.use((g) => g.block(id, "judge-failed"))

        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID: sess.id, agentID: "main" })
        expect(injected).toBe(false)

        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.length).toBe(0)
      }),
    ),
  )

  it.live("budget exhausted: blocks with round-limit, stays active (§4.8-5)", () =>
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
        const injected = yield* checkpoint({ sessionID: sess.id, agentID: "main" })
        expect(injected).toBe(false)

        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row!.blocked_code).toBe("round-limit")
        expect(row!.status).toBe("active")
        expect(row!.armed).toBe(0)

        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.length).toBe(0)
      }),
    ),
  )

  it.live("human yield: pending inbox row suppresses injection (§4.8-4)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))

        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X" }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        // a pending human message occupies the inbox
        yield* InboxService.use((inbox) =>
          inbox.send({
            receiverSessionID: sess.id,
            receiverActorID: "main",
            senderActorID: "user",
            content: "human interjection",
          }),
        )

        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID: sess.id, agentID: "main" })
        expect(injected).toBe(false)

        // no round consumed, only the human row remains
        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row!.rounds_started).toBe(0)

        const rows = yield* Effect.sync(() => inboxRows(sess.id, "main"))
        expect(rows.length).toBe(1)
        expect(rows[0]!.type).toBe("text")
      }),
    ),
  )

  it.live("unregistered receiver: reservation made but injection fails softly", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        // "ghost" was never registered in ActorRegistry (only "main" is
        // auto-registered by Session.create) → InboxReceiverNotFound is caught

        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "ghost", description: "achieve X" }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID: sess.id, agentID: "ghost" })
        expect(injected).toBe(false)
      }),
    ),
  )
})

describe("Goal.reserveRound atomicity (§4.8-2/7)", () => {
  it.live("stale revision fails without consuming a round", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        const staleRevision = row!.revision + 999

        const result = yield* Goal.use((g) => g.reserveRound(id, staleRevision, row!.max_goal_rounds))
        expect(result).toBeNull()

        const after = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(after!.rounds_started).toBe(0)

        // a fresh revision succeeds and reports the new count
        const ok = yield* Goal.use((g) => g.reserveRound(id, after!.revision, after!.max_goal_rounds))
        expect(ok).toBe(1)
      }),
    ),
  )
})