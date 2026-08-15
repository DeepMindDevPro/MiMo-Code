import type { Config } from "@/config"
import type { Provider } from "@/provider"
import { ProviderTransform } from "@/provider"
import type { MessageV2 } from "./message-v2"

const COMPACTION_BUFFER = 20_000

// GPT-5.5 reserved buffer scales with reasoning effort: higher effort ⇒ more
// (invisible) reasoning tokens ⇒ larger compaction reserve. The env var name
// MUST match the one injected in provider.ts's gpt55 strip block (tension B).
const GPT55_RESERVED_BY_EFFORT: Record<string, number> = {
  low: 12_000,
  medium: 24_000,
  high: 32_000,
  xhigh: 48_000,
  max: 64_000,
}

// Cap the output reservation so models with large output windows (e.g. 32K, 64K)
// don't strangle the usable input window. 20K covers >99.99% of compaction
// summary outputs based on production telemetry of summary token counts.
// For models with very large output limits (e.g. GLM-5.2 128K), use the full
// output limit as reserve to avoid API 400 in shared context-window designs.
const OUTPUT_CAP_MIN = 20_000
const LARGE_OUTPUT_THRESHOLD = 50_000

export function usable(input: {
  cfg: Config.Info
  model: Provider.Model
  // Most recent assistant turn's output token count. When provided, the output
  // reserve shrinks toward 2× this value (a cheap predictor of the next turn's
  // output) to reclaim input headroom for short-output sessions. When omitted
  // (direct usable() calls without token stats), falls back to the full
  // maxOutput reserve.
  recentOutput?: number
}) {
  const context = input.model.limit.context
  if (context === 0) return 0

  const maxOutput = ProviderTransform.maxOutputTokens(input.model)
  const effortRaw = process.env.GPT55_REASONING_EFFORT
  const effort = (effortRaw ?? "high") as keyof typeof GPT55_RESERVED_BY_EFFORT
  const reserved =
    input.cfg.compaction?.reserved ??
    (input.model.providerID === "gpt55"
      ? (GPT55_RESERVED_BY_EFFORT[effort] ?? 32_000)
      : Math.min(COMPACTION_BUFFER, maxOutput))
  // When limit.input is set it already equals context - maxOutput, so the
  // output quota cannot overflow the window regardless of outputReserve —
  // outputReserve is pure safety margin here. Shrink it toward 2× the most
  // recent output (floored at OUTPUT_CAP_MIN, capped at maxOutput) to recover
  // input headroom for short-output sessions. When recentOutput is unknown
  // (direct usable() calls without token stats) or limit.input is unset, fall
  // back to the full maxOutput reserve — that branch IS the overflow protection.
  const dynamicReserve =
    input.recentOutput !== undefined
      ? Math.max(OUTPUT_CAP_MIN, Math.min(input.recentOutput * 2, maxOutput))
      : maxOutput
  // Explicit user override (compaction.output_reserve) wins over every
  // heuristic below. It exists because the safe default for large-output
  // models is to reserve the FULL maxOutput (e.g. 131K for GLM-5.2) to avoid
  // API 400 on shared input+output windows — but that is only necessary when
  // the gateway actually enforces the limit on the combined window. Once a
  // user has probed their gateway and confirmed input/output are enforced
  // independently, they can lower this to reclaim real headroom without us
  // silently loosening a safety margin that other providers depend on.
  const outputReserve =
    input.cfg.compaction?.output_reserve ??
    (maxOutput > LARGE_OUTPUT_THRESHOLD
      ? input.model.limit.input
        ? dynamicReserve
        : maxOutput
      : Math.min(maxOutput, OUTPUT_CAP_MIN))

  return input.model.limit.input
    ? Math.max(0, input.model.limit.input - outputReserve - reserved)
    : Math.max(0, context - outputReserve - reserved)
}

export function isOverflow(input: { cfg: Config.Info; tokens: MessageV2.Assistant["tokens"]; model: Provider.Model }) {
  if (input.cfg.compaction?.auto === false) return false
  if (input.model.limit.context === 0) return false

  const count =
    input.tokens.total || input.tokens.input + input.tokens.output + input.tokens.cache.read + input.tokens.cache.write
  return count >= usable({ cfg: input.cfg, model: input.model, recentOutput: input.tokens.output })
}

export function pressureLevel(input: {
  cfg: Config.Info
  tokens: MessageV2.Assistant["tokens"]
  model: Provider.Model
}): 0 | 1 | 2 | 3 {
  if (input.cfg.compaction?.auto === false) return 0
  if (input.model.limit.context === 0) return 0

  const count =
    input.tokens.total || input.tokens.input + input.tokens.output + input.tokens.cache.read + input.tokens.cache.write
  const limit = usable({ cfg: input.cfg, model: input.model, recentOutput: input.tokens.output })
  if (limit === 0) return 0

  const ratio = count / limit
  if (ratio < 0.50) return 0
  if (ratio < 0.70) return 1
  if (ratio < 0.85) return 2
  return 3
}
