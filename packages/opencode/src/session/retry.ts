import type { NamedError } from "@mimo-ai/shared/util/error"
import { Cause, Clock, Duration, Effect, Schedule } from "effect"
import { MessageV2 } from "./message-v2"
import { iife } from "@/util/iife"

export type Err = ReturnType<NamedError["toObject"]>

// This exported message is shared with the TUI upsell detector. Matching on a
// literal error string kind of sucks, but it is the simplest for now.
export const GO_UPSELL_MESSAGE = "Free usage exceeded, subscribe to Go https://opencode.ai/go"

// Shared with the TUI: does this retry status message indicate a rate-limit /
// queue ("too many requests" / HTTP 429) condition? retryable() normalizes
// every 429 variant into a message containing one of these substrings.
export function isRateLimitMessage(message: string): boolean {
  const lower = message.toLowerCase()
  return (
    lower.includes("too many requests") ||
    lower.includes("rate limit") ||
    lower.includes("rate increased too quickly")
  )
}

/**
 * True when an APIError indicates a rate-limit / quota condition (HTTP 429 or
 * a quota-style message). Used by delay() to enforce RATE_LIMIT_MIN_DELAY so
// per-minute token quotas (TPM) are not re-burned by 2s-spaced retries.
 *
 * The JD-Cloud GLM gateway signals TPM exhaustion with HTTP 429 and a body
 * like {"error":{"cause":"tokens limit for minute","code":429,"message":"访问限制"}},
 * so detection keys on statusCode and the quota phrases, not just the
 * isRateLimitMessage English strings.
 */
export function isRateLimitError(error?: MessageV2.APIError): boolean {
  if (!error) return false
  if (error.data.statusCode === 429) return true
  const msg = typeof error.data.message === "string" ? error.data.message : ""
  if (isRateLimitMessage(msg)) return true
  const lower = msg.toLowerCase()
  return lower.includes("tokens limit") || lower.includes("quota") || lower.includes("访问限制")
}

/**
 * Rate-limit detection for RAW unknown errors (before they are normalized
 * into MessageV2.APIError). Same detection logic as isRateLimitError, but
 * inspects the shapes the AI SDK / fetch layer actually throw: APICallError
 * carries .statusCode, some providers nest it under .status / .response.status,
 * and the JD-Cloud gateway's TPM message may appear in .message or in the
 * serialized .responseBody.
 */
export function isRateLimitUnknown(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const status =
    (error as { status?: number }).status ??
    (error as { statusCode?: number }).statusCode ??
    (error as { response?: { status?: number } }).response?.status
  if (status === 429) return true
  const msg = `${error.message} ${typeof (error as { responseBody?: unknown }).responseBody === "string" ? ((error as { responseBody?: unknown }).responseBody as string) : ""}`
  return isRateLimitMessage(msg) || /tokens limit|quota|访问限制/.test(msg.toLowerCase())
}

export const RETRY_INITIAL_DELAY = 2000
export const RETRY_BACKOFF_FACTOR = 2
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000 // 30 seconds
export const RETRY_MAX_DELAY = 2_147_483_647 // max 32-bit signed integer for setTimeout
const RETRY_MAX_DELAY_RETRY_AFTER = 120_000 // 2 minutes — reasonable cap for retry-after headers

// Rate-limit backoff floor. Measured: the JD-Cloud GLM gateway returns HTTP 429
// with cause "tokens limit for minute" (a per-minute TOKEN budget, TPM). With
// the default 2s exponential backoff, every retry lands in the SAME minute,
// fails again, and re-burns the full context in tokens — a self-reinforcing
// loop that exhausts retries while burning quota. Since TPM windows reset on
// the minute, the first retry must wait ~a full minute to have any chance.
export const RATE_LIMIT_MIN_DELAY = 60_000 // 1 minute — per-minute quota windows

/**
 * Maximum retry attempts at the processor level (SessionRetry.policy).
 *
 * Combined with LLM layer (3 retries) and HTTP layer (3 retries),
 * the total maximum wait time is approximately 12 minutes.
 * Global stream timeout (15 minutes) provides ultimate upper bound.
 *
 * Reduced from 10 to 3 to avoid excessive total retry time.
 * Sessions that hit this cap will surface the error and stop cleanly
 * — the user can retry manually or start a new session.
 */
