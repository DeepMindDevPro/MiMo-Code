import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core"
import { SessionTable } from "../session/session.sql"
import type { SessionID } from "../session/schema"

export const GoalTable = sqliteTable(
  "goal",
  {
    id: text().primaryKey(),
    session_id: text()
      .$type<SessionID>()
      .notNull()
      .references(() => SessionTable.id, { onDelete: "cascade" }),
    actor_id: text().notNull(),
    description: text().notNull(),
    status: text().notNull().default("active"),
    rounds_started: integer().notNull().default(0),
    max_goal_rounds: integer().notNull().default(10),
    armed: integer().notNull().default(0),
    revision: integer().notNull().default(0),
    created_at: integer().notNull(),
    updated_at: integer().notNull(),
    /** Non-null when the goal is blocked: 'judge-failed' circuit breaker, etc. Null = not blocked. */
    blocked_code: text(),
  },
  (t) => [index("goal_session_idx").on(t.session_id, t.actor_id, t.status)],
)

export type GoalRow = typeof GoalTable.$inferSelect
