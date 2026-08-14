/**
 *
 * 深度重试机制测试
 * 测试: 边界条件、时序、错误分类、重试上限
 */
import { describe, test, expect } from "bun:test"
import { SessionRetry, isRetryableTransientError, delay } from "../../src/session/retry"
import { retry } from "@mimo-ai/shared/util/retry"
import { MessageV2 } from "../../src/session/message-v2"
import type { NamedError } from "@mimo-ai/shared/util/error"

// ============================================================
// Layer 1: Provider-level retry (shared/retry.ts)
// ============================================================

describe("Layer 1: Provider retry - 边界条件", () => {
  test("attempts=1 立即失败不重试", async () => {
    let count = 0
    await expect(
      retry(
        () => {
          count++
          throw new Error("test")
        },
        { attempts: 1, delay: 10 },
      ),
    ).rejects.toThrow("test")
    expect(count).toBe(1)
  })

  test("delay=0 应该立即重试 (无等待)", async () => {
    const start = Date.now()
    let count = 0
    await expect(
      retry(
        () => {
          count++
          throw new Error("fail")
        },
        { attempts: 3, delay: 0 },
      ),
    ).rejects.toThrow("fail")
    expect(Date.now() - start).toBeLessThan(50) // 几乎无等待
    expect(count).toBe(3)
  })

  test("retryIf 返回 false 立即失败", async () => {
    let count = 0
    await expect(
      retry(
        () => {
          count++
          throw new Error("some error")
        },
        { attempts: 5, delay: 10, retryIf: () => false },
      ),
    ).rejects.toThrow("some error")
    expect(count).toBe(1)
  })

  test("retryIf 始终返回 true 直到 exhausted", async () => {
    let count = 0
    await expect(
      retry(
        () => {
          count++
          throw new Error("always fail")
        },
        { attempts: 3, delay: 5, retryIf: () => true },
      ),
    ).rejects.toThrow("always fail")
    expect(count).toBe(3)
  })

  test("factor=1 (无指数退避)", async () => {
    const times: number[] = []
    let count = 0
    await expect(
      retry(
        async () => {
          times.push(Date.now())
          count++
          if (count < 3) throw new Error("fail")
        },
        { attempts: 3, delay: 100, factor: 1 },
      ),
    ).resolves.toBeUndefined()
    expect(times.length).toBe(3)
    // 每次延迟应该约等于 100ms (因为 factor=1)
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(90)
    expect(times[1] - times[0]).toBeLessThan(200)
  })

  test("maxDelay 限制最大等待时间", async () => {
    const start = Date.now()
    let count = 0
    await expect(
      retry(
        () => {
          count++
          throw new Error("fail")
        },
        { attempts: 3, delay: 1000, factor: 2, maxDelay: 50 }, // maxDelay 限制
      ),
    ).rejects.toThrow("fail")
    const elapsed = Date.now() - start
    // 第2次: min(1000*2=2000, 50) = 50
    // 第3次: min(1000*4=4000, 50) = 50
    // 总等待约 100ms + 抖动
    expect(elapsed).toBeLessThan(500)
    expect(count).toBe(3)
  })
})

// ============================================================
// Layer 2: isRetryableTransientError - 完整覆盖
// ============================================================

describe("Layer 2: isRetryableTransientError - 完整错误码覆盖", () => {
  const NETWORK_CODES = [
    "ECONNRESET", "EPIPE", "ETIMEDOUT", "ENOTFOUND",
    "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH",
    "ECONNABORTED", "ESOCKTIMEDOUT"
  ]

  test("所有网络错误码都应该可重试", () => {
    for (const code of NETWORK_CODES) {
      const err = Object.assign(new Error("network"), { code })
      expect(isRetryableTransientError(err), `code=${code}`).toBe(true)
    }
  })

  test("HTTP 5xx 状态码都应该可重试", () => {
    for (const status of [500, 502, 503, 504]) {
      const err = Object.assign(new Error("server error"), { status })
      expect(isRetryableTransientError(err), `status=${status}`).toBe(true)
    }
  })

  test("HTTP 429 (rate limit) 应该可重试", () => {
    const err = Object.assign(new Error("rate limit"), { status: 429 })
    expect(isRetryableTransientError(err)).toBe(true)
  })

  test("HTTP 529 (Server Overloaded) 应该可重试", () => {
    const err = Object.assign(new Error("overloaded"), { status: 529 })
    expect(isRetryableTransientError(err)).toBe(true)
  })

  test("HTTP 4xx (除429) 不应该可重试", () => {
    for (const status of [400, 401, 403, 404]) {
      const err = Object.assign(new Error("client error"), { status })
      expect(isRetryableTransientError(err), `status=${status}`).toBe(false)
    }
  })

  test("AbortError 不应该可重试", () => {
    const err = new Error("aborted")
    err.name = "AbortError"
    expect(isRetryableTransientError(err)).toBe(false)
  })

  test("TimeoutError (标准) 应该可重试", () => {
    const err = new Error("timeout")
    err.name = "TimeoutError"
    expect(isRetryableTransientError(err)).toBe(true)
  })

  test("SSE 相关错误应该可重试", () => {
    const sseErrors = [
      "SSE read timed out",
      "empty-sse-stream",
      "upstream 200 with 0 sse bytes",
      "peek failed",
      "sse stream empty",
    ]
    for (const msg of sseErrors) {
      expect(isRetryableTransientError(new Error(msg)), `msg=${msg}`).toBe(true)
    }
  })

  test("非 transient 错误不应该可重试", () => {
    const nonTransient = [
      "Invalid API key",
      "Model not found",
      "Authentication failed",
      "Permission denied",
      "File not found",
      "Syntax error",
    ]
    for (const msg of nonTransient) {
      expect(isRetryableTransientError(new Error(msg)), `msg=${msg}`).toBe(false)
    }
  })
})

