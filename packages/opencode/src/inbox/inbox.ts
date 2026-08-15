import { Context, Effect, Layer, Scope, Schema } from "effect"
import { ulid } from "ulid"
import { Database, eq, and, lte, inArray, asc, isNull, isNotNull } from "@/storage"
import { Bus } from "@/bus"
import { ActorRegistry } from "@/actor/registry"
import { Session } from "@/session"
import { MessageID, PartID } from "@/session/schema"
import { InboxArrived, InboxClaimed, InboxDiscarded } from "@/actor/events"
import type { SessionID } from "@/session/schema"
import { Log } from "@/util"
import { InboxTable, type InboxRow } from "./inbox.sql"
import { renderInboxRow } from "./render"
import { sessionPromptRef, inboxServiceRef } from "./inbox-ref"

const log = Log.create({ service: "inbox" })

const GC_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_DRAIN_PER_TURN = 100

/** Delete inbox rows whose created_at is at or before cutoffMs. Unit-testable without layer reset. */
export function gcInboxRows(cutoffMs: number) {
  return Effect.sync(() =>
    Database.use((db) => db.delete(InboxTable).where(lte(InboxTable.created_at, cutoffMs)).run()),
  )
}

export class InboxReceiverNotFound extends Schema.TaggedErrorClass<InboxReceiverNotFound>()(
  "InboxReceiverNotFound",
  {
    receiverSessionID: Schema.String,
    receiverActorID: Schema.String,
  },
) {}

export class DuplicateMessageError extends Schema.TaggedErrorClass<DuplicateMessageError>()(
  "DuplicateMessageError",
  {
    messageId: Schema.String,
    existingInboxID: Schema.String,
  },
) {}

export type ClaimTarget = "next-turn" | "next-step"

export interface SendInput {
  receiverSessionID: SessionID
  receiverActorID: string
  senderSessionID?: SessionID
  senderActorID?: string
  content: string
  type?: string
  target?: ClaimTarget
  messageId?: string
}

export interface SendResult {
  inboxID: string
}

export interface ClaimInput {
  sessionID: SessionID
  actorID: string
  target: ClaimTarget
}

