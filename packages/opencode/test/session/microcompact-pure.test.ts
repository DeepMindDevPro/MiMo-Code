import { describe, expect, test } from "bun:test"
import {
  shouldTriggerTimeBasedMC,
  getLastAssistantTimestamp,
  estimateTokenSavings,
  COMPACTABLE_TOOL_NAMES,
  getTimeBasedMCConfig,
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
