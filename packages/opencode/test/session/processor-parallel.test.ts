import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { executeToolParallel } from "../../src/session/processor-executor"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

it.live("executes tools concurrently", () =>
  Effect.gen(function* () {
    const tools = {
      tool1: {
        execute: async () => {
          await Bun.sleep(100)
          return { output: "tool1" }
        },
      },
      tool2: {
        execute: async () => {
          await Bun.sleep(100)
          return { output: "tool2" }
        },
      },
    }

    const calls = [
      { toolCallId: "1", toolName: "tool1", input: {} },
      { toolCallId: "2", toolName: "tool2", input: {} },
    ]

    const startTime = Date.now()
    const results = yield* executeToolParallel(calls, tools, {
      maxConcurrency: 2,
      timeoutMs: 5000,
    }, new AbortController().signal)
    const duration = Date.now() - startTime

    expect(duration).toBeLessThan(200)
    expect(results.length).toBe(2)
    expect(results.every((r) => r.ok)).toBe(true)
  }),
)

it.live("respects maxConcurrency limit", () =>
  Effect.gen(function* () {
    let maxConcurrent = 0
    let currentConcurrent = 0

    const tools = {
      tool: {
        execute: async () => {
          currentConcurrent++
          maxConcurrent = Math.max(maxConcurrent, currentConcurrent)
          await Bun.sleep(50)
          currentConcurrent--
          return { output: "done" }
        },
      },
    }

    const calls = Array.from({ length: 4 }, (_, i) => ({
      toolCallId: String(i),
      toolName: "tool",
      input: {},
    }))

    yield* executeToolParallel(calls, tools, {
      maxConcurrency: 2,
      timeoutMs: 5000,
    }, new AbortController().signal)

    expect(maxConcurrent).toBeLessThanOrEqual(2)
  }),
)

it.live("returns error when tool has no executor", () =>
  Effect.gen(function* () {
    const tools = {
      validTool: {
        execute: async () => ({ output: "ok" }),
      },
    }

    const calls = [
      { toolCallId: "1", toolName: "validTool", input: {} },
      { toolCallId: "2", toolName: "missingTool", input: {} },
    ]

    const results = yield* executeToolParallel(calls, tools, {
      maxConcurrency: 2,
      timeoutMs: 5000,
    }, new AbortController().signal)

    expect(results.length).toBe(2)
    expect(results[0].ok).toBe(true)
    expect(results[1].ok).toBe(false)
    expect(results[1].error).toBeInstanceOf(Error)
    expect((results[1].error as Error).message).toContain("missingTool")
  }),
)

it.live("captures tool output correctly", () =>
  Effect.gen(function* () {
    const tools = {
      add: {
        execute: async (input: { a: number; b: number }) => ({
          result: input.a + input.b,
        }),
      },
    }

    const calls = [
      { toolCallId: "1", toolName: "add", input: { a: 1, b: 2 } },
      { toolCallId: "2", toolName: "add", input: { a: 3, b: 4 } },
    ]

    const results = yield* executeToolParallel(calls, tools, {
      maxConcurrency: 2,
      timeoutMs: 5000,
    }, new AbortController().signal)

    expect(results[0].ok).toBe(true)
    expect(results[0].output).toEqual({ result: 3 })
    expect(results[1].ok).toBe(true)
    expect(results[1].output).toEqual({ result: 7 })
  }),
)

it.live("includes duration in results", () =>
  Effect.gen(function* () {
    const tools = {
      slow: {
        execute: async () => {
          await Bun.sleep(50)
          return { output: "done" }
        },
      },
    }

    const calls = [
      { toolCallId: "1", toolName: "slow", input: {} },
    ]

    const results = yield* executeToolParallel(calls, tools, {
      maxConcurrency: 1,
      timeoutMs: 5000,
    }, new AbortController().signal)

    expect(results[0].duration).toBeGreaterThanOrEqual(50)
  }),
)
