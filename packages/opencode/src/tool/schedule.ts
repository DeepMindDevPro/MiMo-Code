import { Effect } from "effect"
import z from "zod"
import { Service as ScheduleService } from "@/schedule/schedule"
import DESCRIPTION from "./schedule.txt"
import * as Tool from "./tool"

/**
 * P2+.1 (§4.7): Schedule tools exposed to the agent — schedule_create /
 * schedule_list / schedule_delete as one multi-operation tool (same pattern
 * as history.ts). Persistence-uncertain double barrier:
 *  1. write barrier — create does a read-back verification (the row must be
 *     visible via list() before we report success);
 *  2. error barrier — if the read-back fails, the tool returns a
 *     `persistence_uncertain` error code telling the agent to re-verify with
 *     schedule_list instead of blindly retrying (which would double-create).
 * Fork isolation: schedule rows are keyed by (session_id, actor_id), so forked
 * subagent sessions do NOT inherit the parent's schedules — a child that
 * needs one must create its own.
 */

const parameters = z.object({
  operation: z.enum(["create", "list", "delete"]).describe("create: schedule a future reminder; list: view schedules; delete: cancel one"),
  // create params
  kind: z.enum(["after_seconds", "at", "every_seconds"]).optional().describe("Required for operation=create."),
  message: z.string().optional().describe("Payload delivered into the inbox when the schedule fires. Required for create."),
  after_seconds: z.number().int().positive().optional().describe("Delay in seconds from now (kind=after_seconds)."),
  at: z.number().int().positive().optional().describe("Absolute Unix ms timestamp (kind=at)."),
  every_seconds: z.number().int().min(300).optional().describe("Repeat interval in seconds, minimum 300 (kind=every_seconds)."),
  // list params
  state: z.enum(["scheduled", "dispatched"]).optional().describe("Filter for operation=list. Default: all."),
  // delete params
  id: z.string().optional().describe("Schedule id to delete. Required for operation=delete."),
})

export const ScheduleTool = Tool.define(
  "schedule",
  Effect.gen(function* () {
    const schedule = yield* ScheduleService
    return {
      description: DESCRIPTION,
      parameters,
      execute: (args: z.infer<typeof parameters>, ctx): Effect.Effect<Tool.ExecuteResult> =>
        Effect.gen(function* () {
          if (args.operation === "create") {
            if (!args.kind || !args.message) {
              return {
                title: "Schedule create: missing arguments",
                output: "operation=create requires `kind` (after_seconds|at|every_seconds) and `message`.",
                metadata: { error: "invalid_arguments" },
              }
            }
            const rejected = yield* schedule
              .create({
                sessionID: ctx.sessionID,
                actorID: ctx.agent,
                kind: args.kind,
                payload: { message: args.message, ...(args.every_seconds ? { everySeconds: args.every_seconds } : {}) },
                afterSeconds: args.after_seconds,
                at: args.at,
                everySeconds: args.every_seconds,
              })
              .pipe(
                Effect.map((id) => ({ id, reason: null }) as const),
                Effect.catchTag("ScheduleKindError", (e) => Effect.succeed({ id: null, reason: e.message } as const)),
              )
            if (rejected.id === null) {
              return {
                title: "Schedule create: invalid arguments",
                output:
                  `The schedule was rejected: ${rejected.reason ?? "invalid kind/time values"}. ` +
                  `Check kind/after_seconds/at/every_seconds (e.g. every_seconds >= 300) and retry create.`,
                metadata: { error: "invalid_arguments" },
              }
            }
            const id = rejected.id
            // Persistence double barrier (§4.7): read-back verify before
            // reporting success; a miss means the write may not be durable.
            const verify = yield* schedule.list(ctx.sessionID, ctx.agent, "scheduled")
            const found = verify.some((r) => r.id === id)
            if (!found) {
              return {
                title: "Schedule create: persistence uncertain",
                output:
                  `Schedule ${id} was written but the read-back verification could not find it. ` +
                  `Do NOT retry create (risk of duplicate). Run schedule list to check whether id ${id} exists; ` +
                  `if missing, create once more.`,
                metadata: { error: "persistence_uncertain", id },
              }
            }
            const row = verify.find((r) => r.id === id)!
            return {
              title: `Schedule created: ${id}`,
              output:
                `Schedule ${id} created (kind=${args.kind}, state=scheduled, ` +
                `next_due_at=${new Date(row.next_due_at!).toISOString()}). ` +
                `It will be delivered into your inbox (${ctx.agent}) at the due time — no manual polling needed.`,
              metadata: { id, kind: args.kind, next_due_at: row.next_due_at },
            }
          }

          if (args.operation === "list") {
            const rows = yield* schedule.list(ctx.sessionID, ctx.agent, args.state)
            if (rows.length === 0) {
              return {
                title: "Schedule list: 0 rows",
                output: `No schedules${args.state ? ` in state=${args.state}` : ""} for this session/actor.`,
                metadata: { count: 0 },
              }
            }
            const lines = [`Found ${rows.length} schedule(s):`, ""]
            for (const r of rows) {
              lines.push(`- ${r.id} [${r.kind}/${r.state}] next_due: ${r.next_due_at ? new Date(r.next_due_at).toISOString() : "n/a"}`)
              const p = r.payload as { message?: string } | null
              if (p?.message) lines.push(`  message: ${String(p.message).slice(0, 120)}`)
            }
            return {
              title: `Schedule list: ${rows.length} row(s)`,
              output: lines.join("\n"),
              metadata: { count: rows.length },
            }
          }

          // operation=delete
          if (!args.id) {
            return {
              title: "Schedule delete: missing id",
              output: "operation=delete requires an `id` argument. Run schedule list first to find the id.",
              metadata: { error: "invalid_arguments" },
            }
          }
          const before = yield* schedule.list(ctx.sessionID, ctx.agent)
          if (!before.some((r) => r.id === args.id)) {
            return {
              title: "Schedule delete: not found",
              output: `No schedule ${args.id} for this session/actor. It may already be dispatched or deleted. Run schedule list to verify.`,
              metadata: { error: "not_found", id: args.id },
            }
          }
          yield* schedule.cancel(args.id)
          return {
            title: `Schedule deleted: ${args.id}`,
            output: `Schedule ${args.id} cancelled.`,
            metadata: { id: args.id, deleted: true },
          }
        }),
    }
  }),
)