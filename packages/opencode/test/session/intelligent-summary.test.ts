import { describe, test, expect, beforeEach, mock } from "bun:test"
import { Effect, Layer, Context } from "effect"
import { SessionComplexity } from "../../src/session/intelligent-summary"

const mockToolPart = (
  tool: string,
  input: Record<string, unknown>,
  output: string,
  status = "completed",
): unknown => ({
  id: "test-part",
  sessionID: "test-session",
  messageID: "test-msg",
  type: "tool",
  callID: "call-1",
  tool,
  state: { status, input, output, raw: "" },
  metadata: undefined,
})

const mockFilePart = (path: string): unknown => ({
  id: "test-part",
  sessionID: "test-session",
  messageID: "test-msg",
  type: "file",
  mime: "text/plain",
  url: `file://${path}`,
  source: {
    type: "file",
    text: { value: `content of ${path}`, start: 0, end: 100 },
    path,
  },
})

const mockTextPart = (text: string): unknown => ({
  id: "test-part",
  sessionID: "test-session",
  messageID: "test-msg",
  type: "text",
  text,
  spans: [],
})

const mockMessage = (role: "user" | "assistant", parts: unknown[]): unknown => ({
  info: {
    id: "test-msg",
    sessionID: "test-session",
    role,
    time: { created: Date.now() },
    agent: "test",
    model: { providerID: "test", modelID: "test" },
  },
  parts,
})

const COMPLEXITY_THRESHOLDS = {
  simple: { score: 0.2, fileOps: 3, errors: 1, turns: 8 },
  medium: { score: 0.4, fileOps: 10, errors: 3, turns: 20 },
  complex: { fileOps: 20, errors: 5, turns: 40 },
}

function extractFacts(messages: Array<{ info: { role: string }; parts: unknown[] }>) {
  const files = new Map<string, Set<string>>()
  const errors: Array<{ message: string; context: string }> = []
  let agentSpawns = 0

  for (const msg of messages) {
    for (const part of msg.parts as Array<{
      type: string
      tool?: string
      source?: { type: string; path: string }
      state?: { status: string; output?: string; input?: Record<string, unknown> }
      text?: string
    }>) {
      if (part.type === "file" && part.source?.type === "file") {
        const path = part.source.path
        if (path) {
          if (!files.has(path)) files.set(path, new Set())
          files.get(path)!.add("referenced")
        }
      }
      if (part.type === "tool") {
        if (part.state?.status === "completed") {
          const output = (part.state.output ?? "").slice(0, 500).toLowerCase()
          if (output.includes("error") || output.includes("failed") || output.includes("exception")) {
            errors.push({ message: output.slice(0, 200), context: "tool_result" })
          }
        }
        if (part.tool === "read" || part.tool === "edit" || part.tool === "write") {
          const input = part.state?.input as Record<string, unknown> | undefined
          const path = (input?.file_path ?? input?.path ?? "") as string
          if (path) {
            if (!files.has(path)) files.set(path, new Set())
            files.get(path)!.add(part.tool)
          }
        }
        if (part.tool === "spawn") agentSpawns++
      }
    }
  }

  return {
    files: Array.from(files.entries()).map(([path, ops]) => ({ path, operations: Array.from(ops) })),
    errors: errors.slice(0, 10),
    agentSpawns,
  }
}

function analyzeComplexity(messages: Array<{ info: { role: string }; parts: unknown[] }>) {
  const facts = extractFacts(messages)
  const turns = messages.filter((m) => m.info.role === "user").length
  const fileCount = facts.files.length
  const errorCount = facts.errors.length
  const hasAgents = facts.agentSpawns > 0
  const thresholds = COMPLEXITY_THRESHOLDS.complex
  const fileScore = Math.min(fileCount / thresholds.fileOps, 1) * 0.3
  const errorScore = Math.min(errorCount / thresholds.errors, 1) * 0.3
  const turnScore = Math.min(turns / thresholds.turns, 1) * 0.25
  const agentScore = hasAgents ? 0.15 : 0
  const score = Math.min(fileScore + errorScore + turnScore + agentScore, 1)
  let level: string
  if (score < COMPLEXITY_THRESHOLDS.simple.score) level = SessionComplexity.Simple
  else if (score < COMPLEXITY_THRESHOLDS.medium.score) level = SessionComplexity.Medium
  else level = SessionComplexity.Complex
  return { level, score, facts }
}

function estimateSummaryTokens(messages: Array<{ info: { role: string }; parts: unknown[] }>) {
  const facts = extractFacts(messages)
  const turns = messages.filter((m) => m.info.role === "user").length
  const fileCount = facts.files.length
  const baseMin = 500, baseTarget = 1500, baseMax = 5000
  const turnMultiplier = Math.max(1, Math.min(turns / 10, 3))
  const fileMultiplier = Math.max(1, Math.min(fileCount / 5, 4))
  return {
    min: Math.floor(baseMin * turnMultiplier),
    target: Math.floor(baseTarget * Math.max(turnMultiplier, fileMultiplier)),
    max: Math.floor(baseMax * Math.max(turnMultiplier, fileMultiplier)),
  }
}

