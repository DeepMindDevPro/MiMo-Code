import { describe, expect, test } from "bun:test"
import {
  shouldTriggerTimeBasedMC,
  shouldTriggerSmartMC,
  getLastAssistantTimestamp,
  estimateTokenSavings,
  COMPACTABLE_TOOL_NAMES,
  getTimeBasedMCConfig,
  pressureThresholdPercent,
  realContextTokens,
} from "../../src/session/microcompact"
import type { MessageV2 } from "../../src/session/message-v2"

describe("shouldTriggerTimeBasedMC", () => {
  test("returns true when gap exceeds threshold", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "assistant" as const, time: { created: now - 6 * 60 * 1000 } }, parts: [] },
    ] as unknown as MessageV2.WithParts[]
    const result = shouldTriggerTimeBasedMC(messages)
    expect(result.trigger).toBe(true)
    expect(result.gapMinutes).toBeGreaterThanOrEqual(6)
  })

  test("returns false when gap is under threshold", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "assistant" as const, time: { created: now - 3 * 60 * 1000 } }, parts: [] },
    ] as unknown as MessageV2.WithParts[]
    const result = shouldTriggerTimeBasedMC(messages)
    expect(result.trigger).toBe(false)
  })

  test("returns false when no assistant message", () => {
    const messages = [
      { info: { role: "user" as const, time: { created: Date.now() } }, parts: [] },
    ] as unknown as MessageV2.WithParts[]
    expect(shouldTriggerTimeBasedMC(messages).trigger).toBe(false)
  })
})

describe("getLastAssistantTimestamp", () => {
  test("returns timestamp of last assistant message", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "user" as const, time: { created: now - 100 } }, parts: [] },
      { info: { role: "assistant" as const, time: { created: now - 50 } }, parts: [] },
      { info: { role: "assistant" as const, time: { created: now } }, parts: [] },
    ] as unknown as MessageV2.WithParts[]
    expect(getLastAssistantTimestamp(messages)).toBe(now)
  })

  test("returns undefined when no assistant message", () => {
    const messages = [
      { info: { role: "user" as const, time: { created: Date.now() } }, parts: [] },
    ] as unknown as MessageV2.WithParts[]
    expect(getLastAssistantTimestamp(messages)).toBeUndefined()
  })
})

describe("COMPACTABLE_TOOL_NAMES", () => {
  test("contains expected compactable tools", () => {
    const expected = ["read", "bash", "grep", "glob", "webfetch", "websearch", "edit", "write", "multiedit", "apply_patch", "codesearch"]
    for (const tool of expected) {
      expect(COMPACTABLE_TOOL_NAMES.has(tool)).toBe(true)
    }
  })

  test("does not contain stateful tools", () => {
    for (const tool of ["actor", "task", "question", "skill", "memory", "todowrite"]) {
      expect(COMPACTABLE_TOOL_NAMES.has(tool)).toBe(false)
    }
  })
})

describe("estimateTokenSavings", () => {
  test("estimates positive savings for old tool outputs", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "assistant" as const, time: { created: now - 600_000 } }, parts: [
        { type: "tool" as const, tool: "read", callID: "c1", state: { status: "completed" as const, input: {}, output: "A".repeat(1000), time: { start: 0, end: 1 } } }
      ] },
      { info: { role: "assistant" as const, time: { created: now } }, parts: [
        { type: "tool" as const, tool: "read", callID: "c2", state: { status: "completed" as const, input: {}, output: "B".repeat(1000), time: { start: 0, end: 1 } } }
      ] },
    ] as unknown as MessageV2.WithParts[]
    expect(estimateTokenSavings(messages, 1)).toBeGreaterThan(0)
  })

  test("returns 0 when all tools are recent", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "assistant" as const, time: { created: now } }, parts: [
        { type: "tool" as const, tool: "read", callID: "c1", state: { status: "completed" as const, input: {}, output: "A".repeat(1000), time: { start: 0, end: 1 } } }
      ] },
    ] as unknown as MessageV2.WithParts[]
    expect(estimateTokenSavings(messages, 1)).toBe(0)
  })
})

describe("getTimeBasedMCConfig", () => {
  test("returns default config", () => {
    const config = getTimeBasedMCConfig()
    expect(config.enabled).toBe(true)
    expect(config.gapThresholdMinutes).toBe(5)
    expect(config.keepRecent).toBe(5)
  })
})

