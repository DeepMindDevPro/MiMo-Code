import { describe, expect, test } from "bun:test"
import {
  TextNgramMonitor,
  detectRepeatedNgram,
  tokenizeForNgram,
} from "../../src/session/prompt/text-ngram-detection"

describe("tokenizeForNgram", () => {
  test("normalizes whitespace and case", () => {
    expect(tokenizeForNgram("  Hello   WORLD  ")).toEqual(["hello", "world"])
  })

  test("strips structural drawing characters but keeps words", () => {
    expect(tokenizeForNgram("│ a ├─ b └─ c │")).toEqual(["a", "b", "c"])
    expect(tokenizeForNgram("════ ║║║ ───")).toEqual([])
    expect(tokenizeForNgram("• item one • item two")).toEqual(["item", "one", "item", "two"])
  })
})

describe("detectRepeatedNgram", () => {
  test("returns false when window is too small", () => {
    expect(detectRepeatedNgram(["a", "b", "c"], 6, 3)).toBe(false)
  })

  test("detects repeated 6-gram appearing 3 times", () => {
    const gram = ["one", "two", "three", "four", "five", "six"]
    const tokens = [...gram, ...gram, ...gram]
    expect(detectRepeatedNgram(tokens, 6, 3)).toBe(true)
  })

  test("returns false when same phrase appears only twice", () => {
    const gram = ["one", "two", "three", "four", "five", "six"]
    const tokens = [...gram, ...gram]
    expect(detectRepeatedNgram(tokens, 6, 3)).toBe(false)
  })

  test("returns false when threshold is below 2", () => {
    const gram = ["one", "two", "three", "four", "five", "six"]
    expect(detectRepeatedNgram([...gram, ...gram], 6, 1)).toBe(false)
    expect(detectRepeatedNgram([...gram, ...gram], 6, 0)).toBe(false)
  })

  test("detects overlap: same n-gram at different offsets", () => {
    const tokens = ["x", "a", "b", "c", "a", "b", "c", "y"]
    expect(detectRepeatedNgram(tokens, 3, 2)).toBe(true)
  })
})

describe("TextNgramMonitor", () => {
  test("detects repetition across incremental appends", () => {
    const monitor = new TextNgramMonitor(6, 3, 500)
    const chunk = "one two three four five six "
    expect(monitor.append(chunk)).toBe(false)
    expect(monitor.append(chunk)).toBe(false)
    expect(monitor.append(chunk)).toBe(true)
  })

  test("reset clears prior repetition state", () => {
    const monitor = new TextNgramMonitor(6, 3, 500)
    const chunk = "one two three four five six "
    monitor.append(chunk)
    monitor.append(chunk)
    monitor.append(chunk)
    monitor.reset()
    expect(monitor.append(chunk)).toBe(false)
  })

  test("respects sliding window token limit", () => {
    const monitor = new TextNgramMonitor(3, 3, 10)
    const filler = Array.from({ length: 10 }, (_, i) => `f${i}`).join(" ") + " "
    const repeated = "alpha beta gamma "
    expect(monitor.append(filler + repeated + repeated + repeated)).toBe(true)
    monitor.reset()
    monitor.append(filler)
    expect(monitor.append(repeated)).toBe(false)
    expect(monitor.append(repeated)).toBe(false)
    expect(monitor.append(repeated)).toBe(true)
  })

  test("empty and whitespace-only appends are no-ops", () => {
    const monitor = new TextNgramMonitor(3, 2, 500)
    expect(monitor.append("")).toBe(false)
    expect(monitor.append("   \n\t  ")).toBe(false)
    const chunk = "alpha beta gamma "
    expect(monitor.append(chunk)).toBe(false)
    expect(monitor.append(chunk)).toBe(true)
  })

  test("reasoning and text deltas share one window", () => {
    const monitor = new TextNgramMonitor(3, 3, 500)
    const phrase = "consider this carefully "
    monitor.append(phrase)
    monitor.append(phrase)
    expect(monitor.append(phrase)).toBe(true)
  })
})
