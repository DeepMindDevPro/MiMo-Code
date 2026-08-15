import { describe, expect } from "bun:test"
import { Effect, Layer, Exit } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { Session } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { Service as InboxService, defaultLayer as inboxDefaultLayer, DuplicateMessageError } from "@/inbox/inbox"
import { InboxTable } from "@/inbox/inbox.sql"
import { Database, eq, and, isNull, isNotNull } from "@/storage"
import * as CrashInjector from "@test/harness/inject/crash-injector"
import * as DbSnapshot from "@test/harness/assert/db-snapshot"
import { HarnessLoop, startupCompensationScan } from "@/session/harness-loop"
import { MessageID, type SessionID } from "@/session/schema"
import { ProviderID, ModelID } from "@/provider/schema"
import { ulid } from "ulid"

const infra = Layer.mergeAll(
  NodeFileSystem.layer,
  CrossSpawnSpawner.defaultLayer,
  Session.defaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  inboxDefaultLayer,
)
const it = testEffect(infra)

const seedRealMessage = (sessionID: SessionID, actorID: string) =>
  Session.Service.use((sessions) =>
    sessions.updateMessage({
      id: MessageID.ascending(),
      role: "user" as const,
      sessionID,
      agentID: actorID,
      time: { created: Date.now() },
      agent: "main",
      model: {
        providerID: ProviderID.make("test"),
        modelID: ModelID.make("test-model"),
      },
    }),
  )

describe("P2-U1: claim semantics", () => {
  it.live("claim next-turn pops 1 next-turn row plus all next-step rows and soft-deletes them", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((s) => s.create({ title: "test" }))
        yield* seedRealMessage(session.id, "main")
        const sent = yield* InboxService.use((inbox) =>
          Effect.all([
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "nt-1", target: "next-turn" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "nt-2", target: "next-turn" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "ns-1", target: "next-step" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "ns-2", target: "next-step" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "ns-3", target: "next-step" }),
          ]),
        )

        const claimed = yield* InboxService.use((inbox) => inbox.claim("next-turn", session.id, "main"))
        expect(claimed.length).toBe(4)
        const poppedNextTurn = claimed.filter((r) => r.target === "next-turn")
        expect(poppedNextTurn.length).toBe(1)
        expect([sent[0]!.inboxID, sent[1]!.inboxID].includes(poppedNextTurn[0]!.id)).toBe(true)
        expect(claimed.filter((r) => r.target === "next-step").length).toBe(3)

        const rows = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select()
              .from(InboxTable)
              .where(and(eq(InboxTable.receiver_session_id, session.id), eq(InboxTable.receiver_actor_id, "main")))
              .all(),
          ),
        )
        expect(rows.length).toBe(5)

        const claimedIds = new Set(claimed.map((r) => r.id))
        expect(rows.filter((r) => claimedIds.has(r.id)).every((r) => r.claimed_at !== null)).toBe(true)
        expect(rows.filter((r) => !claimedIds.has(r.id)).every((r) => r.claimed_at === null)).toBe(true)

        const softDeleted = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select({ id: InboxTable.id })
              .from(InboxTable)
              .where(and(eq(InboxTable.receiver_session_id, session.id), isNotNull(InboxTable.claimed_at)))
              .all(),
          ),
        )
        expect(softDeleted.length).toBe(4)
      }),
    ),
  )

  it.live("claim next-step pops only next-step rows and leaves next-turn rows pending", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((s) => s.create({ title: "test" }))
        yield* InboxService.use((inbox) =>
          Effect.all([
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "nt-1", target: "next-turn" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "ns-1", target: "next-step" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "ns-2", target: "next-step" }),
          ]),
        )

        const claimed = yield* InboxService.use((inbox) => inbox.claim("next-step", session.id, "main"))
        expect(claimed.length).toBe(2)
        expect(claimed.every((r) => r.target === "next-step")).toBe(true)

        const unclaimed = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select()
              .from(InboxTable)
              .where(and(eq(InboxTable.receiver_session_id, session.id), isNull(InboxTable.claimed_at)))
              .all(),
          ),
        )
        expect(unclaimed.length).toBe(1)
        expect(unclaimed[0]!.target).toBe("next-turn")
      }),
    ),
  )

  it.live("commitClaimed hard-deletes claimed rows and leaves unclaimed rows in place", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((s) => s.create({ title: "test" }))
        yield* InboxService.use((inbox) =>
          Effect.all([
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "nt-1", target: "next-turn" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "ns-1", target: "next-step" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "ns-2", target: "next-step" }),
          ]),
        )

        const claimed = yield* InboxService.use((inbox) => inbox.claim("next-step", session.id, "main"))
        expect(claimed.length).toBe(2)

        const deleted = yield* InboxService.use((inbox) => inbox.commitClaimed(session.id, "main"))
        expect(deleted).toBe(2)

        const rows = yield* DbSnapshot.inboxRows(session.id, "main")
        expect(rows.length).toBe(1)
        expect(rows[0]!.target).toBe("next-turn")
        expect(rows[0]!.claimed_at).toBeNull()
      }),
    ),
  )
})