describe("shouldTriggerSmartMC contextPressure dimension (chars vs tokens)", () => {
  // 15 compactable tools, each output 4000 chars (below the 8000-char
  // large-output threshold) = 60000 chars total ≈ 15000 tokens.
  const makeMessages = (charsPerTool: number) =>
    [
      {
        info: { role: "assistant" as const, time: { created: Date.now() } },
        parts: Array.from({ length: 15 }, (_, i) => ({
          type: "tool" as const,
          tool: "read",
          callID: `c${i}`,
          state: {
            status: "completed" as const,
            input: {},
            output: "A".repeat(charsPerTool),
            time: { start: 0, end: 1 },
          },
        })),
      },
    ] as unknown as MessageV2.WithParts[]

  test("does NOT trigger when chars/contextTokens ratio >30% but token ratio is ~10% (dimension fix)", () => {
    // 60000 chars / 150000 tokens = 40% with the OLD char-based math (would
    // trigger). After the fix: 15000 estimated tokens / 150000 = 10% → no
    // trigger, and no tool exceeds the 8000-char large-output threshold.
    const result = shouldTriggerSmartMC(makeMessages(4000), 150_000)
    expect(result.trigger).toBe(false)
    expect(result.reason).toBe("within_threshold")
  })

  test("triggers via high_context_pressure when token-estimated pressure exceeds 30%", () => {
    // 15 x 7000 chars = 105000 chars ≈ 26250 tokens vs 80000-token context
    // → 32.8% estimated pressure. Each output stays under the 8000-char
    // per-tool threshold so the trigger reason must be pressure, not
    // large_outputs.
    const result = shouldTriggerSmartMC(makeMessages(7000), 80_000)
    expect(result.trigger).toBe(true)
    expect(result.reason).toBe("high_context_pressure")
  })
})

describe("pressureThresholdPercent (window-scaled threshold)", () => {
  test("defaults to 30% when no window is given (legacy behavior)", () => {
    expect(pressureThresholdPercent()).toBe(30)
  })

  test("keeps 30% for small windows (<=250K)", () => {
    expect(pressureThresholdPercent(128_000)).toBe(30)
    expect(pressureThresholdPercent(200_000)).toBe(30)
    expect(pressureThresholdPercent(250_000)).toBe(30)
  })

  test("raises to 40% for mid windows (250K..500K)", () => {
    expect(pressureThresholdPercent(250_001)).toBe(40)
    expect(pressureThresholdPercent(400_000)).toBe(40)
    expect(pressureThresholdPercent(500_000)).toBe(40)
  })

  test("raises to 50% for large windows (>500K, e.g. GLM-5.2 1M)", () => {
    expect(pressureThresholdPercent(500_001)).toBe(50)
    expect(pressureThresholdPercent(1_000_000)).toBe(50)
  })

  test("smart MC does NOT fire at 40% pressure on a 1M window (was the 10h-plateau bug)", () => {
    // Measured regression: with the flat 30% threshold, a 1M-window session
    // at ~40% tool-output pressure compacted eagerly, plateauing at ~20%
    // window usage for 10h. With windowTokens=1M the threshold is 50%, so
    // 15 x 7999 chars ≈ 119985 chars ≈ 30000 tokens vs 75000-token context
    // → ~40% pressure must NOT trigger. Each output stays under the
    // 8000-char per-tool threshold so only the pressure path is exercised.
    const messages = [
      {
        info: { role: "assistant" as const, time: { created: Date.now() } },
        parts: Array.from({ length: 15 }, (_, i) => ({
          type: "tool" as const,
          tool: "read",
          callID: `c${i}`,
          state: {
            status: "completed" as const,
            input: {},
            output: "A".repeat(7_999),
            time: { start: 0, end: 1 },
          },
        })),
      },
    ] as unknown as MessageV2.WithParts[]
    // 29996/75000 ≈ 39.99% — below the 50% threshold for a 1M window but
    // above the legacy 30%, so this isolates the window-scaling behavior.
    const large = shouldTriggerSmartMC(messages, 75_000, 1_000_000)
    expect(large.trigger).toBe(false)
    expect(large.reason).toBe("within_threshold")
    // Same pressure on a small window still fires (no regression there).
    const small = shouldTriggerSmartMC(messages, 75_000, 200_000)
    expect(small.trigger).toBe(true)
    expect(small.reason).toBe("high_context_pressure")
  })
})

describe("realContextTokens (true window occupancy)", () => {
  const base = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

  test("prefers the provider-reported total when present", () => {
    expect(realContextTokens({ ...base, input: 800, cache: { read: 199_000, write: 500 }, total: 200_300 })).toBe(200_300)
  })

  test("sums all buckets when total is absent (the tokens.input bug)", () => {
    // Measured: tokens.input ≈ 400–1000 with a warm cache while real
    // occupancy was ~200K. Summing all buckets recovers the true figure.
    expect(
      realContextTokens({ input: 800, output: 2_000, reasoning: 1_000, cache: { read: 195_000, write: 1_200 } }),
    ).toBe(200_000)
  })

  test("is never dominated by the non-cached slice alone", () => {
    const tokens = { input: 600, output: 0, reasoning: 0, cache: { read: 180_000, write: 0 } }
    expect(realContextTokens(tokens)).toBeGreaterThan(tokens.input * 100)
  })
})
