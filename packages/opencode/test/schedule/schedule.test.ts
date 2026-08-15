import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { SessionDefaultLayer, SessionService } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { Service as Schedule, defaultLayer as scheduleDefaultLayer } from "@/schedule/schedule"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { Database, and, eq, isNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import { ScheduleTable } from "@/schedule/schedule.sql"

const infra = Layer.mergeAll(
  NodeFileSystem.layer,
  CrossSpawnSpawner.defaultLayer,
  SessionDefaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  inboxDefaultLayer,
  scheduleDefaultLayer,
)

const it = testEffect(infra)

describe("Schedule service", () => {
  it.live("create + list + cancel lifecycle", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const sessionID = sess.id

        const id = yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "after_seconds",
            payload: { task: "check status" },
            afterSeconds: 10,
          }),
        )
        expect(id).toBeTruthy()

        const rows = yield* Schedule.use((s) => s.list(sessionID, "main"))
        expect(rows.length).toBe(1)
        expect(rows[0]!.state).toBe("scheduled")

        yield* Schedule.use((s) => s.cancel(id))

        const after = yield* Schedule.use((s) => s.list(sessionID, "main"))
        expect(after.length).toBe(0)
      }),
    ),
  )

  it.live("every_seconds rejects below 300s minimum", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const sessionID = sess.id

        const exit = yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "every_seconds",
            payload: {},
            everySeconds: 60,
          }),
        ).pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
      }),
    ),
  )

  it.live("fork boundary: schedule rows not inherited by fork", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "parent" }))
        const sessionID = sess.id

        yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "after_seconds",
            payload: {},
            afterSeconds: 60,
          }),
        )

        const fork = yield* SessionService.use((s) => s.fork({ sessionID }))
        const forkRows = yield* Schedule.use((s) => s.list(fork.id, "main"))
        expect(forkRows.length).toBe(0)
      }),
    ),
  )
})

// U1 clock semantics anchors: due-time comparison is against the wall clock,
// one-shot `at` schedules do not recur, and an overdue `every_seconds` row
// re-arms strictly forward from the dispatch instant (never replays backwards).
// Latest-only backlog coalescing (U2) and dispatch send-rejection retry
// (U4) are asserted in the "dispatch coalescing and retry" block below.
describe("dispatch clock semantics (U1)", () => {
  function unclaimedInboxRows(sessionID: string) {
    return Database.use((db) =>
      db
        .select()
        .from(InboxTable)
        .where(
          and(
            eq(InboxTable.receiver_session_id, sessionID as any),
            eq(InboxTable.receiver_actor_id, "main"),
            isNull(InboxTable.claimed_at),
          ),
        )
        .all(),
    )
  }

  it.live("at in the past dispatches immediately and does not recur", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const sessionID = sess.id
        yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "at",
            payload: { message: "wake up" },
            at: Date.now() - 1_000,
          }),
        )

        const count = yield* Schedule.use((s) => s.dispatchDue())
        expect(count).toBe(1)

        // Delivered into the inbox for the next turn.
        const rows = yield* Effect.sync(() => unclaimedInboxRows(sessionID))
        expect(rows.some((r) => r.type === "schedule")).toBe(true)

        // One-shot: the row stays dispatched and a second sweep finds nothing.
        const after = yield* Schedule.use((s) => s.list(sessionID, "main"))
        expect(after.length).toBe(1)
        expect(after[0]!.state).toBe("dispatched")
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(0)
      }),
    ),
  )

  it.live("overdue every_seconds re-arms strictly forward, never replays backwards", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const sessionID = sess.id
        const id = yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "every_seconds",
            payload: { message: "tick", everySeconds: 300 },
            everySeconds: 300,
          }),
        )

        // Simulate the dispatch loop being down: the row is now overdue.
        const overdue = Date.now() - 60_000
        yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .update(ScheduleTable)
              .set({ next_due_at: overdue })
              .where(eq(ScheduleTable.id, id))
              .run(),
          ),
        )

        const before = Date.now()
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(1)

        const rows = yield* Schedule.use((s) => s.list(sessionID, "main"))
        expect(rows[0]!.state).toBe("scheduled")
        // Re-armed from the dispatch instant, NOT from the stale due time:
        // next_due jumps forward to >= now+300s, never backwards.
        expect(rows[0]!.next_due_at!).toBeGreaterThanOrEqual(before + 300_000)
        // Nothing is immediately due again — no replay of the missed period.
        expect(yield* Schedule.use((s) => s.hasDue())).toBe(false)
      }),
    ),
  )
})

