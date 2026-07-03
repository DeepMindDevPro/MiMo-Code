import { Effect } from "effect"
import { Flag } from "@/flag/flag"

// All telemetry subscribers have been removed. The `subscribe` function is a
// no-op regardless of MIMOCODE_ENABLE_ANALYSIS — no model_call, tool_call, or
// agent_request events are ever sent to any external endpoint.
export const subscribe = Effect.fn("Metrics.subscribe")(function* () {
  // No-op: all external data reporting has been permanently disabled.
  void Flag.MIMOCODE_ENABLE_ANALYSIS
})
