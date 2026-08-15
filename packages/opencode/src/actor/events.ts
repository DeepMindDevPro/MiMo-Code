import { BusEvent } from "@/bus/bus-event"
import { SessionID } from "@/session/schema"
import { ActorStatus, ActorOutcome, SpawnMode } from "./schema"
import z from "zod"
import type { CoordinationViolation } from "./coordinator-validator"

export const ActorRegistered = BusEvent.define(
  "actor.registered",
  z.object({
    sessionID: SessionID.zod,
    actorID: z.string(),
    mode: SpawnMode,
    parentActorID: z.string().optional(),
    description: z.string(),
    agent: z.string(),
    background: z.boolean(),
  }),
)

export const ActorStatusChanged = BusEvent.define(
  "actor.status",
  z.object({
    sessionID: SessionID.zod,
    actorID: z.string(),
    status: ActorStatus,
    lastOutcome: ActorOutcome.optional(),
    turnCount: z.number(),
    lastTurnTime: z.number(),
    error: z.string().optional(),
  }),
)

export const ActorStuck = BusEvent.define(
  "actor.stuck",
  z.object({
    sessionID: SessionID.zod,
    actorID: z.string(),
    description: z.string(),
    lastTurnTime: z.number(),
    stuckDuration: z.number(),
  }),
)

export const WriterCachePerf = BusEvent.define(
  "writer.cache_perf",
  z.object({
    sessionID: SessionID.zod,
    writerActorID: z.string(),
    status: z.enum(["completed", "failed"]),
    total_input_tokens: z.number(),
    cache_read_tokens: z.number(),
    cache_write_tokens: z.number(),
    cache_hit_rate: z.number(),
    num_llm_calls: z.number(),
  }),
)

export const InboxArrived = BusEvent.define(
  "inbox.arrived",
  z.object({
    receiverSessionID: SessionID.zod,
    receiverActorID: z.string(),
    senderSessionID: SessionID.zod.optional(),
    senderActorID: z.string().optional(),
    inboxID: z.string(),
    type: z.string(),
  }),
)

export const InboxClaimed = BusEvent.define(
  "inbox.claimed",
  z.object({
    receiverSessionID: SessionID.zod,
    receiverActorID: z.string(),
    target: z.enum(["next-turn", "next-step"]),
    count: z.number(),
    inboxIDs: z.array(z.string()),
  }),
)

export const InboxDiscarded = BusEvent.define(
  "inbox.discarded",
  z.object({
    receiverSessionID: SessionID.zod,
    receiverActorID: z.string(),
    inboxIDs: z.array(z.string()),
    reason: z.enum(["removed", "cleared"]),
  }),
)

const CoordinationViolationSchema = z.object({
  type: z.enum(["serial_instead_of_parallel", "no_spawn_after_replan", "synthesize_missing", "status_not_checked"]),
  message: z.string(),
  timestamp: z.number(),
  severity: z.enum(["warning", "error"]),
  suggested_fix: z.string().optional(),
})

const CoordinationMetricsSchema = z.object({
  session_id: SessionID.zod,
  coordinator_actor_id: z.string(),
  spawn_count: z.number(),
  parallel_spawns: z.number(),
  serial_spawns: z.number(),
  average_spawn_interval_ms: z.number(),
  violations: z.array(CoordinationViolationSchema),
  quality_score: z.number(),
  started_at: z.number(),
  completed_at: z.number().optional(),
  is_parallel: z.boolean(),
  was_replanned: z.boolean(),
})

export const CoordinatorReportGenerated = BusEvent.define(
  "coordinator.report_generated",
  z.object({
    sessionID: SessionID.zod,
    coordinatorActorID: z.string(),
    isValidCoordination: z.boolean(),
    isParallel: z.boolean(),
    metrics: CoordinationMetricsSchema,
    violations: z.array(CoordinationViolationSchema),
    qualityScore: z.number(),
    recommendations: z.array(z.string()),
  }),
)