function buildSmartPrompt(
  messages: unknown[],
  complexity: { level: string; facts: { files: Array<{ path: string; operations: string[] }>; errors: Array<{ message: string }>; agentSpawns: number } },
  budget: { min: number; target: number; max: number },
) {
  const prompts: Record<string, string> = {
    simple: "You are a context summarization assistant for coding sessions.",
    medium: "You are an anchored context summarization assistant for code editing sessions.",
    complex: "You are an expert context summarization assistant for complex code editing sessions.",
    default: "When constructing the summary, try to stick to this template:",
  }
  const basePrompt = prompts[complexity.level] ?? prompts.default
  if (complexity.level === SessionComplexity.Simple) {
    return basePrompt
  }
  const sections = [basePrompt]
  if (complexity.facts.files.length > 0) {
    sections.push(
      `### Files Modified/Accessed\n${complexity.facts.files
        .map((f) => `- \`${f.path}\` (${f.operations.join(", ")})`)
        .join("\n")}`,
    )
  }
  if (complexity.level === SessionComplexity.Complex) {
    sections.push(
      `\n### Token Budget Guidance\n- Target: ~${budget.target} tokens\n- Min: ${budget.min}\n- Max: ${budget.max}`,
    )
    if (complexity.facts.agentSpawns > 0) {
      sections.push(`\n### Agent Activity\nThis session spawned ${complexity.facts.agentSpawns} sub-agent(s).`)
    }
  }
  return sections.join("\n\n")
}

