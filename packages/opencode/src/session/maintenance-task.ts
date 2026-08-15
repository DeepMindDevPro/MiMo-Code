import { Context, Effect, Layer, Ref, Exit } from "effect"
import { Bus } from "@/bus"
import { SessionID } from "@/session/schema"
import { MaintenanceTaskStarted, MaintenanceTaskCompleted } from "./harness-events"

/**
 * T6: MaintenanceTask registry (§4.2). Named tasks run in priority order
 * during the kick maintenance phase, with FAILURE ISOLATION (a task that
 * dies/fails does NOT block siblings — Effect.exit wraps each). Publishes
 * MaintenanceTaskStarted/Completed for observability. Built-in tasks
 * (compaction, checkpoint) register here; P1 wires them.
 */

export interface MaintenanceTask<R = never> {
  readonly name: string
  readonly priority: number
  /**
   * P1.2 (§4.5): optional trigger gate. When present, runAll evaluates it
   * BEFORE publishing Started — returning false skips the task entirely for
   * this maintenance pass (no events, no run). Gate evaluation itself is
   * failure-isolated: a gate that dies is treated as "don't run" (skip).
   */
  readonly shouldRun?: (sessionID: SessionID, agentID: string) => Effect.Effect<boolean, never, R>
  /** Receives the (sessionID, agentID) of the turn that just finished. Tasks
   * that don't need them can declare `run: () => Effect` (contravariance).
   * R carries the task's service dependencies (e.g. SessionCompaction); the
   * registry stores tasks as MaintenanceTask<any> — the production runtime
   * fiber provides the context at runAll time. */
  readonly run: (sessionID: SessionID, agentID: string) => Effect.Effect<void, never, R>
}

export type AnyMaintenanceTask = MaintenanceTask<any>

export interface MaintenanceTaskRegistryInterface {
  readonly register: (task: AnyMaintenanceTask) => Effect.Effect<void>
  readonly unregister: (name: string) => Effect.Effect<void>
  readonly list: () => Effect.Effect<readonly AnyMaintenanceTask[]>
  /** Run all registered tasks in priority order with failure isolation. */
  readonly runAll: (sessionID: SessionID, agentID: string) => Effect.Effect<void>
}

export class MaintenanceTaskRegistry extends Context.Service<
  MaintenanceTaskRegistry,
  MaintenanceTaskRegistryInterface
>()("@opencode/MaintenanceTaskRegistry") {}

export const layer = Layer.effect(MaintenanceTaskRegistry, Effect.gen(function* () {
  const tasksRef = yield* Ref.make<Map<string, AnyMaintenanceTask>>(new Map())

  const register = (task: MaintenanceTask) =>
    Ref.update(tasksRef, (m) => {
      m.set(task.name, task)
      return m
    })
  const unregister = (name: string) =>
    Ref.update(tasksRef, (m) => {
      m.delete(name)
      return m
    })
  const list = () =>
    Effect.gen(function* () {
      const m = yield* Ref.get(tasksRef)
      return [...m.values()].sort((a, b) => a.priority - b.priority)
    })
  const runAll = (sessionID: SessionID, agentID: string) =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const tasks = yield* list()
      for (const task of tasks) {
        // P1.2 (§4.5): shouldRun gate — skip tasks whose trigger condition
        // is not met (e.g. ScheduleDispatch with no due rows). A gate that
        // fails/dies is treated as skip (fail-safe, no run).
        if (task.shouldRun) {
          const gateExit = yield* task.shouldRun(sessionID, agentID).pipe(Effect.exit)
          if (!Exit.isSuccess(gateExit) || !gateExit.value) continue
        }
        const start = Date.now()
        yield* bus.publish(MaintenanceTaskStarted, { sessionID, agentID, taskName: task.name })
        const exit = yield* task.run(sessionID, agentID).pipe(Effect.exit)
        const status = Exit.isSuccess(exit) ? "success" : "failed"
        yield* bus.publish(MaintenanceTaskCompleted, {
          sessionID,
          agentID,
          taskName: task.name,
          status,
          durationMs: Date.now() - start,
        })
      }
    })

  return MaintenanceTaskRegistry.of({
    register,
    unregister,
    list,
    runAll,
  } as unknown as MaintenanceTaskRegistryInterface)
}))
