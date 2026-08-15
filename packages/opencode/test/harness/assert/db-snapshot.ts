import { Effect } from "effect"
import { Database, eq, and } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import type { SessionID } from "@/session/schema"

/**
 * DB-snapshot asserter. Queries the live SQLite directly (bypassing the Inbox
 * service) so assertions observe committed DB state, not in-memory caches.
 *
 * Built against the CURRENT inbox schema (id/receiver_session_id/
 * receiver_actor_id/content/created_at/type). The P2 T5 columns
 * (target/claimed_at/message_id) land in §4.4; once present, extend with
 * {@link claimedRows} / {@link byTarget}. The accessors below are written to
 * stay valid pre- and post-migration.
 */

export type InboxRow = typeof InboxTable.$inferSelect

export const inboxRows = (sessionID: SessionID, actorID: string): Effect.Effect<InboxRow[]> =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .select()
        .from(InboxTable)
        .where(
          and(
            eq(InboxTable.receiver_session_id, sessionID),
            eq(InboxTable.receiver_actor_id, actorID),
          ),
        )
        .orderBy(InboxTable.id)
        .all(),
    ),
  )

export const inboxCount = (sessionID: SessionID, actorID: string): Effect.Effect<number> =>
  Effect.map(inboxRows(sessionID, actorID), (rows) => rows.length)

/**
 * R2 P0 shim predicate (§6.6.2): true when the receiver has undelivered rows.
 * The HarnessLoop kick loop calls this to short-circuit empty wakes (no
 * pending → direct idle, no empty turn). Replaced by the T5 service method
 * in P2; the DB-level predicate stays as a test oracle.
 */
export const hasPending = (sessionID: SessionID, actorID: string): Effect.Effect<boolean> =>
  Effect.map(inboxCount(sessionID, actorID), (n) => n > 0)

export const inboxDigest = (sessionID: SessionID, actorID: string) =>
  Effect.map(inboxRows(sessionID, actorID), (rows) =>
    rows.map((r) => ({ id: r.id, type: r.type, content: r.content })),
  )
