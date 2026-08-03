import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import { executeToolParallel, type ParallelExecuteResult } from "../../src/session/processor-executor"
import { computeMetrics, type ToolExecutionResult } from "../../src/session/processor-metrics"
import { testEffect } from "../lib/effect"

const it2 = testEffect(Layer.empty)

describe("并行执行监控指标集成测试", () => {
  it2.live("computeMetrics 正确计算加速比和统计指标", () =>
    Effect.gen(function* () {
      const results: ToolExecutionResult[] = [
        { ok: true, duration: 200 },
        { ok: true, duration: 180 },
        { ok: true, duration: 220 },
        { ok: true, duration: 190 },
        { ok: false, duration: 150, timedOut: true },
      ]

      const metrics = computeMetrics(results, { maxConcurrency: 3, actualDuration: 220 })

      console.log("\n========================================")
      console.log("computeMetrics 输出验证")
      console.log("========================================")
      console.log("输入: 5个工具 (4个成功, 1个超时)")
      console.log("并发数: 3, 实际耗时: 220ms")
      console.log("----------------------------------------")
      console.log(`avgDuration: ${metrics.avgDuration}ms (预期: 188ms)`)
      console.log(`maxDuration: ${metrics.maxDuration}ms (预期: 220ms)`)
      console.log(`minDuration: ${metrics.minDuration}ms (预期: 150ms)`)
      console.log(`successRate: ${(metrics.successRate * 100).toFixed(1)}% (预期: 80%)`)
      console.log(`timeoutCount: ${metrics.timeoutCount} (预期: 1)`)
      console.log(`parallelSpeedup: ${metrics.parallelSpeedup.toFixed(2)}x (预期: ~4.27x)`)
      console.log("========================================\n")

      expect(metrics.avgDuration).toBe(188)
      expect(metrics.maxDuration).toBe(220)
      expect(metrics.minDuration).toBe(150)
      expect(metrics.successRate).toBe(0.8)
      expect(metrics.timeoutCount).toBe(1)
      expect(metrics.parallelSpeedup).toBeGreaterThan(3)
    }),
  )

  it2.live("监控指标场景: 多工具并行执行完整指标链", () =>
    Effect.gen(function* () {
      const tools = {
        read: {
          execute: async () => {
            await Bun.sleep(50)
            return { files: [] }
          },
        },
        glob: {
          execute: async () => {
            await Bun.sleep(80)
            return { paths: [] }
          },
        },
        grep: {
          execute: async () => {
            await Bun.sleep(60)
            return { matches: [] }
          },
        },
      }

      const calls = [
        { toolCallId: "call-1", toolName: "read", input: {} },
        { toolCallId: "call-2", toolName: "glob", input: {} },
        { toolCallId: "call-3", toolName: "grep", input: {} },
      ]

      console.log("\n========================================")
      console.log("完整监控指标链测试")
      console.log("工具: read(50ms) + glob(80ms) + grep(60ms)")
      console.log("并发数: 3")
      console.log("----------------------------------------")

      const overallStart = Date.now()
      const results: ParallelExecuteResult[] = []
      const batch1Results = yield* executeToolParallel(
        calls,
        tools,
        { maxConcurrency: 3, timeoutMs: 30000 },
        new AbortController().signal,
      )
      const overallDuration = Date.now() - overallStart
      results.push(...batch1Results)

      const toolResults: ToolExecutionResult[] = results.map(r => ({
        ok: r.ok,
        duration: r.duration,
        timedOut: false,
      }))

      const metrics = computeMetrics(toolResults, { maxConcurrency: 3, actualDuration: overallDuration })
      const avgToolTime = 63
      const theoreticalSequential = calls.length * avgToolTime
      const actualSpeedup = theoreticalSequential / overallDuration

      console.log(`批次耗时: ${overallDuration}ms`)
      console.log(`理论串行: ${theoreticalSequential}ms`)
      console.log(`实际加速比: ${actualSpeedup.toFixed(2)}x`)
      console.log("----------------------------------------")
      console.log("各工具详情:")
      for (const r of results) {
        const call = calls.find(c => c.toolCallId === r.toolCallId)
        console.log(`  ${call?.toolName}: ${r.duration}ms, ${r.ok ? "✓" : "✗"}`)
      }
      console.log("----------------------------------------")
      console.log("汇总指标:")
      console.log(`  avgDuration: ${metrics.avgDuration.toFixed(1)}ms`)
      console.log(`  maxDuration: ${metrics.maxDuration}ms`)
      console.log(`  minDuration: ${metrics.minDuration}ms`)
      console.log(`  successRate: ${(metrics.successRate * 100).toFixed(0)}%`)
      console.log(`  parallelSpeedup: ${metrics.parallelSpeedup.toFixed(2)}x`)
      console.log("========================================\n")

      expect(results.length).toBe(3)
      expect(results.every(r => r.ok)).toBe(true)
      expect(overallDuration).toBeLessThan(100)
      expect(metrics.successRate).toBe(1)
      expect(actualSpeedup).toBeGreaterThan(1.5)
    }),
  )

  it2.live("监控指标: 分批执行场景 (超过最大并发数)", () =>
    Effect.gen(function* () {
      const tools = {
        api: {
          execute: async () => {
            await Bun.sleep(100)
            return { ok: true }
          },
        },
      }

      const calls = Array.from({ length: 7 }, (_, i) => ({
        toolCallId: `call-${i}`,
        toolName: "api",
        input: {},
      }))

      const maxConcurrency = 3
      const theoreticalBatches = Math.ceil(calls.length / maxConcurrency)
      const theoreticalDuration = theoreticalBatches * 100

      console.log("\n========================================")
      console.log("分批执行监控测试")
      console.log("工具数: 7, 最大并发: 3")
      console.log(`理论批次数: ${theoreticalBatches}`)
      console.log(`理论耗时: ~${theoreticalDuration}ms`)
      console.log("----------------------------------------")

      const overallStart = Date.now()
      const results = yield* executeToolParallel(
        calls,
        tools,
        { maxConcurrency, timeoutMs: 30000 },
        new AbortController().signal,
      )
      const overallDuration = Date.now() - overallStart

      const toolResults: ToolExecutionResult[] = results.map(r => ({
        ok: r.ok,
        duration: r.duration,
      }))
      const metrics = computeMetrics(toolResults, { maxConcurrency, actualDuration: overallDuration })

      console.log(`实际耗时: ${overallDuration}ms`)
      console.log(`加速比: ${(7 * 100 / overallDuration).toFixed(2)}x`)
      console.log(`效率: ${((theoreticalDuration / overallDuration) * 100).toFixed(1)}%`)
      console.log("----------------------------------------")
      console.log(`avgDuration: ${metrics.avgDuration.toFixed(1)}ms`)
      console.log(`parallelSpeedup: ${metrics.parallelSpeedup.toFixed(2)}x`)
      console.log("========================================\n")

      expect(results.length).toBe(7)
      expect(results.every(r => r.ok)).toBe(true)
      expect(overallDuration).toBeLessThan(400)
      expect(overallDuration).toBeGreaterThan(200)
      expect(metrics.parallelSpeedup).toBeGreaterThan(1.5)
    }),
  )

  it2.live("监控指标: 错误和超时场景", () =>
    Effect.gen(function* () {
      const tools = {
        success: {
          execute: async () => {
            await Bun.sleep(30)
            return { data: "ok" }
          },
        },
        error: {
          execute: async () => {
            await Bun.sleep(20)
            throw new Error("Simulated error")
          },
        },
        slow: {
          execute: async () => {
            await Bun.sleep(10)
            return { output: "done" }
          },
        },
      }

      const calls = [
        { toolCallId: "c1", toolName: "success", input: {} },
        { toolCallId: "c2", toolName: "error", input: {} },
        { toolCallId: "c3", toolName: "slow", input: {} },
      ]

      console.log("\n========================================")
      console.log("错误场景监控测试")
      console.log("工具: success + error(会失败) + slow")
      console.log("----------------------------------------")

      const results = yield* executeToolParallel(
        calls,
        tools,
        { maxConcurrency: 3, timeoutMs: 30000 },
        new AbortController().signal,
      )

      const toolResults: ToolExecutionResult[] = results.map(r => ({
        ok: r.ok,
        duration: r.duration,
        error: r.error instanceof Error ? r.error.message : undefined,
      }))
      const metrics = computeMetrics(toolResults)

      console.log("结果:")
      for (const r of results) {
        const call = calls.find(c => c.toolCallId === r.toolCallId)
        console.log(`  ${call?.toolName}: ${r.ok ? "✓" : "✗"} ${r.duration}ms`)
        if (!r.ok) console.log(`    error: ${r.error}`)
      }
      console.log("----------------------------------------")
      console.log("监控指标:")
      console.log(`  successRate: ${(metrics.successRate * 100).toFixed(0)}% (预期: 67%)`)
      console.log(`  errorCount: ${results.filter(r => !r.ok).length}`)
      console.log(`  avgDuration: ${metrics.avgDuration.toFixed(1)}ms`)
      console.log("========================================\n")

      expect(results.length).toBe(3)
      expect(results.filter(r => r.ok).length).toBe(2)
      expect(results.filter(r => !r.ok).length).toBe(1)
      expect(metrics.successRate).toBeCloseTo(0.667, 1)
    }),
  )

  it2.live("监控指标: 验证 speedup 计算的数学正确性", () =>
    Effect.gen(function* () {
      const tools = {
        dummy: {
          execute: async () => {
            await Bun.sleep(100)
            return { ok: true }
          },
        },
      }

      const calls = [
        { toolCallId: "c1", toolName: "dummy", input: {} },
        { toolCallId: "c2", toolName: "dummy", input: {} },
        { toolCallId: "c3", toolName: "dummy", input: {} },
        { toolCallId: "c4", toolName: "dummy", input: {} },
        { toolCallId: "c5", toolName: "dummy", input: {} },
        { toolCallId: "c6", toolName: "dummy", input: {} },
      ]

      console.log("\n========================================")
      console.log("speedup 数学验证")
      console.log("6个工具，每个100ms")
      console.log("并发数: 3")
      console.log("----------------------------------------")
      console.log("理论计算:")
      console.log("  串行耗时: 6 × 100ms = 600ms")
      console.log("  批次数: ceil(6/3) = 2")
      console.log("  并行耗时: 2 × 100ms = 200ms")
      console.log("  理论加速比: 600/200 = 3.00x")
      console.log("----------------------------------------")

      const overallStart = Date.now()
      const results = yield* executeToolParallel(
        calls,
        tools,
        { maxConcurrency: 3, timeoutMs: 30000 },
        new AbortController().signal,
      )
      const overallDuration = Date.now() - overallStart

      const toolResults: ToolExecutionResult[] = results.map(r => ({
        ok: r.ok,
        duration: r.duration,
        timedOut: false,
      }))

      const avgDuration = toolResults.reduce((sum, r) => sum + r.duration, 0) / toolResults.length
      const theoreticalSequential = calls.length * avgDuration
      const theoreticalParallel = Math.ceil(calls.length / 3) * avgDuration
      const manualSpeedup = theoreticalSequential / overallDuration

      console.log("实际结果:")
      console.log(`  实际耗时: ${overallDuration}ms`)
      console.log(`  平均工具耗时: ${avgDuration.toFixed(1)}ms`)
      console.log(`  manual speedup: ${manualSpeedup.toFixed(2)}x`)

      const metrics = computeMetrics(toolResults, { maxConcurrency: 3, actualDuration: overallDuration })
      console.log(`  computeMetrics speedup: ${metrics.parallelSpeedup.toFixed(2)}x`)
      console.log("========================================\n")

      expect(manualSpeedup).toBeGreaterThan(2.5)
      expect(manualSpeedup).toBeLessThan(3.5)
      expect(metrics.parallelSpeedup).toBeGreaterThan(2.5)
      expect(metrics.parallelSpeedup).toBeLessThan(3.5)
    }),
  )
})
