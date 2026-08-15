import { Context, Effect, Layer, Schema } from "effect"
import { ulid } from "ulid"
import { Database, eq, and, sql } from "@/storage"
import { Log } from "@/util"
import type { SessionID } from "@/session/schema"
import { GoalTable, type GoalRow } from "./goal.sql"

const log = Log.create({ service: "goal" })

const CRASH_RESUME_SOURCES = new Set(["schedule_dispatch", "startup_recovery"])

export class GoalNotArmedError extends Schema.TaggedErrorClass<GoalNotArmedError>()(
  "GoalNotArmedError",
  { goalID: Schema.String },
) {}

export class GoalResumeRejectedError extends Schema.TaggedErrorClass<GoalResumeRejectedError>()(
  "GoalResumeRejectedError",
  { goalID: Schema.String, reason: Schema.String },
) {}

export interface SetInput {
  sessionID: SessionID
  actorID: string
  description: string
  maxGoalRounds?: number
}

export interface Interface {
  readonly set: (input: SetInput) => Effect.Effect<string>
  readonly get: (sessionID: SessionID, actorID: string) => Effect.Effect<GoalRow | null>
  readonly resume: (goalID: string, source: string) => Effect.Effect<void, GoalResumeRejectedError>
  readonly judge: (goalID: string, verdict: "complete" | "revise" | "abandon", feedback?: string) => Effect.Effect<{ completed: boolean; revision: number }, GoalNotArmedError>
  readonly incrementRounds: (goalID: string) => Effect.Effect<number>
  readonly isArmed: (goalID: string) => Effect.Effect<boolean>
  readonly disarmOnCrash: () => Effect.Effect<number>
  /**
   * P2+.3 (§4.8-2): atomically reserve the next driver round. The UPDATE is
   * conditional on (id, revision, armed, status='active', budget remaining),
   * so a stale reservation (revision mismatch), a crash-disarmed goal, or an
   * exhausted budget all fail WITHOUT consuming a round number (fail-closed
   * driver side, §4.8-7). Returns the new rounds_started, or null when the
   * reservation was rejected.
   */
  readonly reserveRound: (goalID: string, revision: number, maxGoalRounds: number) => Effect.Effect<number | null>
  /** Circuit breaker (§4.8-7): mark the goal blocked (code e.g. 'judge-failed') and disarm it. */
  readonly block: (goalID: string, code: string) => Effect.Effect<boolean>
  /** Manual unblock — clears blocked_code without re-arming (resume arms it). */
  readonly unblock: (goalID: string) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Goal") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const set = Effect.fn("Goal.set")(function* (input: SetInput) {
      const now = Date.now()
      const existing = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .select()
            .from(GoalTable)
            .where(
              and(
                eq(GoalTable.session_id, input.sessionID),
                eq(GoalTable.actor_id, input.actorID),
                eq(GoalTable.status, "active"),
              ),
            )
            .limit(1)
            .all(),
        ),
      )
      if (existing.length > 0) {
        const row = existing[0]!
        yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .update(GoalTable)
              .set({ description: input.description, max_goal_rounds: input.maxGoalRounds ?? row.max_goal_rounds, updated_at: now })
              .where(eq(GoalTable.id, row.id))
              .run(),
          ),
        )
        return row.id
      }
      const id = ulid()
      yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .insert(GoalTable)
            .values({
              id,
              session_id: input.sessionID,
              actor_id: input.actorID,
              description: input.description,
              status: "active",
              rounds_started: 0,
              max_goal_rounds: input.maxGoalRounds ?? 10,
              armed: 0,
              revision: 0,
              created_at: now,
              updated_at: now,
            })
            .run(),
        ),
      )
      return id
    })

    const get = Effect.fn("Goal.get")(function* (sessionID: SessionID, actorID: string) {
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .select()
            .from(GoalTable)
            .where(
              and(
                eq(GoalTable.session_id, sessionID),
                eq(GoalTable.actor_id, actorID),
                eq(GoalTable.status, "active"),
              ),
            )
            .limit(1)
            .all(),
        ),
      )
      return rows[0] ?? null
    })

    const resume = Effect.fn("Goal.resume")(function* (goalID: string, source: string) {
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db.select().from(GoalTable).where(eq(GoalTable.id, goalID)).limit(1).all(),
        ),
      )
      if (rows.length === 0) {
        return yield* Effect.fail(new GoalResumeRejectedError({ goalID, reason: "goal not found" }))
      }
      const goal = rows[0]!
      if (goal.status !== "active") {
        return yield* Effect.fail(new GoalResumeRejectedError({ goalID, reason: `goal status is ${goal.status}` }))
      }

      const isManual = source === "manual"
      const isWhitelistedAuto =
        CRASH_RESUME_SOURCES.has(source) &&
        goal.rounds_started < Math.floor(goal.max_goal_rounds / 2)

      if (!isManual && !isWhitelistedAuto) {
        return yield* Effect.fail(
          new GoalResumeRejectedError({
            goalID,
            reason: `source '${source}' not authorized to resume (rounds=${goal.rounds_started}, max=${goal.max_goal_rounds})`,
          }),
        )
      }

      const now = Date.now()
      yield* Effect.sync(() =>
        Database.use((db) =>
          db.update(GoalTable).set({ armed: 1, blocked_code: null, updated_at: now }).where(eq(GoalTable.id, goalID)).run(),
        ),
      )
    })

    const judge = Effect.fn("Goal.judge")(function* (
      goalID: string,
      verdict: "complete" | "revise" | "abandon",
    ) {
      const now = Date.now()
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .update(GoalTable)
            .set({
              revision: sql`${GoalTable.revision} + 1`,
              ...(verdict === "complete" ? { status: "completed", armed: 0 } : {}),
              ...(verdict === "abandon" ? { status: "abandoned", armed: 0 } : {}),
              updated_at: now,
            })
            .where(eq(GoalTable.id, goalID))
            .returning()
            .all(),
        ),
      )
      if (rows.length === 0) {
        return yield* Effect.fail(new GoalNotArmedError({ goalID }))
      }
      return { completed: verdict === "complete", revision: rows[0]!.revision }
    })

    const incrementRounds = Effect.fn("Goal.incrementRounds")(function* (goalID: string) {
      const now = Date.now()
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .update(GoalTable)
            .set({ rounds_started: sql`${GoalTable.rounds_started} + 1`, updated_at: now })
            .where(eq(GoalTable.id, goalID))
            .returning({ rounds: GoalTable.rounds_started })
            .all(),
        ),
      )
      if (rows.length === 0) return 0
      return rows[0]!.rounds
    })

    const reserveRound = Effect.fn("Goal.reserveRound")(function* (
      goalID: string,
      revision: number,
      maxGoalRounds: number,
    ) {
      const now = Date.now()
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .update(GoalTable)
            .set({ rounds_started: sql`${GoalTable.rounds_started} + 1`, updated_at: now })
            .where(
              and(
                eq(GoalTable.id, goalID),
                eq(GoalTable.revision, revision),
                eq(GoalTable.armed, 1),
                eq(GoalTable.status, "active"),
                sql`${GoalTable.rounds_started} < ${maxGoalRounds}`,
              ),
            )
            .returning({ rounds: GoalTable.rounds_started })
            .all(),
        ),
      )
      if (rows.length === 0) return null
      return rows[0]!.rounds
    })

    const isArmed = Effect.fn("Goal.isArmed")(function* (goalID: string) {
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db.select({ armed: GoalTable.armed }).from(GoalTable).where(eq(GoalTable.id, goalID)).limit(1).all(),
        ),
      )
      if (rows.length === 0) return false
      return rows[0]!.armed === 1
    })

    const disarmOnCrash = Effect.fn("Goal.disarmOnCrash")(function* () {
      const now = Date.now()
      const result = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .update(GoalTable)
            .set({ armed: 0, updated_at: now })
            .where(eq(GoalTable.armed, 1))
            .returning({ id: GoalTable.id })
            .all(),
        ),
      )
      return result.length
    })

    const block = Effect.fn("Goal.block")(function* (goalID: string, code: string) {
      const now = Date.now()
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .update(GoalTable)
            .set({ blocked_code: code, armed: 0, updated_at: now })
            .where(and(eq(GoalTable.id, goalID), eq(GoalTable.status, "active")))
            .returning({ id: GoalTable.id })
            .all(),
        ),
      )
      return rows.length > 0
    })

    const unblock = Effect.fn("Goal.unblock")(function* (goalID: string) {
      const now = Date.now()
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .update(GoalTable)
            .set({ blocked_code: null, updated_at: now })
            .where(eq(GoalTable.id, goalID))
            .returning({ id: GoalTable.id })
            .all(),
        ),
      )
      return rows.length > 0
    })

    return Service.of({ set, get, resume, judge, incrementRounds, reserveRound, isArmed, disarmOnCrash, block, unblock })
  }),
)

export const defaultLayer = layer
