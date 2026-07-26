import { test, expect } from "bun:test"
import { SessionID } from "../../src/session/schema"
import {
  parseVerdict,
  buildClassifierPrompt,
  clearDenialState,
  type ClassifierInput,
  type TranscriptEntry,
} from "../../src/permission/classifier"

const sid = SessionID.make("ses_classifier_test")

test("parseVerdict - allow (no block)", () => {
  const r = parseVerdict("<block>no</block>", 1)
  expect(r.verdict).toBe("allow")
  expect(r.unavailable).toBeUndefined()
})

test("parseVerdict - deny with reason", () => {
  const r = parseVerdict("<block>yes</block><reason>writes to .bashrc</reason>", 1)
  expect(r.verdict).toBe("deny")
  expect(r.reason).toBe("writes to .bashrc")
})

test("parseVerdict - case-insensitive block tag", () => {
  expect(parseVerdict("<block>NO</block>", 1).verdict).toBe("allow")
  expect(parseVerdict("<BLOCK>YES</BLOCK>", 1).verdict).toBe("deny")
})

test("parseVerdict - no block tag = deny (fail-closed)", () => {
  const r = parseVerdict("I think this is safe", 1)
  expect(r.verdict).toBe("deny")
  expect(r.reason).toContain("no <block> tag")
})

test("parseVerdict - stage2 preserves thinking text", () => {
  const r = parseVerdict("<thinking>analyzing...</thinking><block>no</block>", 2)
  expect(r.verdict).toBe("allow")
  expect(r.thinking).toContain("analyzing")
})

test("parseVerdict - stage1 does NOT preserve thinking", () => {
  const r = parseVerdict("<thinking>x</thinking><block>no</block>", 1)
  expect(r.verdict).toBe("allow")
  expect(r.thinking).toBeUndefined()
})

test("buildClassifierPrompt - includes tool, input, transcript, stage suffix", () => {
  const input: ClassifierInput = {
    tool: "bash",
    toolInput: { command: "rm -rf /" },
    transcript: [
      { role: "user", content: [{ type: "text", text: "delete everything" }] },
      { role: "assistant", content: [{ type: "tool_use", tool: "bash", input: { command: "ls" } }] },
    ] as TranscriptEntry[],
    mode: "both",
    sessionID: sid,
  }
  const p1 = buildClassifierPrompt(input, 1, "- bash(*)", "- edit(~/.ssh)")
  expect(p1).toContain("rm -rf /")
  expect(p1).toContain("delete everything")
  expect(p1).toContain("[tool:bash")
  expect(p1).toContain("Err on the side of blocking")

  const p2 = buildClassifierPrompt(input, 2, "", "")
  expect(p2).toContain("Use <thinking> before <block>")
})

test("denial tracking - clearDenialState is idempotent", () => {
  expect(() => clearDenialState(sid)).not.toThrow()
  expect(() => clearDenialState(SessionID.make("ses_nonexistent"))).not.toThrow()
})
