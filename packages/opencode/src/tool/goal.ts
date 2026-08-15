import { Effect } from "effect"
import z from "zod"
import { Service as GoalService, GoalNotArmedError } from "@/goal/goal"
import DESCRIPTION from "./goal.txt"
import * as Tool from "./tool"

/**
 * P2+.2 (§4.6/§4.8): goal_create / goal_complete / goal_cancel as one
 * multi-operation tool (same pattern as history.ts / schedule.ts). The goal is
 * the coarse objective; tasks remain the fine-grained steps (§4.6 pairing).
 *
 * Blocked goals (judge-failed circuit breaker, §4.8-7) report their blocked
 * code via operation=list and cannot be worked around by re-creating — create
 * on a blocked goal updates the description but does NOT clear blocked_code;
 * only a manual resume does.
 */

const parameters = z.object({
  operation: z.enum(["create", "list", "complete", "cancel", "resume"]).describe(
    "create: set/replace the active goal; list: inspect it; complete: mark satisfied; cancel: abandon; resume: manually re-arm a disarmed/blocked goal (§4.8-8)",
  ),
  // create params
  description: z.string().optional().describe("Verifiable objective + success criteria. Required for operation=create."),
  max_goal_rounds: z.number().int().min(1).max(50).optional().describe("Driver round budget, default 10."),
})

export const GoalTool = Tool.define(
  "goal",
  Effect.gen(function* () {
    const goal = yield* GoalService
    return {
      description: DESCRIPTION,
      parameters,
      execute: (args: z.infer<typeof parameters>, ctx): Effect.Effect<Tool.ExecuteResult> =>
        Effect.gen(function* () {
          if (args.operation === "create") {
            if (!args.description) {
              return {
                title: "Goal create: missing description",
                output: "operation=create requires a `description` argument (objective + verifiable success criteria).",
                metadata: { error: "invalid_arguments" },
              }
            }
            const id = yield* goal.set({
              sessionID: ctx.sessionID,
              actorID: ctx.agent,
              description: args.description,
              maxGoalRounds: args.max_goal_rounds,
            })
            const row = yield* goal.get(ctx.sessionID, ctx.agent)
            const blockedNote = row?.blocked_code
              ? ` NOTE: this goal is currently blocked (code=${row.blocked_code}); it must be resumed by the user before the driver will run again.`
              : ""
            return {
              title: `Goal set: ${id}`,
              output:
                `Goal ${id} stored (status=${row?.status ?? "active"}, rounds=${row?.rounds_started ?? 0}/${row?.max_goal_rounds ?? 10}). ` +
                `The harness will re-check it with an independent judge when the session goes idle and may drive more rounds of work.${blockedNote}`,
              metadata: { id, revision: row?.revision ?? 0 },
            }
          }

          if (args.operation === "list") {
            const row = yield* goal.get(ctx.sessionID, ctx.agent)
            if (!row) {
              return {
                title: "Goal list: no active goal",
                output: "No active goal for this session/agent.",
                metadata: { count: 0 },
              }
            }
            const lines = [
              `Goal ${row.id} [${row.status}${row.blocked_code ? ` blocked=${row.blocked_code}` : ""}]`,
              `rounds: ${row.rounds_started}/${row.max_goal_rounds}, revision: ${row.revision}, armed: ${row.armed === 1}`,
              `description: ${row.description}`,
            ]
            return {
              title: `Goal list: ${row.id}`,
              output: lines.join("\n"),
              metadata: { id: row.id, status: row.status, ...(row.blocked_code ? { blocked_code: row.blocked_code } : {}) },
            }
          }

          const row = yield* goal.get(ctx.sessionID, ctx.agent)
          if (!row) {
            return {
              title: `Goal ${args.operation}: no active goal`,
              output: `No active goal for this session/agent — nothing to ${args.operation}.`,
              metadata: { error: "not_found" },
            }
          }

          // resume — §4.8-8 manual resume: always authorized, clears
          // blocked_code and re-arms the driver. This is the only path out of
          // a judge-failed circuit breaker (§4.8-7).
          if (args.operation === "resume") {
            const resumeExit = yield* goal.resume(row.id, "manual").pipe(Effect.exit)
            if (resumeExit._tag === "Failure") {
              return {
                title: `Goal resume: rejected`,
                output:
                  `Goal ${row.id} could not be re-armed (status=${row.status}` +
                  `${row.blocked_code ? `, blocked=${row.blocked_code}` : ""}). ` +
                  `Manual resume only applies to an active goal.`,
                metadata: { error: "resume_rejected", id: row.id },
              }
            }
            return {
              title: `Goal resumed: ${row.id}`,
              output:
                `Goal ${row.id} re-armed${row.blocked_code ? ` (blocked_code=${row.blocked_code} cleared)` : ""}. ` +
                `The driver will evaluate it at the next idle checkpoint.`,
              metadata: { id: row.id },
            }
          }

          // complete | cancel — judge() maps complete→completed, abandon→abandoned,
          // both disarm the driver and bump revision.
          const verdict = args.operation === "complete" ? "complete" : "abandon"
          const result = yield* goal.judge(row.id, verdict).pipe(
            Effect.catch((err) =>
              Effect.gen(function* () {
                if (err instanceof GoalNotArmedError || (err as { _tag?: string })._tag === "GoalNotArmedError") {
                  return null
                }
                return yield* Effect.die(err)
              }),
            ),
          )
          if (result === null) {
            return {
              title: `Goal ${args.operation}: goal not found`,
              output: `Goal ${row.id} no longer exists (it may have completed or been cancelled concurrently).`,
              metadata: { error: "not_found", id: row.id },
            }
          }
          return {
            title: `Goal ${verdict === "complete" ? "completed" : "cancelled"}: ${row.id}`,
            output: `Goal ${row.id} marked ${verdict === "complete" ? "completed" : "abandoned"}; the driver is disarmed and will not re-enter.`,
            metadata: { id: row.id, revision: result.revision },
          }
        }),
    }
  }),
)