describe("P2-U2: validate performance", () => {
  it.live("validate on a new id stays under 5ms across 10000 rows and rejects duplicates", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((s) => s.create({ title: "test" }))
        const rows = Array.from({ length: 10000 }, (_, i) => ({
          id: ulid(),
          receiver_session_id: session.id,
          receiver_actor_id: "main",
          sender_session_id: null,
          sender_actor_id: null,
          type: "text",
          target: "next-step",
          message_id: `perf-${i}`,
          claimed_at: null,
          content: { text: `msg-${i}` },
          created_at: Date.now(),
        }))
        yield* Effect.sync(() =>
          Database.use((db) => {
            for (let i = 0; i < rows.length; i += 500) {
              db.insert(InboxTable).values(rows.slice(i, i + 500)).run()
            }
          }),
        )

        const start = performance.now()
        yield* InboxService.use((inbox) => inbox.validate("perf-fresh"))
        const elapsed = performance.now() - start
        expect(elapsed).toBeLessThan(5)

        const error = yield* Effect.flip(InboxService.use((inbox) => inbox.validate("perf-42")))
        expect(error).toBeInstanceOf(DuplicateMessageError)
        if (error instanceof DuplicateMessageError) {
          expect(error.messageId).toBe("perf-42")
          expect(error.existingInboxID).toBe(rows[42]!.id)
        }
      }),
    ),
  )
})

describe("P2-U3: drain crash-window", () => {
  it.live("claim sets claimed_at, commitClaimed hard-deletes after successful drain", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((s) => s.create({ title: "test" }))
        yield* seedRealMessage(session.id, "main")
        yield* InboxService.use((inbox) =>
          Effect.all([
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "m-1", target: "next-turn" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "m-2", target: "next-step" }),
          ]),
        )

        const rows = yield* DbSnapshot.inboxRows(session.id, "main")
        expect(rows.length).toBe(2)
        expect(rows.every((r) => r.claimed_at === null)).toBe(true)

        const count = yield* InboxService.use((inbox) => inbox.drain(session.id, "main"))
        expect(count).toBe(2)

        const after = yield* DbSnapshot.inboxRows(session.id, "main")
        expect(after.length).toBe(0)
      }),
    ),
  )

  it.live("un-claim: drain with no real assistant message resets claimed_at to null", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((s) => s.create({ title: "test" }))
        yield* InboxService.use((inbox) =>
          Effect.all([
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "m-1", target: "next-turn" }),
            inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "m-2", target: "next-step" }),
          ]),
        )

        const count = yield* InboxService.use((inbox) => inbox.drain(session.id, "main"))
        expect(count).toBe(0)

        const rows = yield* DbSnapshot.inboxRows(session.id, "main")
        expect(rows.length).toBe(2)
        expect(rows.every((r) => r.claimed_at === null)).toBe(true)

        const reclaimed = yield* InboxService.use((inbox) => inbox.claim("next-turn", session.id, "main"))
        expect(reclaimed.length).toBe(2)
      }),
    ),
  )
})

