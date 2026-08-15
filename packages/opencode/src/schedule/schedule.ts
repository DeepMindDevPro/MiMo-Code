import { Context, Effect, Layer, Schema } from "effect"
import { ulid } from "ulid"
import { Database, eq, and, lte, asc, isNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import { Bus } from "@/bus"
import { Log } from "@/util"
import { Service as InboxService, defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { HarnessLoop } from "@/session/harness-loop"
import type { SessionID } from "@/session/schema"
import { ScheduleTable, type ScheduleRow } from "./schedule.sql"

const log = Log.create({ service: "schedule" })

const MIN_EVERY_SECONDS = 300

export class ScheduleKindError extends Schema.TaggedErrorClass<ScheduleKindError>()(
  "ScheduleKindError",
  { message: Schema.String },
) {}

export interface CreateInput {
  sessionID: SessionID
  actorID: string
  kind: "after_seconds" | "at" | "every_seconds"
  payload: unknown
  afterSeconds?: number
  at?: number
  everySeconds?: number
}

export interface Interface {
  readonly create: (input: CreateInput) => Effect.Effect<string, ScheduleKindError>
  readonly list: (sessionID: SessionID, actorID: string, state?: string) => Effect.Effect<ScheduleRow[]>
  readonly cancel: (id: string) => Effect.Effect<void>
  readonly dispatchDue: () => Effect.Effect<number>
  /** P1.2 (§4.5): cheap gate for the ScheduleDispatch maintenance task —
   * true when at least one scheduled row is due (next_due_at <= now). */
  readonly hasDue: () => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Schedule") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const inbox = yield* InboxService

    const create = Effect.fn("Schedule.create")(function* (input: CreateInput) {
      const now = Date.now()
      let nextDueAt: number | null = null

      if (input.kind === "after_seconds") {
        if (!input.afterSeconds || input.afterSeconds <= 0)
          return yield* Effect.fail(new ScheduleKindError({ message: "after_seconds requires positive afterSeconds" }))
        nextDueAt = now + input.afterSeconds * 1000
      } else if (input.kind === "at") {
        if (!input.at || input.at <= 0)
          return yield* Effect.fail(new ScheduleKindError({ message: "at requires positive timestamp" }))
        nextDueAt = input.at
      } else if (input.kind === "every_seconds") {
        if (!input.everySeconds || input.everySeconds < MIN_EVERY_SECONDS)
          return yield* Effect.fail(new ScheduleKindError({ message: `every_seconds minimum is ${MIN_EVERY_SECONDS}s` }))
        nextDueAt = now + input.everySeconds * 1000
      } else {
        return yield* Effect.fail(new ScheduleKindError({ message: `unknown kind: ${input.kind}` }))
      }

      const id = ulid()
      const row = {
        id,
        session_id: input.sessionID,
        actor_id: input.actorID,
        kind: input.kind,
        payload: input.payload,
        created_at: now,
        next_due_at: nextDueAt,
        state: "scheduled" as const,
      }
      yield* Effect.sync(() => Database.use((db) => db.insert(ScheduleTable).values(row).run()))
      return id
    })

    const list = Effect.fn("Schedule.list")(function* (sessionID: SessionID, actorID: string, state?: string) {
      return yield* Effect.sync(() =>
        Database.use((db) => {
          const conditions = [
            eq(ScheduleTable.session_id, sessionID),
            eq(ScheduleTable.actor_id, actorID),
          ]
          if (state) conditions.push(eq(ScheduleTable.state, state))
          return db
            .select()
            .from(ScheduleTable)
            .where(and(...conditions))
            .orderBy(asc(ScheduleTable.created_at))
            .all()
        }),
      )
    })

    const cancel = Effect.fn("Schedule.cancel")(function* (id: string) {
      yield* Effect.sync(() =>
        Database.use((db) =>
          db.delete(ScheduleTable).where(eq(ScheduleTable.id, id)).run(),
        ),
      )
    })

    const dispatchDue = Effect.fn("Schedule.dispatchDue")(function* () {
      const now = Date.now()
      const due = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .select()
            .from(ScheduleTable)
            .where(and(eq(ScheduleTable.state, "scheduled"), lte(ScheduleTable.next_due_at, now)))
            .orderBy(asc(ScheduleTable.next_due_at))
            .limit(100)
            .all(),
        ),
      )
      if (due.length === 0) return 0

      let dispatched = 0
      for (const row of due) {
        const claimed = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .update(ScheduleTable)
              .set({ state: "dispatched" })
              .where(and(eq(ScheduleTable.id, row.id), eq(ScheduleTable.state, "scheduled")))
              .returning({ id: ScheduleTable.id })
              .all(),
          ),
        )
        if (claimed.length === 0) continue

        // P2+.U2 (§4.5) latest-only coalescing: an every_seconds reminder
        // whose previous dispatch is still unconsumed in the inbox collapses
        // into the newest delivery — delete the stale row keyed by
        // message_id, then insert the fresh one. N overdue periods deliver
        // exactly ONE message, never a backlog replay.
        const dedupeKey = `schedule:${row.id}`
        yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .delete(InboxTable)
              .where(and(eq(InboxTable.message_id, dedupeKey), isNull(InboxTable.claimed_at)))
              .run(),
          ),
        )

        const sendExit = yield* inbox
          .send({
            receiverSessionID: row.session_id,
            receiverActorID: row.actor_id,
            content: JSON.stringify(row.payload),
            target: "next-turn",
            type: "schedule",
            messageId: dedupeKey,
          })
          .pipe(Effect.exit)
        if (sendExit._tag === "Failure") {
          // P2+.U4 (§4.5): a rejected send (e.g. receiver not registered yet)
          // must not strand the row in "dispatched" — revert to "scheduled"
          // so the next sweep retries. MiMo's inbox is async, so "wait for
          // idle" maps to retry-on-next-sweep instead of a busy claim.
          log.warn("schedule dispatch inbox.send failed, will retry next sweep", {
            id: row.id,
            cause: String(sendExit.cause),
          })
          yield* Effect.sync(() =>
            Database.use((db) =>
              db
                .update(ScheduleTable)
                .set({ state: "scheduled" })
                .where(and(eq(ScheduleTable.id, row.id), eq(ScheduleTable.state, "dispatched")))
                .run(),
            ),
          )
          continue
        }

        if (row.kind === "every_seconds") {
          const p = row.payload as { everySeconds?: number }
          const interval = (p?.everySeconds ?? MIN_EVERY_SECONDS) * 1000
          yield* Effect.sync(() =>
            Database.use((db) =>
              db
                .update(ScheduleTable)
                .set({ state: "scheduled", next_due_at: now + interval })
                .where(eq(ScheduleTable.id, row.id))
                .run(),
            ),
          )
        }

        dispatched++
      }
      return dispatched
    })

    const hasDue = Effect.fn("Schedule.hasDue")(function* () {
      const rows = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .select({ id: ScheduleTable.id })
            .from(ScheduleTable)
            .where(and(eq(ScheduleTable.state, "scheduled"), lte(ScheduleTable.next_due_at, Date.now())))
            .limit(1)
            .all(),
        ),
      )
      return rows.length > 0
    })

    return Service.of({ create, list, cancel, dispatchDue, hasDue })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(inboxDefaultLayer))

export const startDispatchLoop: Effect.Effect<void, never, Service> =
  Effect.gen(function* () {
    const schedule = yield* Service
    const loop = Effect.gen(function* () {
      const count = yield* schedule.dispatchDue()
      if (count > 0) yield* Effect.logInfo("schedule dispatch completed", { count })
      yield* Effect.sleep("60 seconds")
    })
    yield* Effect.forkDetach(Effect.forever(loop))
  })
