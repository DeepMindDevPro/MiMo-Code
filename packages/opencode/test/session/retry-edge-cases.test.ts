/**
 */
import { describe, test, expect } from "bun:test"
import { SessionRetry } from "../../src/session/retry"

describe("Edge case: Provider/Processor retry logic consistency", () => {
  const TRANSIENT_MESSAGES_FROM_SHARED_RETRY = [
    "load failed",
    "network connection was lost",
    "network request failed",
    "failed to fetch",
    "econnreset",
    "econnrefused",
    "etimedout",
    "socket hang up",
  ]

  for (const msg of TRANSIENT_MESSAGES_FROM_SHARED_RETRY) {
    test(`Provider says "${msg}" → Processor should retry`, () => {
      const error = new Error(msg)
      expect(SessionRetry.isRetryableTransientError(error)).toBe(true)
    })
  }

  test("error with no message → not retryable", () => {
    const error = new Error("")
    expect(SessionRetry.isRetryableTransientError(error)).toBe(false)
  })

  test("error with generic message → not retryable", () => {
    const error = new Error("something went wrong")
    expect(SessionRetry.isRetryableTransientError(error)).toBe(false)
  })
})