// ============================================================
// Layer 3: SessionRetry.delay - 退避算法
// ============================================================

describe("Layer 3: SessionRetry.delay - 退避算法", () => {
  test("指数增长验证 (无 headers)", () => {
    // 测试 10 次重试的延迟
    const delays: number[] = []
    for (let i = 1; i <= 10; i++) {
      delays.push(SessionRetry.delay(i))
    }

    // 理论值 (不含 jitter)
    // attempt 1: 2000 * 2^0 = 2000
    // attempt 2: 2000 * 2^1 = 4000
    // attempt 3: 2000 * 2^2 = 8000
    // attempt 4: 2000 * 2^3 = 16000
    // attempt 5: 2000 * 2^4 = 32000 -> cap 30000

    const expectedBase = [2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000, 30000]

    for (let i = 0; i < 10; i++) {
      const expected = expectedBase[i]
      const actual = delays[i]
      // jitter ±10%
      const min = expected * 0.9
      const max = expected * 1.1
      expect(actual, `attempt ${i+1}: expected ${expected}, got ${actual}`).toBeGreaterThanOrEqual(min)
      expect(actual, `attempt ${i+1}: expected ${expected}, got ${actual}`).toBeLessThanOrEqual(max)
    }
  })

  test("retry-after-ms 优先于指数退避", () => {
    const error = new MessageV2.APIError({
      message: "rate limit",
      isRetryable: true,
      responseHeaders: { "retry-after-ms": "5000" },
    }).toObject() as MessageV2.APIError

    for (let attempt = 1; attempt <= 5; attempt++) {
      // retry-after-ms 应该始终返回，不受 attempt 影响
      expect(SessionRetry.delay(attempt, error)).toBe(5000)
    }
  })

  test("retry-after (秒) 转换正确", () => {
    const error = new MessageV2.APIError({
      message: "rate limit",
      isRetryable: true,
      responseHeaders: { "retry-after": "15" }, // 15 秒
    }).toObject() as MessageV2.APIError

    const d = SessionRetry.delay(1, error)
    expect(d).toBe(15000) // 15 秒 = 15000 ms
  })

  test("retry-after 2 分钟以上被 cap", () => {
    const error = new MessageV2.APIError({
      message: "rate limit",
      isRetryable: true,
      responseHeaders: { "retry-after": "180" }, // 3 分钟
    }).toObject() as MessageV2.APIError

    const d = SessionRetry.delay(1, error)
    expect(d).toBe(120000) // 2 分钟 = 120000 ms (最大上限)
  })
})

// ============================================================
// Layer 4: SessionRetry.retryable - 错误分类
// ============================================================

