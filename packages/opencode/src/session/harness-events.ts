import { BusEvent } from "@/bus/bus-event"
import { SessionID } from "@/session/schema"
import z from "zod"

/**
 * T3: Harness BusEvents (§4.1). Five typed events following the
 * `actor/events.ts` pattern (`BusEvent.define` + `z.object` + `SessionID.zod`).
 *
 * - ExternalTrigger        — webhook/external sources → Bus → HarnessLoop wake
 * - HarnessPhaseChanged    — phase transitions (TUI subscribes for status)
 * - WakeLatched            — wake latched while running/maintenance/dead
 * - MaintenanceTaskStarted/Completed — maintenance tracking
 */

const phase = z.enum(["idle", "running", "maintenance", "dead"])

export const ExternalTrigger = BusEvent.define(
  "harness.external_trigger",
  z.object({
    triggerType: z.enum([
      "git_push",
      "ci_failure",
      "pr_create",
      "pr_review",
      "schedule",
      "manual",
    ]),
    sessionID: SessionID.zod.optional(),
    repository: z.string().optional(),
    branch: z.string().optional(),
    commitSha: z.string().optional(),
    pullRequest: z.number().optional(),
    title: z.string().optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    receivedAt: z.number(),
  }),
)

export const HarnessPhaseChanged = BusEvent.define(
  "harness.phase_changed",
  z.object({
    sessionID: SessionID.zod,
    agentID: z.string(),
    phase,
    previousPhase: phase.optional(),
    at: z.number(),
    source: z.string().optional(),
  }),
)

export const WakeLatched = BusEvent.define(
  "harness.wake_latched",
  z.object({
    sessionID: SessionID.zod,
    agentID: z.string(),
    source: z.string(),
  }),
)

export const MaintenanceTaskStarted = BusEvent.define(
  "harness.maintenance_task_started",
  z.object({
    sessionID: SessionID.zod,
    agentID: z.string(),
    taskName: z.string(),
  }),
)

export const MaintenanceTaskCompleted = BusEvent.define(
  "harness.maintenance_task_completed",
  z.object({
    sessionID: SessionID.zod,
    agentID: z.string(),
    taskName: z.string(),
    status: z.enum(["success", "failed"]),
    durationMs: z.number().optional(),
  }),
)