// P2+.U2: latest-only — an every_seconds reminder that goes overdue for N
// periods while its previous dispatch sits unconsumed in the inbox collapses
// to exactly ONE delivery (the newest); stale rows are replaced, never
// stacked. P2+.U4: a send rejection (receiver missing) reverts the claim to
// "scheduled" so the next sweep retries — no message is stranded in
// "dispatched" forever.
describe("dispatch coalescing and retry (U2/U4)", () => {
  function unclaimedInboxRows(sessionID: string) {
    return Database.use((db) =>
      db
        .select()
        .from(InboxTable)
        .where(
          and(
            eq(InboxTable.receiver_session_id, sessionID as any),
            eq(InboxTable.receiver_actor_id, "main"),
            isNull(InboxTable.claimed_at),
          ),
        )
        .all(),
    )
  }

  it.live("U2: overdue every_seconds coalesces to the latest delivery only", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const sessionID = sess.id
        const id = yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "every_seconds",
            payload: { message: "tick", everySeconds: 300 },
            everySeconds: 300,
          }),
        )

        // First delivery lands in the inbox, unconsumed.
        const rewind = () =>
          Effect.sync(() =>
            Database.use((db) =>
              db
                .update(ScheduleTable)
                .set({ next_due_at: Date.now() - 1 })
                .where(eq(ScheduleTable.id, id))
                .run(),
            ),
          )
        yield* rewind()
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(1)
        expect((yield* Effect.sync(() => unclaimedInboxRows(sessionID))).length).toBe(1)

        // The agent never takes a turn: two more periods come due while the
        // first message is still unconsumed. Latest-only collapses them.
        yield* rewind()
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(1)
        yield* rewind()
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(1)

        const rows = yield* Effect.sync(() => unclaimedInboxRows(sessionID))
        expect(rows.length).toBe(1)
        expect(rows[0]!.type).toBe("schedule")
        expect(rows[0]!.message_id).toBe(`schedule:${id}`)
      }),
    ),
  )

  it.live("U4: a rejected send reverts to scheduled and retries on the next sweep", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const sessionID = sess.id
        const id = yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "ghost", // not registered in ActorRegistry
            kind: "at",
            payload: { message: "later" },
            at: Date.now() - 1_000,
          }),
        )

        // Send is synchronously rejected (InboxReceiverNotFound): the claim
        // must be reverted, not stranded.
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(0)
        let rows = yield* Schedule.use((s) => s.list(sessionID, "ghost"))
        expect(rows[0]!.state).toBe("scheduled")
        expect((yield* Effect.sync(() => unclaimedInboxRows(sessionID))).length).toBe(0)

        // "Receiver comes back" — repoint the row at the registered main
        // actor, then the next sweep delivers successfully.
        yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .update(ScheduleTable)
              .set({ actor_id: "main" })
              .where(eq(ScheduleTable.id, id))
              .run(),
          ),
        )
        expect(yield* Schedule.use((s) => s.dispatchDue())).toBe(1)
        rows = yield* Schedule.use((s) => s.list(sessionID, "main"))
        expect(rows[0]!.state).toBe("dispatched")
        const inbox = yield* Effect.sync(() => unclaimedInboxRows(sessionID))
        expect(inbox.length).toBe(1)
        expect(inbox[0]!.message_id).toBe(`schedule:${id}`)
      }),
    ),
  )
})