export const MAX_PROCESSOR_RETRIES = 3

const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNABORTED",
  "ESOCKTIMEDOUT",
])
const SSE_TIMEOUT_MESSAGE = "SSE read timed out"
const RETRYABLE_HTTP_STATUS = new Set([429, 500, 502, 503, 504, 529])

// Provider layer (shared/retry.ts) uses these patterns for retry decision.
// Must be kept in sync with shared/retry.ts TRANSIENT_MESSAGES to prevent
// Provider retrying but Processor not retrying (→ session dies).
const TRANSIENT_MESSAGE_PATTERNS = [
  "load failed",
  "network connection was lost",
  "network request failed",
  "failed to fetch",
  "econnreset",
  "econnrefused",
  "etimedout",
  "socket hang up",
]

/**
 * Single source of truth for "is this transient and retryable?".
 *
 * Used by:
 * - `retryable()` below (processor-level Effect.retry policy via SessionRetry.policy)
 * - `isTransientCapacityError()` in llm.ts (LLM-internal retry around streamText)
 *
 * Both call sites previously had divergent logic — this hung sessions on
 * SSE timeouts that one path retried but the other dropped. See Spec ③.
 */
export function isRetryableTransientError(error: unknown): boolean {
  if (!(error instanceof Error)) return false

  if (error.name === "AbortError") return false

  const msg = error.message.toLowerCase()
  const code = (error as { code?: string }).code

  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) return true

  if (error.name === "TimeoutError") return true

  if (error.message === "The operation timed out") return true

  if (error.message === SSE_TIMEOUT_MESSAGE) return true

  if (TRANSIENT_MESSAGE_PATTERNS.some((p) => msg.includes(p))) return true

  // empty-sse-stream is now retryable at Session layer too.
  // Provider-layer retries with degraded max_tokens already ran,
  // but network issues may persist. Retry at Session layer with
  // exponential backoff gives upstream more time to recover.
  if (
    msg.includes("empty-sse-stream") ||
    msg.includes("upstream 200 with 0 sse") ||
    msg.includes("peek failed") ||
    msg.includes("sse stream empty")
  ) {
    return true
  }

  const status =
    (error as { status?: number }).status ??
    (error as { statusCode?: number }).statusCode ??
    (error as { response?: { status?: number } }).response?.status

  if (typeof status === "number" && RETRYABLE_HTTP_STATUS.has(status)) return true

  return false
}

/**
 * Create a synthetic Error-like object from an Err (toObject result)
 * or a raw Error object.
 *
 * This allows isRetryableTransientError() to work with the Err type
 * without requiring an actual Error instance. It also handles the
 * legacy case where retryable() receives a raw Error object.
 */
function createSyntheticError(error: Err | unknown): Error {
  // Handle raw Error objects (legacy path from tests)
  if (error instanceof Error) {
    const err = new Error(error.message)
    err.name = error.name
    const code = (error as { code?: string }).code
    const status = (error as { status?: number }).status
    const statusCode = (error as { statusCode?: number }).statusCode
    if (code) Object.defineProperty(err, "code", { value: code, enumerable: true })
    if (status) Object.defineProperty(err, "status", { value: status, enumerable: true })
    if (statusCode) Object.defineProperty(err, "statusCode", { value: statusCode, enumerable: true })
    return err
  }

  // Handle Err type (toObject result from NamedError)
  const errObj = error as Err
  const msg = typeof errObj.data?.message === "string" ? errObj.data.message : errObj.name ?? ""
  const err = new Error(msg)
  err.name = errObj.name

  if (typeof errObj.data?.code === "string") {
    Object.defineProperty(err, "code", { value: errObj.data.code, enumerable: true })
  }

  const statusCode = errObj.data?.statusCode
  if (typeof statusCode === "number") {
    Object.defineProperty(err, "status", { value: statusCode, enumerable: true })
    Object.defineProperty(err, "statusCode", { value: statusCode, enumerable: true })
  }

  return err
}

function cap(ms: number, max = RETRY_MAX_DELAY) {
  return Math.min(ms, max)
}

