import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { executeToolParallel } from "../../src/session/processor-executor"
import { computeMetrics, type ToolExecutionResult } from "../../src/session/processor-metrics"

describe("parallel tool execution benchmark", () => {
  const TOOL_DELAY_MS = 100
  const NUM_TOOLS = 6

  function createMockTools(count: number) {
    const tools: Record<string, { execute: Function }> = {}
    for (let i = 0; i < count; i++) {
      const idx = i
      tools[`tool${idx}`] = {
        execute: async () => {
          await Bun.sleep(TOOL_DELAY_MS)
          return { output: `result${idx}` }
        },
      }
    }
    return tools
  }

  function createCalls(count: number) {
    return Array.from({ length: count }, (_, i) => ({
      toolCallId: String(i),
      toolName: `tool${i}`,
      input: {},
    }))
  }

  async function runSerial(calls: any[], tools: Record<string, { execute: Function }>) {
    const results: Array<{ ok: boolean; duration: number }> = []
    for (const call of calls) {
      const start = Date.now()
      try {
        await tools[call.toolName].execute(call.input, {
          toolCallId: call.toolCallId,
          messages: [],
          abortSignal: new AbortController().signal,
        })
        results.push({ ok: true, duration: Date.now() - start })
      } catch (e) {
        results.push({ ok: false, duration: Date.now() - start })
      }
    }
    return results
  }

  async function runParallel(calls: any[], tools: Record<string, { execute: Function }>, maxConcurrency: number) {
    const results = await Effect.runPromise(
      executeToolParallel(calls, tools, { maxConcurrency, timeoutMs: 10000 }, new AbortController().signal),
    )
    return results.map((r: { toolCallId: string; ok: boolean; duration: number }) => ({
      ok: r.ok,
      duration: r.duration,
    }))
  }

  test("PARALLEL: 6 tools @ 100ms each - concurrency=3", async () => {
    const tools = createMockTools(NUM_TOOLS)
    const calls = createCalls(NUM_TOOLS)

    const startTime = Date.now()
    const results = await runParallel(calls, tools, 3)
    const parallelDuration = Date.now() - startTime

    const metrics = computeMetrics(results)

    console.log("=== PARALLEL EXECUTION (concurrency=3) ===")
    console.log(`Total tools: ${NUM_TOOLS}`)
    console.log(`Expected serial: ${NUM_TOOLS * TOOL_DELAY_MS}ms`)
    console.log(`Actual parallel duration: ${parallelDuration}ms`)
    console.log(`Speedup: ${((NUM_TOOLS * TOOL_DELAY_MS) / parallelDuration).toFixed(2)}x`)
    console.log(`Metrics: avg=${metrics.avgDuration.toFixed(0)}ms, max=${metrics.maxDuration}ms, speedup=${metrics.parallelSpeedup.toFixed(2)}x`)
    console.log("")

    expect(metrics.successRate).toBe(1)
    expect(parallelDuration).toBeLessThan(NUM_TOOLS * TOOL_DELAY_MS * 0.7)
  })

  test("PARALLEL: 6 tools @ 100ms each - concurrency=6 (full parallel)", async () => {
    const tools = createMockTools(NUM_TOOLS)
    const calls = createCalls(NUM_TOOLS)

    const startTime = Date.now()
    const results = await runParallel(calls, tools, 6)
    const parallelDuration = Date.now() - startTime

    const metrics = computeMetrics(results)

    console.log("=== PARALLEL EXECUTION (concurrency=6) ===")
    console.log(`Total tools: ${NUM_TOOLS}`)
    console.log(`Expected serial: ${NUM_TOOLS * TOOL_DELAY_MS}ms`)
    console.log(`Actual parallel duration: ${parallelDuration}ms`)
    console.log(`Speedup: ${((NUM_TOOLS * TOOL_DELAY_MS) / parallelDuration).toFixed(2)}x`)
    console.log(`Metrics: avg=${metrics.avgDuration.toFixed(0)}ms, max=${metrics.maxDuration}ms, speedup=${metrics.parallelSpeedup.toFixed(2)}x`)
    console.log("")

    expect(metrics.successRate).toBe(1)
    expect(parallelDuration).toBeLessThan(TOOL_DELAY_MS * 1.5)
  })

  test("SERIAL vs PARALLEL: full comparison with 8 tools", async () => {
    const NUM = 8
    const tools = createMockTools(NUM)
    const calls = createCalls(NUM)

    console.log("=== SERIAL vs PARALLEL COMPARISON ===")
    console.log(`Tool delay: ${TOOL_DELAY_MS}ms each`)
    console.log(`Total tools: ${NUM}`)
    console.log("")

    // Run serial
    const serialStart = Date.now()
    const serialResults = await runSerial(calls, tools)
    const serialDuration = Date.now() - serialStart
    const serialMetrics = computeMetrics(serialResults)

    console.log("SERIAL execution:")
    console.log(`  Duration: ${serialDuration}ms`)
    console.log(`  Success: ${serialMetrics.successRate * 100}%`)
    console.log("")

    // Run parallel with concurrency=3
    const parallel3Start = Date.now()
    const parallel3Results = await runParallel(calls, tools, 3)
    const parallel3Duration = Date.now() - parallel3Start
    const parallel3Metrics = computeMetrics(parallel3Results)

    console.log("PARALLEL (concurrency=3):")
    console.log(`  Duration: ${parallel3Duration}ms`)
    console.log(`  Speedup vs serial: ${(serialDuration / parallel3Duration).toFixed(2)}x`)
    console.log(`  Success: ${parallel3Metrics.successRate * 100}%`)
    console.log("")

    // Run parallel with concurrency=8 (full)
    const parallel8Start = Date.now()
    const parallel8Results = await runParallel(calls, tools, 8)
    const parallel8Duration = Date.now() - parallel8Start
    const parallel8Metrics = computeMetrics(parallel8Results)

    console.log("PARALLEL (concurrency=8, full):")
    console.log(`  Duration: ${parallel8Duration}ms`)
    console.log(`  Speedup vs serial: ${(serialDuration / parallel8Duration).toFixed(2)}x`)
    console.log(`  Success: ${parallel8Metrics.successRate * 100}%`)
    console.log("")

    console.log("=== SUMMARY ===")
    console.log(`Serial:              ${serialDuration}ms`)
    console.log(`Parallel (3):        ${parallel3Duration}ms (${(serialDuration / parallel3Duration).toFixed(2)}x faster)`)
    console.log(`Parallel (8):        ${parallel8Duration}ms (${(serialDuration / parallel8Duration).toFixed(2)}x faster)`)
    console.log("")

    // Assertions
    expect(serialMetrics.successRate).toBe(1)
    expect(parallel3Metrics.successRate).toBe(1)
    expect(parallel8Metrics.successRate).toBe(1)

    // Serial should take ~N * delay
    expect(serialDuration).toBeGreaterThan(NUM * TOOL_DELAY_MS * 0.9)

    // Parallel should be significantly faster
    expect(parallel3Duration).toBeLessThan(serialDuration * 0.5)
    expect(parallel8Duration).toBeLessThan(serialDuration * 0.2)
  })

  test("PARALLEL: mixed duration tools", async () => {
    const tools = {
      fast1: { execute: async () => { await Bun.sleep(50); return "fast1" } },
      slow1: { execute: async () => { await Bun.sleep(200); return "slow1" } },
      fast2: { execute: async () => { await Bun.sleep(50); return "fast2" } },
      slow2: { execute: async () => { await Bun.sleep(200); return "slow2" } },
    }

    const calls = [
      { toolCallId: "1", toolName: "fast1", input: {} },
      { toolCallId: "2", toolName: "slow1", input: {} },
      { toolCallId: "3", toolName: "fast2", input: {} },
      { toolCallId: "4", toolName: "slow2", input: {} },
    ]

    console.log("=== MIXED DURATION TOOLS ===")
    console.log("2x fast(50ms) + 2x slow(200ms) @ concurrency=2")
    console.log("")

    const start = Date.now()
    const results = await runParallel(calls, tools, 2)
    const duration = Date.now() - start
    const metrics = computeMetrics(results)

    console.log(`Total duration: ${duration}ms`)
    console.log(`Expected if sequential: 500ms`)
    console.log(`Expected if 2-way parallel: ~250ms`)
    console.log(`Speedup: ${(500 / duration).toFixed(2)}x`)
    console.log("")

    expect(metrics.successRate).toBe(1)
    expect(duration).toBeGreaterThan(200) // At least the slowest tool
    expect(duration).toBeLessThan(300) // But much less than sequential 500ms
  })
})
