import { Context, Effect, Layer, Option } from "effect"
import { Database, and, eq, isNull } from "@/storage"
import { Service as GoalService } from "@/goal/goal"
import { Service as InboxService, InboxReceiverNotFound, defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { defaultLayer as goalDefaultLayer } from "@/goal/goal"
import { InboxTable } from "@/inbox/inbox.sql"
import type { SessionID } from "@/session/schema"
import { Log } from "@/util"

const log = Log.create({ service: "harness-goal" })

/**
 * P2+.3 (§4.8): the idle checkpoint of HarnessLoop.kick() — runs after
 * maintenance, before the session commits to idle. Implements goal-round
 * continuation (目标驱动自治):
 *
 * 1. Active + armed + unblocked goal with budget remaining → atomically
 *    reserve the next driver round (Goal.reserveRound: conditional UPDATE on
 *    revision/armed/status/budget — a stale reservation fails WITHOUT
 *    consuming a round number, fail-closed driver side §4.8-7).
 * 2. 人类让行 (§4.8-4): if the inbox has any pending (unclaimed) rows, the
 *    goal round yields — human/schedule messages are drained first and the
 *    next idle checkpoint re-reserves. No injection into a mixed batch.
 * 3. On successful reservation, inject the `<goal_round>` prompt (§4.8-3,
 *    adapted from dsh prompt.ts:12-26) via inbox.send(target:"next-turn",
 *    type:"goal_round") — the synthetic marker the task gate exemption
 *    (§4.8-10, P2+.4) keys off.
 * 4. Round-limit (§4.8-5): budget exhausted → block(code='round-limit'),
 *    goal stays active but never auto-continues; the model reports blockers.
 *
 * Crash-resume authorization (§4.8-8) is NOT handled here: crash disarms all
 * goals (Goal.disarmOnCrash) and only a manual `goal resume` or the
 * whitelisted auto sources (schedule_dispatch / startup_recovery with
 * rounds < max/2) can re-arm — the checkpoint simply never continues a
 * disarmed goal.
 */

export interface CheckpointInput {
  readonly sessionID: SessionID
  readonly agentID: string
}

/**
 * Injectable idle checkpoint. Returns true when a `<goal_round>` message was
 * injected (kick() then latches a goal_round wake instead of going idle).
 * Tests inject a fake or omit the service entirely (harness-loop resolves it
 * via Effect.serviceOption → absent means no-op).
 */
export class GoalCheckpoint extends Context.Service<GoalCheckpoint, (input: CheckpointInput) => Effect.Effect<boolean>>()(
  "@opencode/GoalRoundCheckpoint",
) {}

/**
 * §4.8-3: the `<goal_round>` turn prompt. Adapted from dsh's
 * goal-round-driver prompt (prompt.ts:12-26): objective + round budget +
 * "gather evidence before claiming completion; leave the goal active if
 * work remains".
 */
export function renderGoalRoundPrompt(objective: string, round: number, maxRounds: number): string {
  return [
    "<goal_round>",
    `Objective: ${objective}`,
    `Round: ${round}/${maxRounds}`,
    "Continue working toward the objective in this same session.",
    "Before claiming completion, gather evidence that the whole objective is achieved.",
    "If work remains, leave the goal active for the next round.",
    "</goal_round>",
  ].join("\n")
}

/** §4.8-4: any unclaimed inbox row (human or otherwise) makes the goal round yield. */
function hasPendingInboxRows(sessionID: SessionID, agentID: string): boolean {
  return Database.use((db) =>
    db
      .select({ id: InboxTable.id })
      .from(InboxTable)
      .where(
        and(
          eq(InboxTable.receiver_session_id, sessionID),
          eq(InboxTable.receiver_actor_id, agentID),
          isNull(InboxTable.claimed_at),
        ),
      )
      .limit(1)
      .all()
      .length > 0,
  )
}

/**
 * Production checkpoint layer. Requires the Goal service (P2+.2) and the
 * Inbox service (T5). Never fails: a rejected receiver (e.g. session torn
 * down mid-checkpoint) just means no injection this round.
 */
export const productionGoalCheckpointLayer = Layer.effect(
  GoalCheckpoint,
  Effect.gen(function* () {
    const goal = yield* GoalService
    const inbox = yield* InboxService

    return GoalCheckpoint.of((input: CheckpointInput) =>
      Effect.gen(function* () {
        const row = yield* goal.get(input.sessionID, input.agentID)
        if (!row) return false
        if (row.blocked_code !== null) return false // blocked (judge-failed etc.) — manual resume only
        if (row.armed !== 1) return false // crash-disarmed or never armed — §4.8-8

        // §4.8-5 round-limit: budget exhausted → stop continuing, keep active,
        // surface the code so goal list / lastVerdict can render the blocker.
        if (row.rounds_started >= row.max_goal_rounds) {
          const blocked = yield* goal.block(row.id, "round-limit")
          if (blocked) {
            log.warn("goal round budget exhausted — blocking auto-continuation", {
              goalID: row.id,
              rounds: row.rounds_started,
              max: row.max_goal_rounds,
            })
          }
          return false
        }

        // §4.8-4 人类让行: pending inbox rows are drained by the next turn
        // first; the checkpoint re-reserves at the following idle point.
        if (hasPendingInboxRows(input.sessionID, input.agentID)) return false

        // §4.8-2 reservation + revision recheck in one conditional UPDATE:
        // stale revision / disarmed / completed / raced budget → null, no
        // round consumed.
        const rounds = yield* goal.reserveRound(row.id, row.revision, row.max_goal_rounds)
        if (rounds === null) return false

        const injected = yield* inbox
          .send({
            receiverSessionID: input.sessionID,
            receiverActorID: input.agentID,
            senderActorID: "harness",
            type: "goal_round", // §4.8-10 synthetic marker
            target: "next-turn",
            content: renderGoalRoundPrompt(row.description, rounds, row.max_goal_rounds),
          })
          .pipe(
            Effect.map(() => true),
            Effect.catchTag("InboxReceiverNotFound", () => Effect.succeed(false)),
          )
        if (injected) {
          log.info("goal round injected", {
            goalID: row.id,
            round: rounds,
            max: row.max_goal_rounds,
          })
        }
        return injected
      }),
    )
  }),
)

/** The checkpoint service's implementation signature. */
export type CheckpointFn = (input: CheckpointInput) => Effect.Effect<boolean>

/** Convenience for callers that already resolved the optional service. */
export const runIfProvided = (
  service: Option.Option<CheckpointFn>,
  input: CheckpointInput,
): Effect.Effect<boolean> =>
  Option.match(service, {
    onNone: () => Effect.succeed(false),
    onSome: (checkpoint) => checkpoint(input),
  })

/**
 * Self-contained default layer (same pattern as schedule.ts:187): brings its
 * own Goal + Inbox backing chains so any composition merging it stays valid.
 * The Goal service is a stateless DB wrapper, so a second instance beside the
 * app-runtime one is harmless.
 */
export const defaultLayer = productionGoalCheckpointLayer.pipe(
  Layer.provide(inboxDefaultLayer),
  Layer.provide(goalDefaultLayer),
)