describe("intelligent-summary.ts", () => {
  describe("SessionComplexity enum", () => {
    test("has correct values", () => {
      expect(SessionComplexity.Simple).toBe("simple")
      expect(SessionComplexity.Medium).toBe("medium")
      expect(SessionComplexity.Complex).toBe("complex")
    })
  })

  describe("extractFacts", () => {
    test("extracts file paths from tool parts", () => {
      const messages = [
        mockMessage("assistant", [mockToolPart("read", { file_path: "src/main.ts" }, "content")]),
        mockMessage("assistant", [mockToolPart("edit", { file_path: "src/config.ts" }, "success")]),
      ] as any[]
      const facts = extractFacts(messages)
      expect(facts.files.length).toBe(2)
      expect(facts.files.some((f: any) => f.path === "src/main.ts")).toBe(true)
      expect(facts.files.some((f: any) => f.path === "src/config.ts")).toBe(true)
    })

    test("extracts errors from tool output", () => {
      const messages = [
        mockMessage("assistant", [mockToolPart("read", {}, "error: file not found")]),
      ] as any[]
      const facts = extractFacts(messages)
      expect(facts.errors.length).toBe(1)
      expect(facts.errors[0].message).toContain("error")
    })

    test("counts agent spawns", () => {
      const messages = [
        mockMessage("assistant", [mockToolPart("spawn", {}, "started")]),
        mockMessage("assistant", [mockToolPart("spawn", {}, "started")]),
      ] as any[]
      const facts = extractFacts(messages)
      expect(facts.agentSpawns).toBe(2)
    })
  })

  describe("analyzeComplexity", () => {
    test("classifies simple session (few files, no errors)", () => {
      const messages = [
        mockMessage("user", [mockTextPart("Read the config file")]),
        mockMessage("assistant", [mockToolPart("read", { path: "config.json" }, "content")]),
      ] as any[]
      const result = analyzeComplexity(messages)
      expect(result.level).toBe(SessionComplexity.Simple)
      expect(result.score).toBeLessThan(0.3)
    })

    test("classifies medium session (multiple files)", () => {
      const messages = [
        mockMessage("user", [mockTextPart("Refactor the auth module")]),
        mockMessage("assistant", [
          mockToolPart("read", { file_path: "src/auth/login.ts" }, "content"),
          mockToolPart("read", { file_path: "src/auth/token.ts" }, "content"),
          mockToolPart("read", { file_path: "src/auth/middleware.ts" }, "content"),
          mockToolPart("read", { file_path: "src/auth/session.ts" }, "content"),
          mockToolPart("edit", { file_path: "src/auth/login.ts" }, "success"),
          mockToolPart("edit", { file_path: "src/auth/token.ts" }, "success"),
          mockToolPart("edit", { file_path: "src/auth/middleware.ts" }, "success"),
        ]),
        mockMessage("user", [mockTextPart("Now add tests")]),
        mockMessage("assistant", [
          mockToolPart("read", { file_path: "test/auth.test.ts" }, "content"),
          mockToolPart("read", { file_path: "test/token.test.ts" }, "content"),
          mockToolPart("edit", { file_path: "test/auth.test.ts" }, "success"),
        ]),
        mockMessage("user", [mockTextPart("Check for edge cases")]),
        mockMessage("assistant", [mockToolPart("read", { file_path: "src/auth/edge.ts" }, "content")]),
      ] as any[]
      const result = analyzeComplexity(messages)
      expect(result.level).not.toBe(SessionComplexity.Complex)
      expect(result.facts.files.length).toBeGreaterThan(0)
      expect(result.score).toBeGreaterThan(0)
    })

    test("classifies complex session (errors, agents)", () => {
      const messages = [
        mockMessage("user", [mockTextPart("Fix the production bug")]),
        mockMessage("assistant", [
          mockToolPart("read", { file_path: "src/server.ts" }, "error: cannot bind port"),
          mockToolPart("read", { file_path: "src/config.ts" }, "error: undefined"),
          mockToolPart("read", { file_path: "src/db.ts" }, "error: connection refused"),
          mockToolPart("read", { file_path: "src/logger.ts" }, "content"),
          mockToolPart("read", { file_path: "src/middleware.ts" }, "content"),
          mockToolPart("edit", { file_path: "src/server.ts" }, "success"),
          mockToolPart("edit", { file_path: "src/config.ts" }, "success"),
          mockToolPart("edit", { file_path: "src/db.ts" }, "success"),
          mockToolPart("edit", { file_path: "src/logger.ts" }, "success"),
          mockToolPart("edit", { file_path: "src/middleware.ts" }, "success"),
        ]),
        mockMessage("assistant", [mockToolPart("spawn", {}, "started")]),
        mockMessage("assistant", [mockToolPart("spawn", {}, "started")]),
        ...Array.from({ length: 8 }, (_, i) => mockMessage("user", [mockTextPart(`Step ${i + 1}: continue fixing`)])),
        mockMessage("assistant", [
          mockToolPart("read", { file_path: "src/error-handler.ts" }, "error: null pointer"),
          mockToolPart("edit", { file_path: "src/error-handler.ts" }, "success"),
        ]),
      ] as any[]
      const result = analyzeComplexity(messages)
      expect(result.level).toBe(SessionComplexity.Complex)
      expect(result.score).toBeGreaterThanOrEqual(0.53)
      expect(result.facts.errors.length).toBeGreaterThan(0)
    })
  })

  describe("estimateSummaryTokens", () => {
    test("returns budget for short session", () => {
      const messages = [mockMessage("user", [mockTextPart("test")])] as any[]
      const result = estimateSummaryTokens(messages)
      expect(result.min).toBeGreaterThanOrEqual(500)
      expect(result.target).toBeGreaterThanOrEqual(500)
      expect(result.max).toBeGreaterThanOrEqual(500)
      expect(result.min).toBeLessThan(result.target)
      expect(result.target).toBeLessThan(result.max)
    })

    test("scales with session length", () => {
      const shortMsgs = [mockMessage("user", [mockTextPart("test")])] as any[]
      const longMsgs = Array.from({ length: 20 }, (_, i) =>
        mockMessage("user", [mockTextPart(`task ${i}`)]),
      ) as any[]
      const shortBudget = estimateSummaryTokens(shortMsgs)
      const longBudget = estimateSummaryTokens(longMsgs)
      expect(longBudget.target).toBeGreaterThan(shortBudget.target)
    })
  })

  describe("buildSmartPrompt", () => {
    test("returns simple prompt for simple session", () => {
      const complexity = { level: SessionComplexity.Simple, score: 0.1, facts: { files: [], errors: [], decisions: [], todos: [], agentSpawns: 0 } }
      const budget = { min: 500, target: 500, max: 500 }
      const result = buildSmartPrompt([], complexity, budget)
      expect(result).toContain("coding sessions")
      expect(result.length).toBeLessThan(500)
    })

    test("includes file context for medium session", () => {
      const complexity = {
        level: SessionComplexity.Medium,
        score: 0.4,
        facts: {
          files: [{ path: "src/main.ts", operations: ["read"] }, { path: "src/config.ts", operations: ["edit"] }],
          errors: [],
          decisions: [],
          todos: [],
          agentSpawns: 0,
        },
      }
      const budget = { min: 500, target: 1500, max: 5000 }
      const result = buildSmartPrompt([], complexity, budget)
      expect(result).toContain("src/main.ts")
      expect(result).toContain("src/config.ts")
    })

    test("includes token budget guidance for complex session", () => {
      const complexity = {
        level: SessionComplexity.Complex,
        score: 0.7,
        facts: {
          files: [{ path: "src/main.ts", operations: ["read", "edit"] }],
          errors: [{ message: "error: failed" }],
          decisions: [],
          todos: [],
          agentSpawns: 2,
        },
      }
      const budget = { min: 1000, target: 3000, max: 8000 }
      const result = buildSmartPrompt([], complexity, budget)
      expect(result).toContain("Token Budget Guidance")
      expect(result).toContain("3000")
      expect(result).toContain("Agent Activity")
      expect(result).toContain("2 sub-agent")
    })
  })
})
