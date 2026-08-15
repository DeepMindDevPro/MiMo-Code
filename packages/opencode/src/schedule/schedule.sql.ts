import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core"
import { SessionTable } from "../session/session.sql"
import type { SessionID } from "../session/schema"

export const ScheduleTable = sqliteTable(
  "schedule",
  {
    id: text().primaryKey(),
    session_id: text()
      .$type<SessionID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    actor_id: text().notNull(),
    kind: text().notNull(),
    payload: text({ mode: "json" }).$type<unknown>().notNull(),
    created_at: integer().notNull(),
    next_due_at: integer(),
    state: text().notNull().default("scheduled"),
  },
  (t) => [
    index("schedule_session_idx").on(t.session_id, t.actor_id, t.state),
    index("schedule_due_idx").on(t.next_due_at, t.state),
  ],
)

export type ScheduleRow = typeof ScheduleTable.$inferSelect
