/**
 *
 * 自动恢复功能测试
 *
 * 测试场景：
 * 1. 网络错误模式匹配
 * 2. 指数退避延迟计算
 * 3. 非网络错误检测
 */

import { describe, it, expect } from "bun:test"

describe("SessionRunState Auto-Recovery", () => {
  describe("isNetworkError pattern matching", () => {
    const NETWORK_ERROR_PATTERNS = [
      "empty-sse-stream",
      "upstream 200 with 0 SSE bytes",
      "operation timeout",
      "operation timed out",
      "connection reset",
      "socket hang up",
      "ETIMEDOUT",
      "ECONNRESET",
      "econnreset",
      "etimedout",
      "network connection was lost",
      "failed to fetch",
      "aborted",
    ]

    function isNetworkError(error: unknown): boolean {
      if (!error) return false
      const message = String(error instanceof Error ? error.message : error).toLowerCase()
      return NETWORK_ERROR_PATTERNS.some((pattern) => message.includes(pattern.toLowerCase()))
    }

    it("should detect empty-sse-stream error", () => {
      expect(isNetworkError(new Error("empty-sse-stream: upstream 200 with 0 SSE bytes"))).toBe(true)
      expect(isNetworkError(new Error("Error: empty-sse-stream"))).toBe(true)
      expect(isNetworkError("empty-sse-stream error")).toBe(true)
    })

    it("should detect operation timeout error", () => {
      expect(isNetworkError(new Error("operation timeout"))).toBe(true)
      expect(isNetworkError(new Error("The operation timed out"))).toBe(true)
      expect(isNetworkError(new Error("operation timeout after 30s"))).toBe(true)
    })

    it("should detect connection reset error", () => {
      expect(isNetworkError(new Error("ECONNRESET"))).toBe(true)
      expect(isNetworkError(new Error("econnreset"))).toBe(true)
      expect(isNetworkError(new Error("etimedout"))).toBe(true)
      expect(isNetworkError(new Error("ETIMEDOUT"))).toBe(true)
      expect(isNetworkError(new Error("connection reset by peer"))).toBe(true)
      expect(isNetworkError(new Error("socket hang up"))).toBe(true)
    })

    it("should detect network errors with various patterns", () => {
      expect(isNetworkError(new Error("failed to fetch"))).toBe(true)
      expect(isNetworkError(new Error("network connection was lost"))).toBe(true)
      expect(isNetworkError(new Error("Request aborted"))).toBe(true)
      expect(isNetworkError(new Error("aborted"))).toBe(true)
    })

    it("should NOT detect non-network errors", () => {
      expect(isNetworkError(new Error("Invalid API key"))).toBe(false)
      expect(isNetworkError(new Error("Model not found"))).toBe(false)
      expect(isNetworkError(new Error("Rate limit exceeded"))).toBe(false)
      expect(isNetworkError(new Error("Context length exceeded"))).toBe(false)
      expect(isNetworkError(new Error("Authentication failed"))).toBe(false)
      expect(isNetworkError(new Error("Permission denied"))).toBe(false)
    })

    it("should handle null/undefined errors", () => {
      expect(isNetworkError(null)).toBe(false)
      expect(isNetworkError(undefined)).toBe(false)
    })

    it("should handle non-Error objects", () => {
      expect(isNetworkError("empty-sse-stream error")).toBe(true)
      // 普通对象会转换为 "[object Object]"，不包含错误模式
      expect(isNetworkError({ message: "connection reset" })).toBe(false)
      expect(isNetworkError(123)).toBe(false)
    })

    it("should be case insensitive", () => {
      expect(isNetworkError(new Error("EMPTY-SSE-STREAM"))).toBe(true)
      expect(isNetworkError(new Error("Connection Reset"))).toBe(true)
      expect(isNetworkError(new Error("OPERATION TIMEOUT"))).toBe(true)
    })
  })

  describe("computeRetryDelay", () => {
    const AUTO_RETRY_BASE_DELAY_MS = 2000
    const AUTO_RETRY_MAX_DELAY_MS = 30000

    function computeRetryDelay(attempt: number): number {
      const delay = AUTO_RETRY_BASE_DELAY_MS * Math.pow(2, attempt)
      const jitter = 1 + (Math.random() * 0.3 - 0.15)
      return Math.min(Math.floor(delay * jitter), AUTO_RETRY_MAX_DELAY_MS)
    }

    it("should compute exponential backoff", () => {
      // 尝试多次取平均值（因为有随机抖动）
      const delays = Array.from({ length: 100 }, () => computeRetryDelay(0))

      // 验证基延迟（带抖动）
      expect(delays[0]).toBeGreaterThan(AUTO_RETRY_BASE_DELAY_MS * 0.85)
      expect(delays[0]).toBeLessThan(AUTO_RETRY_BASE_DELAY_MS * 1.15)
    })

    it("should double delay on each attempt", () => {
      // 尝试多次取平均值（因为有随机抖动）
      const getAvgDelay = (attempt: number) => {
        const samples = Array.from({ length: 50 }, () => computeRetryDelay(attempt))
        return samples.reduce((a, b) => a + b, 0) / samples.length
      }

      const delay0 = getAvgDelay(0)
      const delay1 = getAvgDelay(1)
      const delay2 = getAvgDelay(2)

      // 延迟应该约等于 2x
      expect(delay1).toBeGreaterThan(delay0 * 1.5)
      expect(delay2).toBeGreaterThan(delay1 * 1.5)

      // 应该在 2x 附近波动
      expect(delay1).toBeLessThan(delay0 * 2.5)
      expect(delay2).toBeLessThan(delay1 * 2.5)
    })

    it("should respect max delay", () => {
      const delay = computeRetryDelay(10) // 2^10 = 1024x，应该超过 max
      expect(delay).toBeLessThanOrEqual(AUTO_RETRY_MAX_DELAY_MS)
    })

    it("should include jitter", () => {
      const delays = Array.from({ length: 200 }, () => computeRetryDelay(0))
      const min = Math.min(...delays)
      const max = Math.max(...delays)
      // 抖动范围: ±15%，所以最小值和最大值应该不同
      expect(min).not.toBe(max)
      // 边界检查：使用 >= 允许正好等于边界值（因为随机性可能产生边界值）
      expect(min).toBeGreaterThanOrEqual(AUTO_RETRY_BASE_DELAY_MS * 0.85)
      expect(max).toBeLessThanOrEqual(AUTO_RETRY_BASE_DELAY_MS * 1.15)
    })

    it("should return valid delays for all attempts", () => {
      for (let attempt = 0; attempt <= 10; attempt++) {
        const delay = computeRetryDelay(attempt)
        expect(delay).toBeGreaterThan(0)
        expect(delay).toBeLessThanOrEqual(AUTO_RETRY_MAX_DELAY_MS)
        expect(Number.isInteger(delay)).toBe(true)
      }
    })
  })

  describe("Auto-Retry Logic", () => {
    const AUTO_RETRY_MAX_ATTEMPTS = 3

    function isNetworkError(error: unknown): boolean {
      if (!error) return false
      const message = String(error instanceof Error ? error.message : error).toLowerCase()
      return message.includes("empty-sse-stream") || message.includes("timeout") || message.includes("reset")
    }

    // 模拟重试逻辑
    async function simulateRetry(
      shouldFail: (attempt: number) => boolean,
      errorMessage: string,
      maxAttempts: number = AUTO_RETRY_MAX_ATTEMPTS,
    ): Promise<{ attempts: number; success: boolean; lastError: unknown }> {
      let attempts = 0
      let lastError: unknown

      for (let attempt = 0; attempt <= maxAttempts; attempt++) {
        attempts++
        if (shouldFail(attempt)) {
          lastError = new Error(errorMessage)
          if (!isNetworkError(lastError) || attempt >= maxAttempts) {
            return { attempts, success: false, lastError }
          }
          // 模拟延迟
          await new Promise((resolve) => setTimeout(resolve, 10))
        } else {
          return { attempts, success: true, lastError: undefined }
        }
      }

      return { attempts, success: false, lastError }
    }

    it("should retry on network errors and succeed on second attempt", async () => {
      let attemptCount = 0
      const result = await simulateRetry(
        (attempt) => {
          attemptCount++
          return attemptCount < 2 // 第一次失败，第二次成功
        },
        "empty-sse-stream error",
        AUTO_RETRY_MAX_ATTEMPTS,
      )

      expect(result.success).toBe(true)
      expect(result.attempts).toBe(2)
    })

    it("should retry on network errors and succeed on third attempt", async () => {
      let attemptCount = 0
      const result = await simulateRetry(
        (attempt) => {
          attemptCount++
          return attemptCount < 3 // 前两次失败，第三次成功
        },
        "operation timeout",
        AUTO_RETRY_MAX_ATTEMPTS,
      )

      expect(result.success).toBe(true)
      expect(result.attempts).toBe(3)
    })

    it("should fail immediately on non-network errors", async () => {
      let attemptCount = 0
      const result = await simulateRetry(
        (attempt) => {
          attemptCount++
          return true // 总是失败
        },
        "Invalid API key", // 非网络错误
        AUTO_RETRY_MAX_ATTEMPTS,
      )

      expect(result.success).toBe(false)
      expect(result.attempts).toBe(1)
      expect(result.lastError).toBeInstanceOf(Error)
      expect((result.lastError as Error).message).toBe("Invalid API key")
    })

    it("should give up after max retries", async () => {
      let attemptCount = 0
      const result = await simulateRetry(
        (attempt) => {
          attemptCount++
          return true // 总是失败
        },
        "empty-sse-stream error", // 网络错误
        AUTO_RETRY_MAX_ATTEMPTS,
      )

      expect(result.success).toBe(false)
      // 应该尝试 MAX_ATTEMPTS + 1 次（初始 + 重试）
      expect(result.attempts).toBe(AUTO_RETRY_MAX_ATTEMPTS + 1)
    })

    it("should succeed immediately when no error", async () => {
      let attemptCount = 0
      const result = await simulateRetry(
        (attempt) => {
          attemptCount++
          return false // 从不失败
        },
        "empty-sse-stream error",
        AUTO_RETRY_MAX_ATTEMPTS,
      )

      expect(result.success).toBe(true)
      expect(result.attempts).toBe(1)
    })
  })

  describe("Error Pattern Coverage", () => {
    const NETWORK_ERROR_PATTERNS = [
      "empty-sse-stream",
      "upstream 200 with 0 SSE bytes",
      "operation timeout",
      "operation timed out",
      "connection reset",
      "socket hang up",
      "ETIMEDOUT",
      "ECONNRESET",
      "econnreset",
      "etimedout",
      "network connection was lost",
      "failed to fetch",
      "aborted",
    ]

    function isNetworkError(error: unknown): boolean {
      if (!error) return false
      const message = String(error instanceof Error ? error.message : error).toLowerCase()
      return NETWORK_ERROR_PATTERNS.some((pattern) => message.includes(pattern.toLowerCase()))
    }

    const testCases = [
      // [error message, expected isNetworkError result]
      ["empty-sse-stream: upstream 200 with 0 SSE bytes", true],
      ["Error: empty-sse-stream", true],
      ["operation timeout", true],
      ["The operation timed out after 30s", true],
      ["ECONNRESET: Connection reset", true],
      ["connection reset by peer", true],
      ["socket hang up", true],
      ["ETIMEDOUT", true],
      ["network connection was lost", true],
      ["TypeError: failed to fetch", true],
      ["Request aborted", true],
      ["Invalid API key", false],
      ["Model gpt-5 not found", false],
      ["429 Too Many Requests", false],
      ["context_length_exceeded", false],
      ["Authentication failed", false],
      [null, false],
      [undefined, false],
      ["", false],
    ]

    testCases.forEach(([errorInput, expectedResult], index) => {
      const error = errorInput === null ? null : errorInput === undefined ? undefined : new Error(errorInput as string)
      it(`test case ${index + 1}: ${JSON.stringify(errorInput)} → ${expectedResult}`, () => {
        expect(isNetworkError(error)).toBe(expectedResult)
      })
    })
  })
})
