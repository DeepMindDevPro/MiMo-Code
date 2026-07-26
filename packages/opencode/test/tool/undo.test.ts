import { describe, test, expect } from "bun:test"
import { collectPatchesToRevert } from "../../src/tool/undo"
import type { MessageV2 } from "../../src/session/message-v2"
import type { SessionID, MessageID, PartID } from "../../src/session/schema"

// Minimal mock builders. collectPatchesToRevert only reads msg.info.id and
// msg.parts, so we construct just enough to satisfy the type.
const sid = "ses_test" as SessionID

function mkMsg(id: string, parts: { type: string; id: string; hash?: string; files?: string[] }[]): MessageV2.WithParts {
  return {
    info: { id: id as MessageID, role: "assistant", sessionID: sid, agent: "main" } as MessageV2.Info,
    parts: parts.map((p) => {
      const base = { id: p.id as PartID, sessionID: sid, messageID: id as MessageID }
      if (p.type === "patch") return { ...base, type: "patch", hash: p.hash!, files: p.files! }
      if (p.type === "text") return { ...base, type: "text", text: "x" }
      return { ...base, type: "step-start", snapshot: "snap" }
    }) as MessageV2.Part[],
  }
}

describe("collectPatchesToRevert (pure)", () => {
  test("empty messages -> no patches", () => {
    expect(collectPatchesToRevert([], "m1")).toEqual([])
  })

  test("messageID not found -> no patches", () => {
    const msgs = [mkMsg("m1", [{ type: "patch", id: "p1", hash: "h1", files: ["/a"] }])]
    expect(collectPatchesToRevert(msgs, "nonexistent")).toEqual([])
  })

  test("collects patch from target messageID onward (single message)", () => {
    const msgs = [mkMsg("m1", [{ type: "patch", id: "p1", hash: "h1", files: ["/a", "/b"] }])]
    const result = collectPatchesToRevert(msgs, "m1")
    expect(result).toEqual([{ hash: "h1", files: ["/a", "/b"] }])
  })

  test("collects patches across multiple messages from target onward", () => {
    const msgs = [
      mkMsg("m1", [{ type: "patch", id: "p1", hash: "h1", files: ["/a"] }]),
      mkMsg("m2", [
        { type: "text", id: "t1" },
        { type: "patch", id: "p2", hash: "h2", files: ["/b"] },
      ]),
      mkMsg("m3", [{ type: "patch", id: "p3", hash: "h3", files: ["/c"] }]),
    ]
    const result = collectPatchesToRevert(msgs, "m2")
    expect(result).toEqual([
      { hash: "h2", files: ["/b"] },
      { hash: "h3", files: ["/c"] },
    ])
  })

  test("skips messages before target messageID", () => {
    const msgs = [
      mkMsg("m1", [{ type: "patch", id: "p1", hash: "h1", files: ["/a"] }]),
      mkMsg("m2", [{ type: "patch", id: "p2", hash: "h2", files: ["/b"] }]),
    ]
    const result = collectPatchesToRevert(msgs, "m2")
    expect(result).toEqual([{ hash: "h2", files: ["/b"] }])
    // m1's patch must NOT be included
    expect(result.find((p) => p.hash === "h1")).toBeUndefined()
  })

  test("collects patches from target partID within a message onward", () => {
    const msgs = [
      mkMsg("m1", [
        { type: "patch", id: "p1", hash: "h1", files: ["/a"] },
        { type: "text", id: "t1" },
        { type: "patch", id: "p2", hash: "h2", files: ["/b"] },
      ]),
      mkMsg("m2", [{ type: "patch", id: "p3", hash: "h3", files: ["/c"] }]),
    ]
    // Start from p2 within m1: should include p2 + m2's p3, but NOT p1
    const result = collectPatchesToRevert(msgs, "m1", "p2")
    expect(result).toEqual([
      { hash: "h2", files: ["/b"] },
      { hash: "h3", files: ["/c"] },
    ])
    expect(result.find((p) => p.hash === "h1")).toBeUndefined()
  })

  test("partID not found within target message -> no patches", () => {
    const msgs = [mkMsg("m1", [{ type: "patch", id: "p1", hash: "h1", files: ["/a"] }])]
    expect(collectPatchesToRevert(msgs, "m1", "nonexistent-part")).toEqual([])
  })

  test("target message with no patch parts -> collects from later messages", () => {
    const msgs = [
      mkMsg("m1", [{ type: "text", id: "t1" }]),
      mkMsg("m2", [{ type: "patch", id: "p1", hash: "h1", files: ["/a"] }]),
    ]
    const result = collectPatchesToRevert(msgs, "m1")
    expect(result).toEqual([{ hash: "h1", files: ["/a"] }])
  })

  test("dedupes nothing — keeps all patches even if same file", () => {
    const msgs = [
      mkMsg("m1", [{ type: "patch", id: "p1", hash: "h1", files: ["/a"] }]),
      mkMsg("m2", [{ type: "patch", id: "p2", hash: "h2", files: ["/a"] }]),
    ]
    const result = collectPatchesToRevert(msgs, "m1")
    expect(result).toHaveLength(2)
    expect(result[0]!.files).toEqual(["/a"])
    expect(result[1]!.files).toEqual(["/a"])
  })

  test("ignores non-patch parts (text, step-start, snapshot)", () => {
    const msgs = [
      mkMsg("m1", [
        { type: "step-start", id: "s1" },
        { type: "patch", id: "p1", hash: "h1", files: ["/a"] },
        { type: "text", id: "t1" },
      ]),
    ]
    const result = collectPatchesToRevert(msgs, "m1")
    expect(result).toEqual([{ hash: "h1", files: ["/a"] }])
  })
})
