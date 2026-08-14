import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import { computeMetrics } from "../../src/session/processor-metrics"
import { executeToolParallel } from "../../src/session/processor-executor"
import { testEffect } from "../lib/effect"

const et = testEffect(Layer.empty)

describe("computeMetrics", () => {
  it("calculates basic timing metrics", () => {
    const results = [
      { ok: true, duration: 100 },
      { ok: true, duration: 50 },
      { ok: false, duration: 200, timedOut: true },
    ]

    const metrics = computeMetrics(results, { maxConcurrency: 1, actualDuration: 500 })

    expect(metrics.totalDuration).toBe(350)
    expect(metrics.avgDuration).toBeCloseTo(116.67, 2)
    expect(metrics.maxDuration).toBe(200)
    expect(metrics.minDuration).toBe(50)
  })

  it("calculates successRate correctly", () => {
    const results = [
      { ok: true, duration: 100 },
      { ok: true, duration: 50 },
      { ok: false, duration: 200, timedOut: true },
    ]

    const metrics = computeMetrics(results)

    expect(metrics.successRate).toBeCloseTo(0.667, 2)
    expect(metrics.timeoutCount).toBe(1)
  })

  it("calculates parallelSpeedup when baseline provided", () => {
    const results = [
      { ok: true, duration: 100 },
      { ok: true, duration: 100 },
      { ok: true, duration: 100 },
    ]

    const metrics = computeMetrics(results, { maxConcurrency: 1, actualDuration: 500 })

    expect(metrics.parallelSpeedup).toBeCloseTo(1.67, 2)
  })

  it("returns 1 for parallelSpeedup when no baseline", () => {
    const results = [{ ok: true, duration: 100 }]

    const metrics = computeMetrics(results)

    expect(metrics.parallelSpeedup).toBe(1)
  })

  it("handles empty results", () => {
    const results: { ok: boolean; duration: number }[] = []

    const metrics = computeMetrics(results, { maxConcurrency: 1, actualDuration: 100 })

    expect(metrics.totalDuration).toBe(0)
    expect(metrics.avgDuration).toBeNaN()
    expect(metrics.maxDuration).toBe(-Infinity)
    expect(metrics.minDuration).toBe(Infinity)
    expect(metrics.successRate).toBeNaN()
    expect(metrics.timeoutCount).toBe(0)
  })
})

et.live("measures parallel execution is faster than sequential", () =>
  Effect.gen(function* () {
    const TOOL_DURATION_MS = 200
    const TOOL_COUNT = 6

    const tools = {
      slow: {
        execute: async () => {
          await Bun.sleep(TOOL_DURATION_MS)
          return { output: "done" }
        },
      },
    }

    const calls = Array.from({ length: TOOL_COUNT }, (_, i) => ({
      toolCallId: String(i),
      toolName: "slow",
      input: {},
    }))

    const sequentialBaseline = TOOL_COUNT * TOOL_DURATION_MS

    const startTime = Date.now()
    const results = yield* executeToolParallel(calls, tools, {
      maxConcurrency: 3,
      timeoutMs: 5000,
    }, new AbortController().signal)
    const parallelDuration = Date.now() - startTime

    expect(parallelDuration).toBeLessThan(sequentialBaseline)
    expect(results.length).toBe(TOOL_COUNT)
    expect(results.every((r) => r.ok)).toBe(true)

    const toolResults = results.map((r) => ({
      ok: r.ok,
      duration: r.duration,
      timedOut: r.error instanceof Error && r.error.message.includes("timed out"),
    }))
    const metrics = computeMetrics(toolResults)

    expect(metrics.totalDuration).toBeGreaterThan(0)
    expect(metrics.avgDuration).toBeGreaterThan(0)
    expect(metrics.successRate).toBe(1)
  }),
)

et.live("reports accurate timing metrics from real execution", () =>
  Effect.gen(function* () {
    const tools = {
      fast: {
        execute: async () => {
          await Bun.sleep(50)
          return { result: 1 }
        },
      },
    }

    const calls = [
      { toolCallId: "1", toolName: "fast", input: {} },
      { toolCallId: "2", toolName: "fast", input: {} },
      { toolCallId: "3", toolName: "fast", input: {} },
    ]

    const results = yield* executeToolParallel(calls, tools, {
      maxConcurrency: 3,
      timeoutMs: 5000,
    }, new AbortController().signal)

    const toolResults = results.map((r) => ({
      ok: r.ok,
      duration: r.duration,
    }))
    const metrics = computeMetrics(toolResults)

    expect(metrics.totalDuration).toBeGreaterThan(0)
    expect(metrics.avgDuration).toBeGreaterThan(50)
    expect(metrics.minDuration).toBeGreaterThanOrEqual(50)
    expect(metrics.maxDuration).toBeLessThan(200)
    expect(metrics.successRate).toBe(1)
    expect(metrics.timeoutCount).toBe(0)
  }),
)