export interface Interface {
  readonly send: (input: SendInput) => Effect.Effect<SendResult, InboxReceiverNotFound>
  readonly drain: (sessionID: SessionID, actorID: string) => Effect.Effect<number>
  readonly drainSteps: (sessionID: SessionID, actorID: string) => Effect.Effect<number>
  readonly claim: (target: ClaimTarget, sessionID: SessionID, actorID: string) => Effect.Effect<InboxRow[]>
  readonly commitClaimed: (sessionID: SessionID, actorID: string) => Effect.Effect<number>
  readonly validate: (messageId: string) => Effect.Effect<void, DuplicateMessageError>
  readonly remove: (input: { sessionID: SessionID; actorID: string; inboxID: string }) => Effect.Effect<void>
  readonly clear: (input: { sessionID: SessionID; actorID: string }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Inbox") {}

export const layer: Layer.Layer<
  Service,
  never,
  Bus.Service | ActorRegistry.Service | Session.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const reg = yield* ActorRegistry.Service
    const sessions = yield* Session.Service
    const scope = yield* Scope.Scope

    // 7-day GC at init. Idempotent: deletes any rows older than now-7d.
    yield* gcInboxRows(Date.now() - GC_TTL_MS)
    log.info("inbox gc-on-init complete")

    const send = Effect.fn("Inbox.send")(function* (input: SendInput) {
      // ESRCH check (B3). receiver row must exist.
      const receiver = yield* reg.get(input.receiverSessionID, input.receiverActorID)
      if (!receiver) {
        return yield* Effect.fail(
          new InboxReceiverNotFound({
            receiverSessionID: input.receiverSessionID,
            receiverActorID: input.receiverActorID,
          }),
        )
      }

      const row = {
        id: ulid(),
        receiver_session_id: input.receiverSessionID,
        receiver_actor_id: input.receiverActorID,
        sender_session_id: input.senderSessionID ?? null,
        sender_actor_id: input.senderActorID ?? null,
        type: input.type ?? "text",
        target: input.target ?? "next-step",
        message_id: input.messageId ?? "",
        claimed_at: null,
        content: { text: input.content },
        created_at: Date.now(),
      }
      yield* Effect.sync(() => Database.use((db) => db.insert(InboxTable).values(row).run()))
      yield* bus.publish(InboxArrived, {
        receiverSessionID: input.receiverSessionID,
        receiverActorID: input.receiverActorID,
        ...(input.senderSessionID !== undefined ? { senderSessionID: input.senderSessionID } : {}),
        ...(input.senderActorID !== undefined ? { senderActorID: input.senderActorID } : {}),
        inboxID: row.id,
        type: row.type,
      })

      // §4.2 CRITICAL: do NOT fork loop() here — HarnessLoop subscribes to
      // InboxArrived and is the sole wake coordinator. In environments without
      // HarnessLoop (tests, TUI without harness), the row is durable and will
      // be drained on the next explicit loop iteration.
      return { inboxID: row.id }
    })

    const claim = Effect.fn("Inbox.claim")(function* (
      target: ClaimTarget,
      sessionID: SessionID,
      actorID: string,
    ) {
      const now = Date.now()
      const rows = yield* Effect.sync(() =>
        Database.use((db) => {
          const base = and(
            eq(InboxTable.receiver_session_id, sessionID),
            eq(InboxTable.receiver_actor_id, actorID),
            isNull(InboxTable.claimed_at),
          )
          let selected: InboxRow[]
          if (target === "next-turn") {
            const nt = db
              .select()
              .from(InboxTable)
              .where(and(base, eq(InboxTable.target, "next-turn")))
              .orderBy(asc(InboxTable.id))
              .limit(1)
              .all()
            const ns = db
              .select()
              .from(InboxTable)
              .where(and(base, eq(InboxTable.target, "next-step")))
              .orderBy(asc(InboxTable.id))
              .limit(Math.max(0, MAX_DRAIN_PER_TURN - nt.length))
              .all()
            selected = [...nt, ...ns]
          } else {
            selected = db
              .select()
              .from(InboxTable)
              .where(and(base, eq(InboxTable.target, "next-step")))
              .orderBy(asc(InboxTable.id))
              .limit(MAX_DRAIN_PER_TURN)
              .all()
          }
          if (selected.length === 0) return [] as InboxRow[]
          db.update(InboxTable)
            .set({ claimed_at: now })
            .where(inArray(InboxTable.id, selected.map((r) => r.id)))
            .run()
          return selected
        }),
      )
      if (rows.length > 0) {
        yield* bus.publish(InboxClaimed, {
          receiverSessionID: sessionID,
          receiverActorID: actorID,
          target,
          count: rows.length,
          inboxIDs: rows.map((r) => r.id),
        })
      }
      return rows
    })

    const commitClaimed = Effect.fn("Inbox.commitClaimed")(function* (
      sessionID: SessionID,
      actorID: string,
    ) {
      const deleted = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .delete(InboxTable)
            .where(
              and(
                eq(InboxTable.receiver_session_id, sessionID),
                eq(InboxTable.receiver_actor_id, actorID),
                isNotNull(InboxTable.claimed_at),
              ),
            )
            .returning({ id: InboxTable.id })
            .all(),
        ),
      )
      return deleted.length
    })

    const validate = Effect.fn("Inbox.validate")(function* (messageId: string) {
      if (!messageId) return
      const existing = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .select({ id: InboxTable.id })
            .from(InboxTable)
            .where(eq(InboxTable.message_id, messageId))
            .limit(1)
            .all(),
        ),
      )
      if (existing.length > 0) {
        return yield* Effect.fail(
          new DuplicateMessageError({ messageId, existingInboxID: existing[0]!.id }),
        )
      }
    })

    const remove = Effect.fn("Inbox.remove")(function* (input: {
      sessionID: SessionID
      actorID: string
      inboxID: string
    }) {
      const deleted = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .delete(InboxTable)
            .where(
              and(
                eq(InboxTable.receiver_session_id, input.sessionID),
                eq(InboxTable.receiver_actor_id, input.actorID),
                eq(InboxTable.id, input.inboxID),
              ),
            )
            .returning({ id: InboxTable.id })
            .all(),
        ),
      )
      if (deleted.length > 0) {
        yield* bus.publish(InboxDiscarded, {
          receiverSessionID: input.sessionID,
          receiverActorID: input.actorID,
          inboxIDs: deleted.map((r) => r.id),
          reason: "removed" as const,
        })
      }
    })

    const clear = Effect.fn("Inbox.clear")(function* (input: {
      sessionID: SessionID
      actorID: string
    }) {
      const deleted = yield* Effect.sync(() =>
        Database.use((db) =>
          db
            .delete(InboxTable)
            .where(
              and(
                eq(InboxTable.receiver_session_id, input.sessionID),
                eq(InboxTable.receiver_actor_id, input.actorID),
              ),
            )
            .returning({ id: InboxTable.id })
            .all(),
        ),
      )
      if (deleted.length > 0) {
        yield* bus.publish(InboxDiscarded, {
          receiverSessionID: input.sessionID,
          receiverActorID: input.actorID,
          inboxIDs: deleted.map((r) => r.id),
          reason: "cleared" as const,
        })
      }
    })

    // Shared: render claimed rows as a synthetic user message (inheriting the
    // last real assistant's agent+model) and hard-delete them on success.
    // On "no real assistant yet", un-claims the rows so they're retried later.
    const synthesizeClaimed = Effect.fn("Inbox.synthesizeClaimed")(function* (
      rows: InboxRow[],
      sessionID: SessionID,
      actorID: string,
    ) {
      const sliceMessages = yield* sessions.messages({ sessionID, agentID: actorID })
      const lastReal = sliceMessages.findLast(
        (m) =>
          (m.info.role === "user" || m.info.role === "assistant") &&
          "model" in m.info &&
          m.info.model !== undefined &&
          m.info.model.providerID !== "system" &&
          m.info.agent !== "system",
      )
      if (
        !lastReal ||
        !("model" in lastReal.info) ||
        !lastReal.info.model ||
        !("agent" in lastReal.info)
      ) {
        // No real assistant yet — un-claim the rows so they're available next time.
        yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .update(InboxTable)
              .set({ claimed_at: null })
              .where(
                and(
                  eq(InboxTable.receiver_session_id, sessionID),
                  eq(InboxTable.receiver_actor_id, actorID),
                  isNotNull(InboxTable.claimed_at),
                ),
              )
              .run(),
          ),
        )
        return 0
      }

      const msgID = MessageID.ascending()
      const now = Date.now()
      yield* sessions.updateMessage({
        id: msgID,
        role: "user" as const,
        sessionID,
        agentID: actorID,
        time: { created: now },
        agent: lastReal.info.agent,
        model: lastReal.info.model,
      })
      // §4.8-4 synthetic marker: rows injected by the harness's own drivers
      // (goal rounds, schedule dispatches) tag their parts with
      // metadata.source so downstream gates (taskGate) can tell harness-
      // driven turns apart from human ones. Human `text` rows stay untagged.
      for (const row of rows) {
        const source = row.type === "goal_round" || row.type === "schedule" ? { source: row.type } : undefined
        yield* sessions.updatePart({
          id: PartID.ascending(),
          messageID: msgID,
          sessionID,
          type: "text" as const,
          synthetic: true,
          text: renderInboxRow(row),
          ...(source ? { metadata: source } : {}),
        })
      }

      // Hard-delete the claimed rows after successful processing.
      yield* commitClaimed(sessionID, actorID)

      return rows.length
    })

    const drain = Effect.fn("Inbox.drain")(function* (
      sessionID: SessionID,
      actorID: string,
    ) {
      // Crash-safe claim: soft-delete (SET claimed_at) before processing.
      // If a crash happens between claim and commitClaimed, the rows have
      // claimed_at set and can be recovered by the startup compensation scan
      // (re-process ≤1 time, zero loss — §4.3 crash-window bug fix).
      const rows = yield* claim("next-turn", sessionID, actorID)
      if (rows.length === 0) return 0
      return yield* synthesizeClaimed(rows, sessionID, actorID)
    })

    // P2.4 (§4.3) step boundary: claim ONLY next-step rows and synthesize
    // them into the current step's context. Called by the prompt loop on
    // every non-first step so mid-turn injections land at the next model
    // call without waiting for a full turn boundary.
    const drainSteps = Effect.fn("Inbox.drainSteps")(function* (
      sessionID: SessionID,
      actorID: string,
    ) {
      const rows = yield* claim("next-step", sessionID, actorID)
      if (rows.length === 0) return 0
      return yield* synthesizeClaimed(rows, sessionID, actorID)
    })

    const impl = Service.of({ send, drain, drainSteps, claim, commitClaimed, validate, remove, clear })
    inboxServiceRef.current = impl
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (inboxServiceRef.current === impl) inboxServiceRef.current = undefined
      }),
    )
    return impl
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Bus.defaultLayer),
  Layer.provide(ActorRegistry.defaultLayer),
  Layer.provide(Session.defaultLayer),
)
