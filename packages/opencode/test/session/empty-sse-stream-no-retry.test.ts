/**
 */
import { describe, test, expect } from "bun:test"
import { isRetryableTransientError, SessionRetry } from "../../src/session/retry"
import { MessageV2 } from "../../src/session/message-v2"

describe("empty-sse-stream: Session layer now retries with exponential backoff", () => {
  test("isRetryableTransientError returns true for empty-sse-stream errors", () => {
    const errors = [
      "empty-sse-stream: upstream 200 with 0 SSE bytes",
      "empty-sse-stream: peek failed",
      "empty-sse-stream",
    ]
    for (const msg of errors) {
      expect(isRetryableTransientError(new Error(msg))).toBe(true)
    }
  })

  test("Provider retries (maxRetries=3), Session retries again (max=10) for empty-sse-stream", () => {
    const error = new Error("empty-sse-stream: upstream 200 with 0 SSE bytes")
    expect(SessionRetry.isRetryableTransientError(error)).toBe(true)
    expect(isRetryableTransientError(error)).toBe(true)
  })

  test("API errors with empty-sse-stream are now retryable via retryable()", () => {
    const error = new MessageV2.APIError({
      message: "empty-sse-stream: upstream 200 with 0 SSE bytes",
      isRetryable: true,
    })
    const wrapped = error.toObject()
    expect(SessionRetry.retryable(wrapped)).toBe("empty-sse-stream: upstream 200 with 0 SSE bytes")
  })

  test("Transient errors (5xx, timeout, network) still set retryable=true", () => {
    const retryableMessages = [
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
    ]

    for (const msg of retryableMessages) {
      expect(isRetryableTransientError(new Error(msg)), `Expected "${msg}" to be retryable`).toBe(true)
    }
  })

  test("Non-retryable errors (auth, file not found, model not found) set retryable=false", () => {
    const nonRetryableMessages = [
      "File not found",
      "Invalid input format",
      "Authentication failed",
      "Permission denied",
      "Model not found",
    ]

    for (const msg of nonRetryableMessages) {
      expect(isRetryableTransientError(new Error(msg)), `Expected "${msg}" to be non-retryable`).toBe(false)
    }
  })

  test("empty-sse-stream in JSON error wrapping is now retryable", () => {
    const jsonError = { name: "TestError", data: { message: "empty-sse-stream: upstream 200 with 0 SSE bytes" } }
    expect(SessionRetry.retryable(jsonError)).toBe("empty-sse-stream: upstream 200 with 0 SSE bytes")
  })

  test("ContextOverflowError is non-retryable (returns undefined)", () => {
    const error = new MessageV2.ContextOverflowError({ message: "Context overflow" }).toObject()
    expect(SessionRetry.retryable(error)).toBeUndefined()
  })

  test("APIError with HTTP 429 status is retryable (returns message from rate limit check)", () => {
    const error = new MessageV2.APIError({
      message: "rate limit exceeded",
      statusCode: 429,
      isRetryable: true,
    })
    const wrapped = error.toObject()
    expect(SessionRetry.retryable(wrapped)).toBe("rate limit exceeded")
  })

  test("APIError with HTTP 529 status is retryable (returns message)", () => {
    const error = new MessageV2.APIError({
      message: "quota exceeded",
      statusCode: 529,
      isRetryable: true,
    })
    const wrapped = error.toObject()
    expect(SessionRetry.retryable(wrapped)).toBe("quota exceeded")
  })

  test("APIError with statusCode 200 and isRetryable=true is still retryable via rate limit message check", () => {
    const error = new MessageV2.APIError({
      message: "rate limit exceeded",
      statusCode: 200,
      isRetryable: true,
    })
    const wrapped = error.toObject()
    expect(SessionRetry.retryable(wrapped)).toBe("rate limit exceeded")
  })
})