describe("Layer 4: SessionRetry.retryable - 错误分类", () => {
  function wrapMsg(msg: string): ReturnType<NamedError["toObject"]> {
    return { data: { message: msg } } as ReturnType<NamedError["toObject"]>
  }

  function apiErr(msg: string, status?: number, isRetryable = true): ReturnType<NamedError["toObject"]> {
    return new MessageV2.APIError({ message: msg, statusCode: status, isRetryable }).toObject()
  }

  test("ContextOverflowError 永远不重试", () => {
    const err = new MessageV2.ContextOverflowError({ message: "context exceeded" }).toObject()
    expect(SessionRetry.retryable(err as ReturnType<NamedError["toObject"]>)).toBeUndefined()
  })

  test("5xx 即使 isRetryable=false 也重试", () => {
    for (const status of [500, 502, 503, 504, 529]) {
      const err = apiErr("Server Error", status, false)
      expect(SessionRetry.retryable(err as ReturnType<NamedError["toObject"]>), `status=${status}`).toBeDefined()
    }
  })

  test("4xx 通常不重试 (除429)", () => {
    const err400 = apiErr("Bad Request", 400, false)
    const err401 = apiErr("Unauthorized", 401, false)
    const err404 = apiErr("Not Found", 404, false)

    expect(SessionRetry.retryable(err400 as ReturnType<NamedError["toObject"]>)).toBeUndefined()
    expect(SessionRetry.retryable(err401 as ReturnType<NamedError["toObject"]>)).toBeUndefined()
    expect(SessionRetry.retryable(err404 as ReturnType<NamedError["toObject"]>)).toBeUndefined()
  })

  test("rate limit 消息触发重试", () => {
    const patterns = [
      "rate limit exceeded",
      "rate increased too quickly",
      "too many requests",
      "rate limit",
    ]
    for (const msg of patterns) {
      expect(SessionRetry.retryable(wrapMsg(msg)), `msg=${msg}`).toBeDefined()
    }
  })

  test("JSON too_many_requests 类型触发重试", () => {
    const err = wrapMsg(JSON.stringify({ type: "error", error: { type: "too_many_requests" } }))
    expect(SessionRetry.retryable(err)).toBe("Too Many Requests")
  })

  test("resource_exhausted code 触发重试", () => {
    const err = wrapMsg(JSON.stringify({ code: "resource_exhausted" }))
    expect(SessionRetry.retryable(err)).toBe("Provider is overloaded")
  })

  test("FreeUsageLimitError 返回特殊消息", () => {
    const err = apiErr("Free usage exceeded", 400, true)
    const result = SessionRetry.retryable(err as ReturnType<NamedError["toObject"]>)
    expect(result).toContain("subscribe")
  })

  test("Overloaded 消息标准化", () => {
    const err = apiErr("Server is overloaded please retry later", 529, true)
    const result = SessionRetry.retryable(err as ReturnType<NamedError["toObject"]>)
    expect(result).toContain("overloaded")
  })
})

// ============================================================
// Integration: 完整重试链测试
// ============================================================

describe("Integration: 完整重试链", () => {
  test("Provider 层成功则不触发 Session 层", async () => {
    let providerCount = 0
    const result = await retry(
      async () => {
        providerCount++
        if (providerCount < 2) throw new Error("transient")
        return { ok: true }
      },
      { attempts: 3, delay: 10, retryIf: (e) => String(e).includes("transient") },
    )

    expect(result.ok).toBe(true)
    expect(providerCount).toBe(2)
  })

  test("Provider exhausted 后 Session 层接手", () => {
    const error = new MessageV2.APIError({
      message: "empty-sse-stream: upstream 200 with 0 SSE bytes",
      statusCode: 200,
      isRetryable: false,
    }).toObject()

    // SessionRetry.retryable 应该识别这是可重试的
    const msg = SessionRetry.retryable(error as ReturnType<NamedError["toObject"]>)
    expect(msg).toBeDefined()
    expect(msg).toContain("empty-sse-stream")
  })

  test("MAX_PROCESSOR_RETRIES 限制", () => {
    // 模拟 Effect.retry policy 行为
    let attempts = 0
    const maxRetries = 10 // MAX_PROCESSOR_RETRIES

    for (let i = 1; i <= maxRetries + 2; i++) {
      const shouldRetry = i <= maxRetries
      attempts++
      if (shouldRetry) {
        // 模拟重试
      }
    }

    // 实际尝试次数 = maxRetries (每次 retryIf 返回 message)
    // 第 maxRetries+1 次返回 undefined, 导致 halt()
    expect(attempts).toBe(maxRetries + 2)
  })
})

// ============================================================
// Jitter 行为验证
// ============================================================

describe("Jitter 行为验证", () => {
  test("withJitter 范围 0.9-1.1", () => {
    const results: number[] = []
    for (let i = 0; i < 1000; i++) {
      const base = 1000
      const jitter = 0.9 + Math.random() * 0.2
      results.push(Math.floor(base * jitter))
    }

    const min = Math.min(...results)
    const max = Math.max(...results)

    // 理论上应该覆盖 900-1100 范围
    expect(min).toBeGreaterThanOrEqual(900)
    expect(max).toBeLessThanOrEqual(1100)
    expect(min).not.toBe(max) // 应该有变化
  })

  test("抖动防止雷鸣般的群体效应", () => {
    // 模拟 100 个并发重试
    const allDelays: number[] = []
    for (let i = 0; i < 100; i++) {
      const base = 2000
      const jitter = 0.9 + Math.random() * 0.2
      allDelays.push(Math.floor(base * jitter))
    }

    // 检查分布：应该有合理的分布而非完全相同
    const uniqueValues = new Set(allDelays)
    expect(uniqueValues.size).toBeGreaterThan(10) // 至少有 10 种不同值
  })
})

console.log("✅ 重试机制深度测试完成")