/**
 * Apply ±10% random jitter to a backoff delay.
 *
 * Inspired by Codex's `backoff()` in util.rs (0.9..1.1 random_range).
 * Prevents thundering-herd when multiple subagents retry simultaneously
 * against the same upstream proxy — without jitter, all retries hit at
 * exactly the same intervals, amplifying load spikes.
 */
function withJitter(ms: number): number {
  const jitter = 0.9 + Math.random() * 0.2 // 0.9..1.1
  return Math.floor(ms * jitter)
}

export function delay(attempt: number, error?: MessageV2.APIError) {
  // Rate-limit (HTTP 429 / quota) errors get a per-minute backoff floor.
  // Measured on the JD-Cloud GLM gateway: 429 means the per-minute token
  // budget is exhausted. Standard 2s exponential backoff lands every retry in
  // the SAME minute, fails again, and re-burns the entire context in tokens —
  // a self-reinforcing loop that exhausts all retries while the quota never
  // recovers. TPM windows reset on the minute, so the first retry must wait
  // ~a full minute. Honor an explicit retry-after header first (it is the
  // server telling us exactly when to return), otherwise floor at
  // RATE_LIMIT_MIN_DELAY so each attempt lands in a fresh minute window.
  const rateLimited = isRateLimitError(error)
  if (error && rateLimited) {
    const headers = error.data.responseHeaders
    if (headers) {
      const retryAfterMs = headers["retry-after-ms"]
      if (retryAfterMs) {
        const parsedMs = Number.parseFloat(retryAfterMs)
        if (!Number.isNaN(parsedMs)) {
          return cap(Math.max(parsedMs, RATE_LIMIT_MIN_DELAY), RETRY_MAX_DELAY_RETRY_AFTER)
        }
      }

      const retryAfter = headers["retry-after"]
      if (retryAfter) {
        const parsedSeconds = Number.parseFloat(retryAfter)
        if (!Number.isNaN(parsedSeconds)) {
          return cap(Math.max(Math.ceil(parsedSeconds * 1000), RATE_LIMIT_MIN_DELAY), RETRY_MAX_DELAY_RETRY_AFTER)
        }
        const parsed = Date.parse(retryAfter) - Date.now()
        if (!Number.isNaN(parsed) && parsed > 0) {
          return cap(Math.max(Math.ceil(parsed), RATE_LIMIT_MIN_DELAY), RETRY_MAX_DELAY_RETRY_AFTER)
        }
      }
    }

    // No usable retry-after: exponential backoff, but floored at one minute so
    // the retry escapes the exhausted TPM window. Cap at 2 minutes (the
    // retry-after cap) rather than the 30s no-header cap, because a quota
    // window genuinely needs more than 30s to refill.
    const base = Math.min(
      Math.max(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RATE_LIMIT_MIN_DELAY),
      RETRY_MAX_DELAY_RETRY_AFTER,
    )
    return cap(withJitter(base), RETRY_MAX_DELAY_RETRY_AFTER)
  }

  if (error) {
    const headers = error.data.responseHeaders
    if (headers) {
      const retryAfterMs = headers["retry-after-ms"]
      if (retryAfterMs) {
        const parsedMs = Number.parseFloat(retryAfterMs)
        if (!Number.isNaN(parsedMs)) {
          return cap(parsedMs, RETRY_MAX_DELAY_RETRY_AFTER)
        }
      }

      const retryAfter = headers["retry-after"]
      if (retryAfter) {
        const parsedSeconds = Number.parseFloat(retryAfter)
        if (!Number.isNaN(parsedSeconds)) {
          return cap(Math.ceil(parsedSeconds * 1000), RETRY_MAX_DELAY_RETRY_AFTER)
        }
        const parsed = Date.parse(retryAfter) - Date.now()
        if (!Number.isNaN(parsed) && parsed > 0) {
          return cap(Math.ceil(parsed), RETRY_MAX_DELAY_RETRY_AFTER)
        }
      }

      // No retry-after header present — fall through to exponential backoff.
      // IMPORTANT: apply the same 30s cap as the no-headers path below.
      // Without this cap, attempt #9 yields 2000 * 2^8 = 512000ms (8.5 min),
      // which is far too long for a transient 5xx error without an explicit
      // retry-after directive from the server.
      // Note: cap BEFORE jitter to ensure final value stays within bounds.
      const base = Math.min(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RETRY_MAX_DELAY_NO_HEADERS)
      return cap(withJitter(base), RETRY_MAX_DELAY_NO_HEADERS)
    }
  }

  const base = Math.min(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RETRY_MAX_DELAY_NO_HEADERS)
  return cap(withJitter(base), RETRY_MAX_DELAY_NO_HEADERS)
}

