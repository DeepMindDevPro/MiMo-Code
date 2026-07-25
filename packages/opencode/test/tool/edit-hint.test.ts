import { describe, expect, test } from "bun:test"
import { replace } from "../../src/tool/edit"

describe("findSimilarBlock via replace not_found hint", () => {
  test("returns closest block in error message when old_string drifted", () => {
    const file = [
      "# Title",
      "",
      "## Section A",
      "old line one with typo",
      "old line two",
      "old line three",
      "",
      "## Section B",
      "other content",
    ].join("\n")

    const drifted = ["old line one with a different word", "old line two", "old line three"].join("\n")

    expect(() => replace(file, drifted, "new")).toThrow(/closest matching block/)
  })

  test("hint contains the actual current content", () => {
    const file = ["line alpha", "line beta", "line gamma"].join("\n")
    const drifted = ["line alpah", "line beta", "line gamma"].join("\n")

    expect(() => replace(file, drifted, "new")).toThrow(/line alpha/)
  })

  test("no hint when nothing is remotely similar (below threshold)", () => {
    const file = ["completely unrelated content here", "another distinct line"].join("\n")
    const old = ["xyz qwerty totally different", "asdf zxcv nothing matches"].join("\n")

    expect(() => replace(file, old, "new")).toThrow()
    expect(() => replace(file, old, "new")).not.toThrow(/closest matching block/)
  })

  test("single-line old_string gets hint from best matching line", () => {
    const file = ["const foo = 42", "const bar = 99", "const baz = 13"].join("\n")
    const drifted = "const barr = 99"

    expect(() => replace(file, drifted, "new")).toThrow(/const bar = 99/)
  })

  test("hint is truncated when similar block exceeds 2000 chars", () => {
    const longLine = "x".repeat(800)
    const file = [longLine, longLine, longLine].join("\n")
    const drifted = [longLine.slice(0, 790) + "y", longLine, longLine].join("\n")

    expect(() => replace(file, drifted, "new")).toThrow(/truncated/)
  })
})

describe("replace existing behavior unaffected", () => {
  test("exact match still replaces", () => {
    const file = "hello world\nfoo bar"
    expect(replace(file, "hello world", "hi there")).toBe("hi there\nfoo bar")
  })

  test("identical old/new still throws identical error (no hint)", () => {
    expect(() => replace("abc", "abc", "abc")).toThrow(/identical/)
  })

  test("multiple matches still throws multiple error", () => {
    const file = "dup\ndup\n"
    expect(() => replace(file, "dup", "x")).toThrow(/multiple matches/)
  })
})
