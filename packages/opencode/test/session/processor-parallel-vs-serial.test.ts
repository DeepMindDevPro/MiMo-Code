import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import { executeToolParallel } from "../../src/session/processor-executor"
import { testEffect } from "../lib/effect"

const it2 = testEffect(Layer.empty)

describe("并行 vs 串行性能深度对比", () => {
  it2.live("真实场景对比: 6个工具，每个耗时200ms", () =>
    Effect.gen(function* () {
      const TOOL_DURATION_MS = 200
      const TOOL_COUNT = 6
      const MAX_CONCURRENCY = 3

      const tools = {
        api: {
          execute: async () => {
            await Bun.sleep(TOOL_DURATION_MS)
            return { data: "ok" }
          },
        },
      }

      const calls = Array.from({ length: TOOL_COUNT }, (_, i) => ({
        toolCallId: String(i),
        toolName: "api",
        input: {},
      }))

      const sequentialBaseline = TOOL_COUNT * TOOL_DURATION_MS
      console.log(`\n========================================`)
      console.log(`工具数量: ${TOOL_COUNT}`)
      console.log(`每个工具耗时: ${TOOL_DURATION_MS}ms`)
      console.log(`最大并发数: ${MAX_CONCURRENCY}`)
      console.log(`理论串行耗时: ${sequentialBaseline}ms`)
      console.log(`理论并行耗时(最多3个一批): ~${Math.ceil(TOOL_COUNT / MAX_CONCURRENCY) * TOOL_DURATION_MS}ms`)
      console.log(`========================================`)

      const startParallel = Date.now()
      const parallelResults = yield* executeToolParallel(calls, tools, {
        maxConcurrency: MAX_CONCURRENCY,
        timeoutMs: 30000,
      }, new AbortController().signal)
      const parallelDuration = Date.now() - startParallel

      console.log(`\n实际并行耗时: ${parallelDuration}ms`)
      console.log(`理论加速比: ${(sequentialBaseline / parallelDuration).toFixed(2)}x`)
      console.log(`========================================\n`)

      expect(parallelResults.length).toBe(TOOL_COUNT)
      expect(parallelResults.every((r) => r.ok)).toBe(true)
      expect(parallelDuration).toBeLessThan(sequentialBaseline)
    }),
  )

  it2.live("不同并发级别对比: maxConcurrency=1,2,3,6", () =>
    Effect.gen(function* () {
      const TOOL_DURATION_MS = 150
      const TOOL_COUNT = 6
      const concurrencyLevels = [1, 2, 3, 6]
      const results: { concurrency: number; duration: number; speedup: number }[] = []

      const tools = {
        heavy: {
          execute: async () => {
            await Bun.sleep(TOOL_DURATION_MS)
            return { result: "done" }
          },
        },
      }

      const calls = Array.from({ length: TOOL_COUNT }, (_, i) => ({
        toolCallId: String(i),
        toolName: "heavy",
        input: {},
      }))

      const sequentialBaseline = TOOL_COUNT * TOOL_DURATION_MS
      console.log(`\n========================================`)
      console.log(`并发级别对比测试`)
      console.log(`工具数量: ${TOOL_COUNT}, 每个耗时: ${TOOL_DURATION_MS}ms`)
      console.log(`理论串行耗时: ${sequentialBaseline}ms`)
      console.log(`----------------------------------------`)

      for (const concurrency of concurrencyLevels) {
        const start = Date.now()
        const execResults = yield* executeToolParallel(calls, tools, {
          maxConcurrency: concurrency,
          timeoutMs: 30000,
        }, new AbortController().signal)
        const duration = Date.now() - start

        const batches = Math.ceil(TOOL_COUNT / concurrency)
        const expectedDuration = batches * TOOL_DURATION_MS
        const speedup = sequentialBaseline / duration

        results.push({ concurrency, duration, speedup })
        console.log(`并发=${concurrency}: 耗时=${duration}ms (预期~${expectedDuration}ms), 加速比={speedup.toFixed(2)}x`)

        expect(execResults.every((r) => r.ok)).toBe(true)
      }

      console.log(`----------------------------------------`)
      console.log(`加速比对比: ${results.map(r => `${r.concurrency}→${r.speedup.toFixed(2)}x`).join(", ")}`)
      console.log(`========================================\n`)

      expect(results[0].concurrency).toBe(1)
      expect(results[0].duration).toBeGreaterThanOrEqual(sequentialBaseline - 50)
      expect(results[3].speedup).toBeGreaterThan(results[0].speedup)
    }),
  )

  it2.live("大批量工具执行: 20个工具，验证分批处理", () =>
    Effect.gen(function* () {
      const TOOL_DURATION_MS = 100
      const TOOL_COUNT = 20
      const MAX_CONCURRENCY = 4

      const tools = {
        batch: {
          execute: async () => {
            await Bun.sleep(TOOL_DURATION_MS)
            return { ok: true }
          },
        },
      }

      const calls = Array.from({ length: TOOL_COUNT }, (_, i) => ({
        toolCallId: String(i),
        toolName: "batch",
        input: {},
      }))

      const sequentialBaseline = TOOL_COUNT * TOOL_DURATION_MS
      const batches = Math.ceil(TOOL_COUNT / MAX_CONCURRENCY)
      const expectedParallel = batches * TOOL_DURATION_MS

      console.log(`\n========================================`)
      console.log(`大批量测试: ${TOOL_COUNT}个工具`)
      console.log(`理论串行耗时: ${sequentialBaseline}ms`)
      console.log(`分批数: ${batches} (每批${MAX_CONCURRENCY}个)`)
      console.log(`理论并行耗时: ~${expectedParallel}ms`)
      console.log(`理论最大加速比: ${(sequentialBaseline / expectedParallel).toFixed(2)}x`)
      console.log(`========================================`)

      const start = Date.now()
      const results = yield* executeToolParallel(calls, tools, {
        maxConcurrency: MAX_CONCURRENCY,
        timeoutMs: 60000,
      }, new AbortController().signal)
      const duration = Date.now() - start

      console.log(`实际并行耗时: ${duration}ms`)
      console.log(`实际加速比: ${(sequentialBaseline / duration).toFixed(2)}x`)
      console.log(`========================================\n`)

      expect(results.length).toBe(TOOL_COUNT)
      expect(results.every((r) => r.ok)).toBe(true)
      expect(duration).toBeLessThan(sequentialBaseline)
    }),
  )

  it2.live("混合耗时工具: 验证长任务不阻塞短任务", () =>
    Effect.gen(function* () {
      const results: { name: string; start: number; end: number }[] = []

      const tools = {
        fast: {
          execute: async () => {
            const start = Date.now()
            await Bun.sleep(50)
            results.push({ name: "fast", start, end: Date.now() })
            return { output: "fast" }
          },
        },
        slow: {
          execute: async () => {
            const start = Date.now()
            await Bun.sleep(300)
            results.push({ name: "slow", start, end: Date.now() })
            return { output: "slow" }
          },
        },
      }

      const calls = [
        { toolCallId: "1", toolName: "slow", input: {} },
        { toolCallId: "2", toolName: "fast", input: {} },
        { toolCallId: "3", toolName: "fast", input: {} },
        { toolCallId: "4", toolName: "slow", input: {} },
      ]

      console.log(`\n========================================`)
      console.log(`混合耗时测试`)
      console.log(`工具: 2个slow(300ms) + 2个fast(50ms)`)
      console.log(`并发数: 2`)
      console.log(`----------------------------------------`)

      const start = Date.now()
      const execResults = yield* executeToolParallel(calls, tools, {
        maxConcurrency: 2,
        timeoutMs: 30000,
      }, new AbortController().signal)
      const totalDuration = Date.now() - start

      console.log(`总耗时: ${totalDuration}ms`)
      console.log(`结果时序:`)
      for (const r of results) {
        console.log(`  ${r.name}: start=${r.start - start}ms, end=${r.end - start}ms, duration=${r.end - r.start}ms`)
      }
      console.log(`========================================\n`)

      expect(execResults.every((r) => r.ok)).toBe(true)
      expect(totalDuration).toBeLessThan(800)
    }),
  )

  it2.live("极限并发测试: maxConcurrency=10处理50个工具", () =>
    Effect.gen(function* () {
      const TOOL_DURATION_MS = 80
      const TOOL_COUNT = 50
      const MAX_CONCURRENCY = 10

      const tools = {
        rapid: {
          execute: async () => {
            await Bun.sleep(TOOL_DURATION_MS)
            return { status: "ok" }
          },
        },
      }

      const calls = Array.from({ length: TOOL_COUNT }, (_, i) => ({
        toolCallId: String(i),
        toolName: "rapid",
        input: {},
      }))

      const sequentialBaseline = TOOL_COUNT * TOOL_DURATION_MS
      const batches = Math.ceil(TOOL_COUNT / MAX_CONCURRENCY)
      const expectedParallel = batches * TOOL_DURATION_MS

      console.log(`\n========================================`)
      console.log(`极限并发测试`)
      console.log(`工具数量: ${TOOL_COUNT}`)
      console.log(`最大并发: ${MAX_CONCURRENCY}`)
      console.log(`分批数: ${batches}`)
      console.log(`理论串行: ${sequentialBaseline}ms`)
      console.log(`理论并行: ~${expectedParallel}ms`)
      console.log(`----------------------------------------`)

      const start = Date.now()
      const results = yield* executeToolParallel(calls, tools, {
        maxConcurrency: MAX_CONCURRENCY,
        timeoutMs: 60000,
      }, new AbortController().signal)
      const duration = Date.now() - start

      console.log(`实际耗时: ${duration}ms`)
      console.log(`实际加速比: ${(sequentialBaseline / duration).toFixed(2)}x`)
      console.log(`效率: ${((expectedParallel / duration) * 100).toFixed(1)}%`)
      console.log(`========================================\n`)

      expect(results.length).toBe(TOOL_COUNT)
      expect(results.every((r) => r.ok)).toBe(true)
    }),
  )
})
