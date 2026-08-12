import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { applyGpt55BodyTransform, stripGpt55Fields } from "../../src/provider/provider"

// Cover change #4 (GPT-5.5 strip block): field stripping, reasoning_effort
// injection (v2.1 reversal of v1 reasoning:false), and max_tokens soft-cap
// (v2.1 reversal of v1 "uncapped"). applyGpt55BodyTransform is the pure
// function the fetch-wrapper strip block calls, so this tests the real path
// without duplicating logic.

const EFFORT = "GPT55_REASONING_EFFORT"
const CAP = "GPT55_MAX_TOKENS_CAP"
let savedEffort: string | undefined
let savedCap: string | undefined

beforeEach(() => {
  savedEffort = process.env[EFFORT]
  savedCap = process.env[CAP]
  delete process.env[EFFORT]
  delete process.env[CAP]
})

afterEach(() => {
  if (savedEffort === undefined) delete process.env[EFFORT]
  else process.env[EFFORT] = savedEffort
  if (savedCap === undefined) delete process.env[CAP]
  else process.env[CAP] = savedCap
})

describe("stripGpt55Fields", () => {
  test("removes temperature/top_p/stop_sequences at root", () => {
    const out = stripGpt55Fields({
      model: "GPT-5.5",
      temperature: 0.7,
      top_p: 0.9,
      stop_sequences: ["\n"],
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
    })
    expect(out).toEqual({
      model: "GPT-5.5",
      max_tokens: 1024,
      messages: [{ role: "user", content: "hi" }],
    })
  })

  test("removes HARD-FAIL fields nested in objects", () => {
    const out = stripGpt55Fields({ a: { temperature: 1, keep: 2 }, b: 3 })
    expect(out).toEqual({ a: { keep: 2 }, b: 3 })
  })

  test("handles arrays (strips within each element)", () => {
    const out = stripGpt55Fields([{ temperature: 1, x: 2 }, { top_p: 0.5, y: 3 }])
    expect(out).toEqual([{ x: 2 }, { y: 3 }])
  })

  test("preserves non-target fields (tools, system, thinking)", () => {
    const out = stripGpt55Fields({
      system: "you are helpful",
      tools: [{ name: "bash" }],
      thinking: { type: "enabled" },
      temperature: 0.5,
    })
    expect(out.system).toBe("you are helpful")
    expect(out.tools).toEqual([{ name: "bash" }])
    expect(out.thinking).toEqual({ type: "enabled" })
    expect(out.temperature).toBeUndefined()
  })

  test("returns primitives unchanged", () => {
    expect(stripGpt55Fields("hello" as any)).toBe("hello")
    expect(stripGpt55Fields(42 as any)).toBe(42)
    expect(stripGpt55Fields(null as any)).toBe(null)
  })
})

describe("applyGpt55BodyTransform — reasoning_effort injection", () => {
  test("injects default 'high' when env unset and field absent", () => {
    const out = applyGpt55BodyTransform({ model: "GPT-5.5", messages: [] })
    expect(out.reasoning_effort).toBe("high")
  })

  test("respects GPT55_REASONING_EFFORT env override", () => {
    process.env[EFFORT] = "xhigh"
    const out = applyGpt55BodyTransform({ model: "GPT-5.5", messages: [] })
    expect(out.reasoning_effort).toBe("xhigh")
  })

  test("does NOT override an already-present reasoning_effort", () => {
    process.env[EFFORT] = "high"
    const out = applyGpt55BodyTransform({ model: "GPT-5.5", reasoning_effort: "low", messages: [] })
    expect(out.reasoning_effort).toBe("low")
  })
})

describe("applyGpt55BodyTransform — max_tokens soft-cap", () => {
  test("caps max_tokens to 128000 by default (validated streaming at 128K)", () => {
    // transform.ts maxOutputTokens returns 128000 (declared budget); strip block
    // default cap is also 128000 — validated via streaming probes (27116 deltas,
    // 1.6MB, 152s at max_tokens=128000). Non-streaming long output hits empty-
    // body, but MiMoCode agent loop uses streamText (no non-streaming gpt55
    // path), so the cap can match the declared budget.
    const out = applyGpt55BodyTransform({ model: "GPT-5.5", max_tokens: 200000, messages: [] })
    expect(out.max_tokens).toBe(128000)
  })

  test("respects GPT55_MAX_TOKENS_CAP env override (e.g. conservative 16000)", () => {
    process.env[CAP] = "16000"
    const out = applyGpt55BodyTransform({ model: "GPT-5.5", max_tokens: 128000, messages: [] })
    expect(out.max_tokens).toBe(16000)
  })

  test("does not cap when max_tokens already below cap", () => {
    const out = applyGpt55BodyTransform({ model: "GPT-5.5", max_tokens: 4096, messages: [] })
    expect(out.max_tokens).toBe(4096)
  })

  test("does not add max_tokens when absent", () => {
    const out = applyGpt55BodyTransform({ model: "GPT-5.5", messages: [] })
    expect(out.max_tokens).toBeUndefined()
  })

  test("caps even when env cap is invalid (falls back to 128000)", () => {
    process.env[CAP] = "not-a-number"
    const out = applyGpt55BodyTransform({ model: "GPT-5.5", max_tokens: 200000, messages: [] })
    expect(out.max_tokens).toBe(128000)
  })
})

describe("applyGpt55BodyTransform — combined (strip + inject + cap)", () => {
  test("full Anthropic-shaped body: strips HARD-FAIL, injects effort, caps max_tokens", () => {
    const out = applyGpt55BodyTransform({
      model: "GPT-5.5",
      max_tokens: 200000,
      temperature: 0.5,
      top_p: 0.9,
      stop_sequences: ["END"],
      system: "you are MiMoCode",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ name: "bash", input_schema: {} }],
    })
    expect(out.temperature).toBeUndefined()
    expect(out.top_p).toBeUndefined()
    expect(out.stop_sequences).toBeUndefined()
    expect(out.reasoning_effort).toBeUndefined()
    expect(out.max_tokens).toBe(128000)
    expect(out.system).toBe("you are MiMoCode")
    expect(out.messages).toEqual([{ role: "user", content: "hello" }])
    expect(out.tools).toEqual([{ name: "bash", input_schema: {} }])
  })
})