describe("crash matrix A: claim then crash recovery", () => {
  it.live("rows claimed before a crash stay durable and drain again does not double-process", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const session = yield* Session.Service.use((s) => s.create({ title: "test" }))
        const sent = yield* InboxService.use((inbox) =>
          inbox.send({ receiverSessionID: session.id, receiverActorID: "main", content: "crash-1", target: "next-turn" }),
        )

        const claimed = yield* InboxService.use((inbox) => inbox.claim("next-turn", session.id, "main"))
        expect(claimed.length).toBe(1)
        expect(claimed[0]!.id).toBe(sent.inboxID)

        const afterClaim = yield* DbSnapshot.inboxRows(session.id, "main")
        expect(afterClaim.length).toBe(1)
        expect(afterClaim[0]!.claimed_at).not.toBeNull()

        const exit = yield* CrashInjector.die("crash between claim and commitClaimed").pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)

        const afterCrash = yield* DbSnapshot.inboxRows(session.id, "main")
        expect(afterCrash.length).toBe(1)
        expect(afterCrash[0]!.claimed_at).not.toBeNull()

        yield* seedRealMessage(session.id, "main")
        const count = yield* InboxService.use((inbox) => inbox.drain(session.id, "main"))
        expect(count).toBe(0)

        const afterDrain = yield* DbSnapshot.inboxRows(session.id, "main")
        expect(afterDrain.length).toBe(1)
        expect(afterDrain[0]!.claimed_at).not.toBeNull()
      }),
    ),
  )
})

describe("crash matrix B: pending rows and startup scan", () => {
  it.live("unclaimed rows stay pending and startupCompensationScan groups by (session, actor)", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* Effect.sync(() => Database.use((db) => db.delete(InboxTable).run()))
        const sessionA = yield* Session.Service.use((s) => s.create({ title: "test" }))
        const sessionB = yield* Session.Service.use((s) => s.create({ title: "test" }))
        const sessionC = yield* Session.Service.use((s) => s.create({ title: "test" }))
        yield* InboxService.use((inbox) =>
          Effect.all([
            inbox.send({ receiverSessionID: sessionA.id, receiverActorID: "main", content: "p-1", target: "next-turn" }),
            inbox.send({ receiverSessionID: sessionA.id, receiverActorID: "main", content: "p-2", target: "next-step" }),
            inbox.send({ receiverSessionID: sessionB.id, receiverActorID: "main", content: "p-3", target: "next-step" }),
            inbox.send({ receiverSessionID: sessionC.id, receiverActorID: "main", content: "p-4", target: "next-step" }),
          ]),
        )

        yield* InboxService.use((inbox) => inbox.claim("next-step", sessionC.id, "main"))

        const pendingA = yield* DbSnapshot.inboxRows(sessionA.id, "main")
        const pendingB = yield* DbSnapshot.inboxRows(sessionB.id, "main")
        const claimedC = yield* DbSnapshot.inboxRows(sessionC.id, "main")
        expect(pendingA.length).toBe(2)
        expect(pendingB.length).toBe(1)
        expect([...pendingA, ...pendingB].every((r) => r.claimed_at === null)).toBe(true)
        expect(claimedC.every((r) => r.claimed_at !== null)).toBe(true)

        const wakes: { sessionID: SessionID; agentID: string; source: string }[] = []
        yield* startupCompensationScan.pipe(
          Effect.provideService(
            HarnessLoop,
            HarnessLoop.of({
              wake: (input) => Effect.sync(() => void wakes.push(input)),
              getPhase: () => Effect.succeed("idle" as const),
              isWakeLatched: () => Effect.succeed(false),
            }),
          ),
        )

        expect(wakes.length).toBe(2)
        expect(wakes.every((w) => w.source === "startup_recovery")).toBe(true)
        expect(new Set(wakes.map((w) => `${w.sessionID}::${w.agentID}`)).size).toBe(2)
        expect(wakes.filter((w) => w.sessionID === sessionA.id && w.agentID === "main").length).toBe(1)
        expect(wakes.filter((w) => w.sessionID === sessionB.id && w.agentID === "main").length).toBe(1)
        expect(wakes.filter((w) => w.sessionID === sessionC.id).length).toBe(0)
      }),
    ),
  )
})
