import { test, expect, describe } from "bun:test"
import type { AssistantMessage, Message, UserMessage } from "@mimo-ai/sdk/v2"

function sumSessionTokens(messages: Message[]) {
  return messages.reduce(
    (sum, item) =>
      item.role !== "assistant"
        ? sum
        : {
            input: sum.input + item.tokens.input,
            output: sum.output + item.tokens.output + item.tokens.reasoning,
          },
    { input: 0, output: 0 },
  )
}

function userMsg(id: string): UserMessage {
  return {
    id,
    sessionID: "ses_test",
    role: "user",
    agent: "build",
    time: { created: Date.now() },
    model: { providerID: "glm52", modelID: "GLM-5.2" },
  }
}

function assistantMsg(id: string, tokens: { input: number; output: number; reasoning?: number }): AssistantMessage {
  return {
    id,
    sessionID: "ses_test",
    role: "assistant",
    agent: "build",
    modelID: "GLM-5.2",
    providerID: "glm52",
    mode: "",
    parentID: "",
    path: { cwd: "/test", root: "/test" },
    cost: 0,
    tokens: {
      input: tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning ?? 0,
      cache: { read: 0, write: 0 },
    },
    time: { created: Date.now(), completed: Date.now() },
  }
}

describe("sessionTokens reduce", () => {
  test("empty messages returns zeros", () => {
    expect(sumSessionTokens([])).toEqual({ input: 0, output: 0 })
  })

  test("only user messages returns zeros", () => {
    expect(sumSessionTokens([userMsg("u1"), userMsg("u2")])).toEqual({ input: 0, output: 0 })
  })

  test("single assistant message sums correctly", () => {
    const msgs = [userMsg("u1"), assistantMsg("a1", { input: 100, output: 50 })]
    expect(sumSessionTokens(msgs)).toEqual({ input: 100, output: 50 })
  })

  test("multiple assistant messages accumulate", () => {
    const msgs = [
      userMsg("u1"),
      assistantMsg("a1", { input: 100, output: 50 }),
      userMsg("u2"),
      assistantMsg("a2", { input: 200, output: 80 }),
    ]
    expect(sumSessionTokens(msgs)).toEqual({ input: 300, output: 130 })
  })

  test("reasoning tokens included in output", () => {
    const msgs = [assistantMsg("a1", { input: 100, output: 50, reasoning: 30 })]
    expect(sumSessionTokens(msgs)).toEqual({ input: 100, output: 80 })
  })

  test("zero-token assistant message (synthetic/streaming) adds nothing", () => {
    const msgs = [assistantMsg("a1", { input: 100, output: 50 }), assistantMsg("a2", { input: 0, output: 0 })]
    expect(sumSessionTokens(msgs)).toEqual({ input: 100, output: 50 })
  })

  test("large real-world token counts", () => {
    const msgs = [
      assistantMsg("a1", { input: 150000, output: 5000 }),
      assistantMsg("a2", { input: 160000, output: 3000 }),
      assistantMsg("a3", { input: 170000, output: 2000, reasoning: 500 }),
    ]
    expect(sumSessionTokens(msgs)).toEqual({ input: 480000, output: 10500 })
  })

  test("toLocaleString renders without NaN", () => {
    const result = sumSessionTokens([assistantMsg("a1", { input: 1234567, output: 890 })])
    expect(result.input.toLocaleString()).toBe("1,234,567")
    expect(result.output.toLocaleString()).toBe("890")
  })

  test("empty array toLocaleString renders zero", () => {
    const result = sumSessionTokens([])
    expect(result.input.toLocaleString()).toBe("0")
    expect(result.output.toLocaleString()).toBe("0")
  })
})
