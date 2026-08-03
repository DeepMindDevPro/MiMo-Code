/**
 */
import { describe, test, expect } from "bun:test"
import { SessionRetry } from "../../src/session/retry"
import { MessageV2 } from "../../src/session/message-v2"
import { NamedError } from "@mimo-ai/shared/util/error"

describe("Comprehensive retry edge cases", () => {
  describe("isRetryableTransientError - all error code patterns", () => {
    const NETWORK_CODES = ["ECONNRESET", "EPIPE", "ETIMEDOUT", "ENOTFOUND", "ECONNREFUSED"]
    for (const code of NETWORK_CODES) {
      test(`Error with code "${code}" should be retryable`, () => {
        const error = new Error(`Connection ${code} in stream`)
        ;(error as any).code = code
        expect(SessionRetry.isRetryableTransientError(error)).toBe(true)
      })
    }
  })

  describe("isRetryableTransientError - HTTP status codes", () => {
    const RETRYABLE_STATUS = [429, 500, 502, 503, 504, 529]
    for (const status of RETRYABLE_STATUS) {
      test(`Error with status ${status} should be retryable`, () => {
        const error = new Error(`HTTP ${status}`)
        ;(error as any).status = status
        expect(SessionRetry.isRetryableTransientError(error)).toBe(true)
      })
    }

    const NON_RETRYABLE_STATUS = [400, 401, 403, 404, 422]
    for (const status of NON_RETRYABLE_STATUS) {
      test(`Error with status ${status} should NOT be retryable`, () => {
        const error = new Error(`HTTP ${status}`)
        ;(error as any).status = status
        expect(SessionRetry.isRetryableTransientError(error)).toBe(false)
      })
    }
  })

  describe("isRetryableTransientError - special error names", () => {
    test("TimeoutError name → retryable", () => {
      const error = new Error("Custom timeout")
      error.name = "TimeoutError"
      expect(SessionRetry.isRetryableTransientError(error)).toBe(true)
    })

    test("AbortError name → NOT retryable", () => {
      const error = new Error("User cancelled")
      error.name = "AbortError"
      expect(SessionRetry.isRetryableTransientError(error)).toBe(false)
    })

    test("Other error name → check other conditions", () => {
      const error = new Error("some error")
      error.name = "SomeOtherError"
      expect(SessionRetry.isRetryableTransientError(error)).toBe(false)
    })
  })

  describe("isRetryableTransientError - specific messages", () => {
    const RETRYABLE_MESSAGES = [
      "The operation timed out",
      "SSE read timed out",
      "load failed",
      "network connection was lost",
      "network request failed",
      "failed to fetch",
      "socket hang up",
      "econnreset in connection",
      "econnrefused by server",
      "etimedout waiting for response",
      // empty-sse-stream is now retryable at Session layer (2026-02)
      "empty-sse-stream",
      "empty-sse-stream: upstream 200 with 0 SSE bytes",
      "empty-sse-stream: peek failed",
    ]

    const NON_RETRYABLE_MESSAGES = [
      "File not found",
      "Invalid input format",
      "Authentication failed",
      "Permission denied",
      "Model not found",
    ]

    for (const msg of RETRYABLE_MESSAGES) {
      test(`Message "${msg}" → retryable`, () => {
        const error = new Error(msg)
        expect(SessionRetry.isRetryableTransientError(error)).toBe(true)
      })
    }

    for (const msg of NON_RETRYABLE_MESSAGES) {
      test(`Message "${msg}" → NOT retryable`, () => {
        const error = new Error(msg)
        expect(SessionRetry.isRetryableTransientError(error)).toBe(false)
      })
    }
  })

  describe("retryable() - ContextOverflowError", () => {
    test("ContextOverflowError should NOT be retryable", () => {
      const error = new MessageV2.ContextOverflowError({ message: "Context exceeded" }).toObject()
      expect(SessionRetry.retryable(error)).toBeUndefined()
    })
  })

  describe("retryable() - APIError with various status codes", () => {
    test("APIError 500 → retryable", () => {
      const error = new MessageV2.APIError({ message: "Server Error", statusCode: 500, isRetryable: false }).toObject()
      expect(SessionRetry.retryable(error)).toBeDefined()
    })

    test("APIError 529 → retryable (fixed)", () => {
      const error = new MessageV2.APIError({ message: "Overloaded", statusCode: 529, isRetryable: false }).toObject()
      expect(SessionRetry.retryable(error)).toBeDefined()
    })

    test("APIError 429 → retryable", () => {
      const error = new MessageV2.APIError({ message: "Rate limited", statusCode: 429, isRetryable: true }).toObject()
      expect(SessionRetry.retryable(error)).toBeDefined()
    })

    test("APIError 400 → NOT retryable (isRetryable=false, status < 500)", () => {
      const error = new MessageV2.APIError({ message: "Bad Request", statusCode: 400, isRetryable: false }).toObject()
      expect(SessionRetry.retryable(error)).toBeUndefined()
    })

    test("APIError with rate limit message → retryable", () => {
      const error = new MessageV2.APIError({ message: "rate limit exceeded", statusCode: 200, isRetryable: false }).toObject()
      expect(SessionRetry.retryable(error)).toBeDefined()
    })
  })

  describe("retryable() - NamedError.Unknown with transient patterns", () => {
    test("NamedError.Unknown with 'load failed' message → retryable", () => {
      const error = new NamedError.Unknown({ message: "load failed: network error" }).toObject()
      expect(SessionRetry.retryable(error)).toBeDefined()
    })

    test("NamedError.Unknown with 'network connection was lost' → retryable", () => {
      const error = new NamedError.Unknown({ message: "network connection was lost during request" }).toObject()
      expect(SessionRetry.retryable(error)).toBeDefined()
    })

    test("NamedError.Unknown with 'failed to fetch' → retryable", () => {
      const error = new NamedError.Unknown({ message: "failed to fetch from upstream" }).toObject()
      expect(SessionRetry.retryable(error)).toBeDefined()
    })

    test("NamedError.Unknown with ECONNRESET in message → retryable", () => {
      const error = new NamedError.Unknown({
        message: "ECONNRESET: connection reset by peer",
      }).toObject()
      expect(SessionRetry.retryable(error)).toBeDefined()
    })
  })

  describe("delay() - jitter and caps", () => {
    test("delay applies jitter (not exact value)", () => {
      const delays = Array.from({ length: 20 }, () => SessionRetry.delay(1))
      const uniqueValues = new Set(delays)
      expect(uniqueValues.size).toBeGreaterThan(1) // Should have variation due to jitter
    })

    test("delay respects max cap", () => {
      const delay = SessionRetry.delay(100) // Very high attempt
      expect(delay).toBeLessThanOrEqual(SessionRetry.RETRY_MAX_DELAY_NO_HEADERS)
    })
  })
})
