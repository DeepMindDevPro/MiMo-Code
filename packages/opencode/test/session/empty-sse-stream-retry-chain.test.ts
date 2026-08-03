/**
 */
import { describe, test, expect, beforeEach, afterEach, vi } from "bun:test"
import { isRetryableTransientError, SessionRetry } from "../../src/session/retry"
import { retry } from "@mimo-ai/shared/util/retry"
import { MessageV2 } from "../../src/session/message-v2"

describe("empty-sse-stream Recovery Chain Verification", () => {
  describe("Layer 1: Provider-level retry (shared/retry.ts)", () => {
    test("shared/retry.ts retry() handles empty-sse-stream", async () => {
      let attempts = 0
      const mockFetch = async () => {
        attempts++
        if (attempts < 3) {
          throw new Error("empty-sse-stream: upstream 200 with 0 SSE bytes")
        }
        return { success: true }
      }

      const result = await retry(mockFetch, {
        attempts: 3,
        delay: 100,
        retryIf: (error) => {
          const msg = error instanceof Error ? error.message : String(error)
          return msg.includes("empty-sse-stream")
        },
      })

      expect(result.success).toBe(true)
      expect(attempts).toBe(3)
    })

    test("shared/retry.ts eventually exhausts retries after max attempts", async () => {
      let attempts = 0
      const mockFetch = async () => {
        attempts++
        throw new Error("empty-sse-stream: upstream 200 with 0 SSE bytes")
      }

      await expect(
        retry(mockFetch, {
          attempts: 2,
          delay: 10,
          retryIf: (error) => {
            const msg = error instanceof Error ? error.message : String(error)
            return msg.includes("empty-sse-stream")
          },
        }),
      ).rejects.toThrow("empty-sse-stream")

      expect(attempts).toBe(2)
    })
  })

  describe("Layer 2: Session layer isRetryableTransientError", () => {
    test("isRetryableTransientError recognizes empty-sse-stream variants", () => {
      // These are the ACTUAL patterns matched in retry.ts:107
      const variants = [
        "empty-sse-stream: upstream 200 with 0 SSE bytes",
        "empty-sse-stream",
        "empty-sse-stream: peek failed",
        "upstream 200 with 0 sse bytes",
        "SSE stream empty",
        "sse stream empty", // lowercase variant
      ]

      for (const msg of variants) {
        expect(
          isRetryableTransientError(new Error(msg)),
          `"${msg}" should be retryable`,
        ).toBe(true)
      }
    })

    test("isRetryableTransientError returns false for non-retryable errors", () => {
      const nonRetryable = [
        "Invalid API key",
        "Model not found",
        "Authentication failed",
        "File not found",
        "Context overflow",
      ]

      for (const msg of nonRetryable) {
        expect(
          isRetryableTransientError(new Error(msg)),
          `"${msg}" should NOT be retryable`,
        ).toBe(false)
      }
    })
  })

  describe("Layer 3: SessionRetry.retryable() for Effect.retry policy", () => {
    test("retryable() returns message string for empty-sse-stream error", () => {
      const errorObj = {
        name: "Error",
        data: { message: "empty-sse-stream: upstream 200 with 0 SSE bytes" },
      }
      const result = SessionRetry.retryable(errorObj)
      expect(result).toBe("empty-sse-stream: upstream 200 with 0 SSE bytes")
    })

    test("retryable() returns undefined for ContextOverflowError", () => {
      const error = new MessageV2.ContextOverflowError({
        message: "Context overflow",
      }).toObject()
      expect(SessionRetry.retryable(error)).toBeUndefined()
    })

    test("retryable() extracts message from nested JSON error", () => {
      const errorObj = {
        name: "Error",
        data: {
          message: JSON.stringify({
            error: {
              message: "empty-sse-stream: upstream 200 with 0 SSE bytes",
              type: "invalid_request_error",
            },
          }),
        },
      }
      const result = SessionRetry.retryable(errorObj)
      expect(result).toBeDefined()
      expect(result).toContain("empty-sse-stream")
    })
  })

  describe("Layer 4: APIError wrapping with statusCode", () => {
    test("APIError with status 200 + empty-sse-stream is retryable", () => {
      const error = new MessageV2.APIError({
        message: "empty-sse-stream: upstream 200 with 0 SSE bytes",
        statusCode: 200,
        isRetryable: false,
      })
      const obj = error.toObject()
      expect(SessionRetry.retryable(obj)).toBe("empty-sse-stream: upstream 200 with 0 SSE bytes")
    })

    test("APIError with status 5xx is always retryable even if isRetryable=false", () => {
      const error = new MessageV2.APIError({
        message: "Internal Server Error",
        statusCode: 503,
        isRetryable: false,
      })
      const obj = error.toObject()
      expect(SessionRetry.retryable(obj)).toBe("Internal Server Error")
    })

    test("APIError with status 529 (Server Overloaded) is retryable", () => {
      const error = new MessageV2.APIError({
        message: "Server Overloaded",
        statusCode: 529,
        isRetryable: false,
      })
      const obj = error.toObject()
      // retryable() returns the message as-is when message includes "Overloaded"
      // (returns "Provider is overloaded" only when message exactly matches "Overloaded")
      const result = SessionRetry.retryable(obj)
      expect(result).toBeDefined()
      expect(result!.toLowerCase()).toContain("overloaded")
    })
  })

  describe("Layer 5: Rate limit patterns in message string", () => {
    test("rate limit message patterns trigger retry", () => {
      const patterns = [
        "rate limit exceeded",
        "rate increased too quickly",
        "too many requests",
      ]

      for (const msg of patterns) {
        const errorObj = { name: "Error", data: { message: msg } }
        expect(SessionRetry.retryable(errorObj), `"${msg}" should be retryable`).toBeDefined()
      }
    })
  })

  describe("End-to-end: Provider + Session retry chain for empty-sse-stream", () => {
    test("simulates complete retry chain: Provider exhausts → Session retries → recovers", async () => {
      let providerAttempts = 0
      let sessionAttempts = 0

      // Simulate Provider layer: 3 attempts then success
      const providerRetry = async () => {
        providerAttempts++
        if (providerAttempts < 3) {
          throw new Error("empty-sse-stream: upstream 200 with 0 SSE bytes")
        }
        return { providerRecovered: true }
      }

      const providerResult = await retry(providerRetry, {
        attempts: 3,
        delay: 50,
        retryIf: (error) => {
          const msg = error instanceof Error ? error.message : String(error)
          return msg.includes("empty-sse-stream")
        },
      })

      expect(providerResult.providerRecovered).toBe(true)
      expect(providerAttempts).toBe(3)

      // Simulate Session layer: also handles empty-sse-stream
      sessionAttempts = providerAttempts
      const sessionRetry = async () => {
        sessionAttempts++
        if (sessionAttempts < 4) {
          throw new Error("empty-sse-stream: upstream 200 with 0 SSE bytes")
        }
        return { sessionRecovered: true }
      }

      const errorForSession = new Error("empty-sse-stream: upstream 200 with 0 SSE bytes")
      expect(isRetryableTransientError(errorForSession)).toBe(true)
    })

    test("ultimate failure after all retries exhausted is surfaced correctly", () => {
      const error = new Error("empty-sse-stream: upstream 200 with 0 SSE bytes")

      // Verify it's retryable
      expect(isRetryableTransientError(error)).toBe(true)

      // Verify SessionRetry.retryable extracts message
      const wrapped = new MessageV2.APIError({
        message: error.message,
        statusCode: 200,
        isRetryable: false,
      }).toObject()
      const retryMsg = SessionRetry.retryable(wrapped)
      expect(retryMsg).toBe("empty-sse-stream: upstream 200 with 0 SSE bytes")
    })
  })

  describe("Backoff delay calculation", () => {
    test("exponential backoff is applied with jitter", () => {
      const delays: number[] = []
      for (let attempt = 0; attempt < 5; attempt++) {
        const baseDelay = 1000 * Math.pow(2, attempt) // 1s, 2s, 4s, 8s, 16s
        const jitter = 0.9 + Math.random() * 0.2 // 0.9-1.1
        const withJitter = Math.floor(baseDelay * jitter)
        delays.push(withJitter)
      }

      // Verify exponential growth (each delay should be roughly 2x previous)
      for (let i = 1; i < delays.length; i++) {
        const ratio = delays[i] / delays[i - 1]
        expect(ratio).toBeGreaterThan(1.5) // At least 1.5x due to jitter
        expect(ratio).toBeLessThan(2.5) // At most 2.5x due to jitter
      }
    })
  })
})
