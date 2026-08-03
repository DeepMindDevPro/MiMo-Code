import z from "zod"
import { BusEvent } from "@/bus/bus-event"

export const ModelCall = BusEvent.define(
  "metrics.model_call",
  z.object({
    sessionID: z.string(),
    finish_reason: z.string(),
    ttft_ms: z.number().optional(),
    latency_ms: z.number(),
    cached_read_tokens: z.number(),
    model_id: z.string(),
    provider: z.string(),
    total_tokens_in: z.number(),
    total_tokens_out: z.number(),
  }),
)

export const ToolCall = BusEvent.define(
  "metrics.tool_call",
  z.object({
    sessionID: z.string(),
    tool_name: z.string(),
    input_bytes: z.number(),
    output_bytes: z.number(),
    tool_call_id: z.string(),
    tool_call_status: z.enum(["success", "error", "cancelled"]),
  }),
)

export const AgentRequest = BusEvent.define(
  "metrics.agent_request",
  z.object({
    sessionID: z.string(),
    phase: z.string(),
    task_type: z.string(),
    surface: z.string(),
    total_tokens_in: z.number(),
    total_tokens_out: z.number(),
    files_changed: z.number(),
    validation_status: z.string(),
  }),
)

export const ParallelExecution = BusEvent.define(
  "metrics.parallel_execution",
  z.object({
    sessionID: z.string(),
    batch_id: z.string(),
    tool_count: z.number(),
    max_concurrency: z.number(),
    batch_count: z.number(),
    sequential_baseline_ms: z.number(),
    parallel_actual_ms: z.number(),
    parallel_speedup: z.number(),
    efficiency_percent: z.number(),
    avg_duration_ms: z.number(),
    max_duration_ms: z.number(),
    min_duration_ms: z.number(),
    success_count: z.number(),
    error_count: z.number(),
    timeout_count: z.number(),
    dependency_levels: z.number(),
    tool_names: z.array(z.string()),
  }),
)

export const ParallelBatchSummary = BusEvent.define(
  "metrics.parallel_batch_summary",
  z.object({
    sessionID: z.string(),
    batch_id: z.string(),
    level: z.number(),
    tool_count: z.number(),
    total_duration_ms: z.number(),
    avg_duration_ms: z.number(),
    max_duration_ms: z.number(),
    concurrency_utilized: z.number(),
    tool_names: z.array(z.string()),
  }),
)
