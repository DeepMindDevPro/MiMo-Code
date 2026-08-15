import { Effect, Layer, Ref, Clock } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { Session } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import { HarnessLoop, RunLoop, HasPending, HarnessConfigService, layer as harnessLoopLayer } from "@/session/harness-loop"
import { layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import { Database, eq, and, isNull, isNotNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import { GoalTable } from "@/goal/goal.sql"
import { SessionID } from "@/session/schema"

const testConfig = Layer.succeed(HarnessConfigService, {
  circuitBreakerThreshold: 10,
  healthCheckBaseMs: 50,
  healthCheckCapMs: 200,
  wakeSourcesMax: 100,
})

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const base = Layer.mergeAll(
  Session.defaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
  harnessLoopLayer.pipe(Layer.provide(testConfig)),
  Layer.succeed(RunLoop, () => Effect.void),
  Layer.succeed(HasPending, () => Effect.succeed(true)),
  maintenanceTaskLayer,
)

export interface InvariantViolation {
  readonly name: string
  readonly detail: string
  readonly at: number
}

export interface InvariantResult {
  readonly violations: InvariantViolation[]
  readonly checks: number
}

export const SoakInvariants = {
  create: (sessionID: SessionID, agentID: string) =>
    Effect.gen(function* () {
      const violations: InvariantViolation[] = []
      let checks = 0
      let prevRounds = -1

      const checkAll = Effect.gen(function* () {
        checks++
        const now = yield* Clock.currentTimeMillis
        const phase = yield* (yield* HarnessLoop).getPhase(sessionID, agentID)

        if (phase === "running") {
          const entries = yield* Effect.sync(() =>
            Database.use((db) =>
              db
                .select({ id: InboxTable.id, claimed_at: InboxTable.claimed_at })
                .from(InboxTable)
                .where(
                  and(
                    eq(InboxTable.receiver_session_id, sessionID),
                    eq(InboxTable.receiver_actor_id, agentID),
                    isNotNull(InboxTable.claimed_at),
                  ),
                )
                .all(),
            ),
          )
          if (entries.length > 0) {
            violations.push({
              name: "stranded-claimed",
              detail: `${entries.length} rows claimed but not committed during running phase`,
              at: now,
            })
          }
        }

        const roundsRows = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select({ rounds: GoalTable.rounds_started })
              .from(GoalTable)
              .where(eq(GoalTable.session_id, sessionID))
              .all(),
          ),
        )
        for (const r of roundsRows) {
          if (r.rounds < prevRounds) {
            violations.push({
              name: "non-monotonic-rounds",
              detail: `rounds went from ${prevRounds} to ${r.rounds}`,
              at: now,
            })
          }
          prevRounds = r.rounds
        }

        const stranded = yield* Effect.sync(() =>
          Database.use((db) =>
            db
              .select({ id: InboxTable.id, created: InboxTable.created_at })
              .from(InboxTable)
              .where(
                and(
                  eq(InboxTable.receiver_session_id, sessionID),
                  eq(InboxTable.receiver_actor_id, agentID),
                  isNotNull(InboxTable.claimed_at),
                ),
              )
              .all(),
          ),
        )
        const cutoff = Date.now() - 5 * 60 * 1000
        for (const s of stranded) {
          if (s.created < cutoff) {
            violations.push({
              name: "permanent-strand",
              detail: `row ${s.id} claimed for >5min without commit`,
              at: now,
            })
          }
        }
      })

      return {
        check: checkAll,
        result: Effect.sync(() => ({ violations: [...violations], checks })),
      }
    }),
}

export const soakBase = base
