import { Effect } from "effect"
import { SessionID } from "@/session/schema"
import { MaintenanceTaskRegistry, type MaintenanceTask } from "./maintenance-task"
import { Service as ScheduleService } from "@/schedule/schedule"
import { Service as SessionCompaction } from "@/session/compaction"
import { Service as SessionCheckpoint } from "@/session/checkpoint"
import { Log } from "@/util"

const log = Log.create({ service: "maintenance.builtin" })

/**
 * P1.2 (§4.5): built-in maintenance tasks registered into the
 * MaintenanceTaskRegistry at production startup. Each carries a shouldRun
 * gate where a cheap trigger condition exists, so idle passes skip DB writes
 * and event noise entirely.
 *
 * | Task            | Gate                              | Run                              |
 * |-----------------|-----------------------------------|----------------------------------|
 * | compaction      | (internal — prune no-ops when     | SessionCompaction.prune           |
 * |                 |  cfg.compaction.prune is off)     | (context-space recovery)          |
 * | checkpoint      | a writer fiber is in flight       | waitForWriter (settle, don't race)|
 * | schedule-dispatch| a scheduled row is due           | Schedule.dispatchDue              |
 *
 * The registry itself (priority order + failure isolation + events) lives in
 * maintenance-task.ts; this module only registers the built-ins.
 */

/** Context-space recovery: prune old tool-call outputs for this actor.
 * prune() no-ops when cfg.compaction.prune is disabled, so no gate needed. */
const compactionTask: MaintenanceTask<SessionCompaction> = {
  name: "compaction",
  priority: 10,
  run: (sessionID: SessionID, agentID: string) =>
    Effect.gen(function* () {
      const compaction = yield* SessionCompaction
      yield* compaction.prune({ sessionID, agentID })
    }),
}

/** Checkpoint settle: if a checkpoint writer fiber is still running for this
 * session, wait for it so maintenance doesn't race (or idle) mid-write. */
const checkpointTask: MaintenanceTask<SessionCheckpoint> = {
  name: "checkpoint",
  priority: 20,
  shouldRun: (sessionID: SessionID) =>
    Effect.gen(function* () {
      const checkpoint = yield* SessionCheckpoint
      return yield* checkpoint.isWriterRunning(sessionID)
    }),
  run: (sessionID: SessionID) =>
    Effect.gen(function* () {
      const checkpoint = yield* SessionCheckpoint
      yield* checkpoint.waitForWriter(sessionID)
    }),
}

/** ScheduleDispatch (§4.7): dispatch due schedule rows into the inbox.
 * shouldRun = at least one due row — the common idle case costs one indexed
 * SELECT and skips the task (and its events) entirely. */
const scheduleDispatchTask: MaintenanceTask<ScheduleService> = {
  name: "schedule-dispatch",
  priority: 30,
  shouldRun: () =>
    Effect.gen(function* () {
      const schedule = yield* ScheduleService
      return yield* schedule.hasDue()
    }),
  run: () =>
    Effect.gen(function* () {
      const schedule = yield* ScheduleService
      const dispatched = yield* schedule.dispatchDue()
      if (dispatched > 0) {
        log.info("schedule-dispatch dispatched due reminders", { dispatched })
      }
    }),
}

/**
 * Registers the built-in maintenance tasks. Idempotent per name (the registry
 * keys by name, so re-registration overwrites instead of duplicating).
 */
export const registerBuiltinMaintenanceTasks: Effect.Effect<
  void,
  never,
  MaintenanceTaskRegistry | ScheduleService | SessionCompaction | SessionCheckpoint
> = Effect.gen(function* () {
  const registry = yield* MaintenanceTaskRegistry
  for (const task of [compactionTask, checkpointTask, scheduleDispatchTask]) {
    yield* registry.register(task)
    log.info("registered builtin maintenance task", { name: task.name, priority: task.priority })
  }
})