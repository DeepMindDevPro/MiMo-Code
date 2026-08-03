import type { LanguageModelV3FinishReason } from "@ai-sdk/provider"

/**
 * Maps OpenAI-compatible finish reasons to the unified LanguageModelV3FinishReason format.
 *
 * GLM-5.2 and other proxies may return non-standard finish reasons. This function
 * handles common variants and maps unknown values to "stop" to avoid triggering
 * "other" → "empty output" error chain in classify.ts.
 */
export function mapOpenAICompatibleFinishReason(
  finishReason: string | null | undefined,
): LanguageModelV3FinishReason["unified"] {
  if (finishReason == null) {
    return "stop"
  }

  const normalized = finishReason.toLowerCase()

  // Handle common standard cases
  switch (normalized) {
    case "stop":
      return "stop"
    case "length":
      return "length"
    case "content_filter":
      return "content-filter"
    case "contentfilter": // variant
      return "content-filter"
    case "function_call":
    case "tool_calls":
    case "toolcalls": // variant
      return "tool-calls"
    // GLM-5.2 and other proxies may return these non-standard variants
    case "normal_stop":
    case "normalstop":
    case "completed":
    case "finish":
    case "done":
    case "end_turn":
    case "endturn":
    case "eos":
    case "":
      return "stop"
    // Model-output-length related
    case "max_tokens":
    case "maxtokens":
    case "token_limit":
    case "tokenlimit":
      return "length"
    default:
      // For any other unknown finish reason, return "stop" to allow the classifier
      // to make the final decision based on actual content, rather than immediately
      // triggering the "other" → "empty output" error path.
      return "stop"
  }
}