export function retryable(error: Err) {
  // context overflow errors should not be retried
  if (MessageV2.ContextOverflowError.isInstance(error)) return undefined

  // Build a synthetic Error-like object from the Err type so that
  // isRetryableTransientError() can inspect it. The Err type is
  // ReturnType<NamedError["toObject"]> — a plain object, not an Error.
  // Without this conversion, isRetryableTransientError() would always
  // return false because it checks `error instanceof Error`.
  const syntheticError = createSyntheticError(error)

  if (isRetryableTransientError(syntheticError)) {
    const msg = typeof error.data?.message === "string" ? error.data.message : error.data?.toString()
    return msg || "Transient network error"
  }

  // Check for rate limit patterns FIRST (before APIError status check).
  // This handles cases where API returns status=200 but message indicates
  // rate limiting (e.g., "rate limit exceeded" or "too many requests").
  const msg = error.data?.message
  if (typeof msg === "string") {
    const lower = msg.toLowerCase()
    if (
      lower.includes("rate increased too quickly") ||
      lower.includes("rate limit") ||
      lower.includes("too many requests")
    ) {
      return msg
    }
  }

  if (MessageV2.APIError.isInstance(error)) {
    const status = error.data.statusCode
    // 5xx errors are transient server failures and should always be retried,
    // even when the provider SDK doesn't explicitly mark them as retryable.
    // 529 (Server Overloaded) is also transient — included in RETRYABLE_HTTP_STATUS.
    if (!error.data.isRetryable && !(status !== undefined && (status >= 500 || status === 529))) return undefined
    if (error.data.responseBody?.includes("FreeUsageLimitError")) return GO_UPSELL_MESSAGE
    return error.data.message.includes("Overloaded") ? "Provider is overloaded" : error.data.message
  }

  const json = iife(() => {
    try {
      if (typeof error.data?.message === "string") {
        return JSON.parse(error.data.message)
      }
    } catch {}
    return undefined
  })
  if (!json || typeof json !== "object") return undefined
  const code = typeof json.code === "string" ? json.code : ""

  if (json.type === "error" && json.error?.type === "too_many_requests") {
    return "Too Many Requests"
  }
  if (code.includes("exhausted") || code.includes("unavailable")) {
    return "Provider is overloaded"
  }
  if (json.type === "error" && typeof json.error?.code === "string" && json.error.code.includes("rate_limit")) {
    return "Rate Limited"
  }
  return undefined
}

export function policy(opts: {
  parse: (error: unknown) => Err
  set: (input: { attempt: number; message: string; next: number }) => Effect.Effect<void>
  maxRetries?: number
}) {
  const max = opts.maxRetries ?? MAX_PROCESSOR_RETRIES
  return Schedule.fromStepWithMetadata(
    Effect.succeed((meta: Schedule.InputMetadata<unknown>) => {
      const error = opts.parse(meta.input)
      const message = retryable(error)
      if (!message) return Cause.done(meta.attempt)
      // Cap total retries to prevent infinite loops under persistent outages.
      // After maxRetries, surface the error via halt() instead of retrying forever.
      if (meta.attempt > max) return Cause.done(meta.attempt)
      return Effect.gen(function* () {
        const wait = delay(meta.attempt, MessageV2.APIError.isInstance(error) ? error : undefined)
        const now = yield* Clock.currentTimeMillis
        yield* opts.set({ attempt: meta.attempt, message, next: now + wait })
        return [meta.attempt, Duration.millis(wait)] as [number, Duration.Duration]
      })
    }),
  )
}

export * as SessionRetry from "./retry"
