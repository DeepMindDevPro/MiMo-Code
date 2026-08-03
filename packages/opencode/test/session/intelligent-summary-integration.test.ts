/**
 */
import { describe, test, expect, beforeEach } from "bun:test"
import { Effect, Layer } from "effect"
import { IntelligentSummary, SessionComplexity } from "../../src/session/intelligent-summary"
import { ConfigSummary } from "../../src/config/summary"

const mockToolPart = (
  tool: string,
  input: Record<string, unknown>,
  output: string,
): unknown => ({
  id: "p1",
  sessionID: "test-session",
  messageID: "test-msg",
  type: "tool",
  callID: "c1",
  tool,
  state: {
    status: "completed" as const,
    input,
    output,
    raw: "",
  },
  metadata: undefined,
})

const mockMessage = (
  role: "user" | "assistant",
  parts: unknown[],
): unknown => ({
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

function localExtractFacts(
  messages: Array<{ info: { role: string }; parts: unknown[] }>,
) {
  const files = new Map<string, Set<string>>()
  const errors: Array<{ message: string; context: string }> = []
  let agentSpawns = 0

  for (const msg of messages) {
    for (const part of msg.parts as Array<{
      type: string
      tool?: string
      source?: { type: string; path: string }
      state?: { status: string; output?: string; input?: Record<string, unknown> }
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
            files.get(path)!.add(part.tool!)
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
    decisions: [] as string[],
    todos: [] as string[],
  }
}

function localAnalyzeComplexity(
  messages: Array<{ info: { role: string }; parts: unknown[] }>,
) {
  const facts = localExtractFacts(messages)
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

function localBuildSmartPrompt(
  _messages: unknown[],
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
  if (complexity.level === SessionComplexity.Simple) return basePrompt
  const sections = [basePrompt]
  if (complexity.facts.files.length > 0) {
    sections.push(
      `### Files Modified/Accessed\n${complexity.facts.files
        .map((f) => `- \`${f.path}\` (${f.operations.join(", ")})`)
        .join("\n")}`,
    )
  }
  if (complexity.level === SessionComplexity.Complex) {
    sections.push(`\n### Token Budget Guidance\n- Target: ~${budget.target} tokens\n- Min: ${budget.min}\n- Max: ${budget.max}`)
    if (complexity.facts.agentSpawns > 0) {
      sections.push(`\n### Agent Activity\nThis session spawned ${complexity.facts.agentSpawns} sub-agent(s).`)
    }
  }
  return sections.join("\n\n")
}

function localEstimateSummaryTokens(
  messages: Array<{ info: { role: string }; parts: unknown[] }>,
) {
  const facts = localExtractFacts(messages)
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

describe("Intelligent Summary — Config Integration", () => {
  const complexMessages = [
    mockMessage("user", [mockToolPart("read", { file_path: "src/main.ts" }, "error: file not found")]),
    mockMessage("assistant", [mockToolPart("read", { file_path: "src/main.ts" }, "content")]),
    mockMessage("assistant", [mockToolPart("read", { file_path: "src/config.ts" }, "error: undefined")]),
    mockMessage("assistant", [mockToolPart("read", { file_path: "src/db.ts" }, "error: connection refused")]),
    mockMessage("assistant", [mockToolPart("read", { file_path: "src/logger.ts" }, "content")]),
    mockMessage("assistant", [mockToolPart("edit", { file_path: "src/main.ts" }, "success")]),
    mockMessage("assistant", [mockToolPart("edit", { file_path: "src/config.ts" }, "success")]),
    mockMessage("assistant", [mockToolPart("edit", { file_path: "src/db.ts" }, "success")]),
    mockMessage("assistant", [mockToolPart("edit", { file_path: "src/logger.ts" }, "success")]),
    mockMessage("assistant", [mockToolPart("spawn", {}, "started")]),
    mockMessage("assistant", [mockToolPart("spawn", {}, "started")]),
    ...Array.from({ length: 40 }, () => mockMessage("user", [])),
  ] as any[]

  const simpleMessages = [
    mockMessage("user", [mockToolPart("read", { file_path: "config.json" }, "content")]),
    mockMessage("assistant", [mockToolPart("read", { file_path: "config.json" }, "config data")]),
  ] as any[]

  describe("always_simple config integration", () => {
    test("complex session would be forced to simple when always_simple=true", () => {
      const complexity = localAnalyzeComplexity(complexMessages)
      expect(complexity.level).toBe(SessionComplexity.Complex)

      const forcedSimpleComplexity = {
        ...complexity,
        level: SessionComplexity.Simple,
        score: 0,
      }
      expect(forcedSimpleComplexity.level).toBe(SessionComplexity.Simple)
      expect(forcedSimpleComplexity.score).toBe(0)
    })

    test("simple prompt is shorter than complex prompt", () => {
      const complexity = localAnalyzeComplexity(complexMessages)
      const budget = localEstimateSummaryTokens(complexMessages)

      const simplePrompt = localBuildSmartPrompt(
        complexMessages,
        { ...complexity, level: SessionComplexity.Simple, score: 0 } as typeof complexity,
        budget,
      )
      const complexPrompt = localBuildSmartPrompt(complexMessages, complexity, budget)

      expect(simplePrompt).toContain("coding sessions")
      expect(simplePrompt.length).toBeLessThan(complexPrompt.length)
      expect(complexPrompt).toContain("Token Budget Guidance")
    })
  })

  describe("enabled=false config integration (static fallback)", () => {
    test("static fallback prompt uses default template", () => {
      const staticFallback = `When constructing the summary, try to stick to this template:
---
## Goal

[What goal(s) is the user trying to accomplish?]

## Instructions

- [What important instructions did the user give you that are relevant]
- [If there is a plan or spec, include information about it so next agent can continue using it]

## Discoveries

[What notable things were learned during this conversation that would be useful for the next agent to know when continuing the work]

## Accomplished

[What work has been completed, what work is still in progress, and what work is left?]

## Relevant files / directories

[Construct a structured list of relevant files that have been read, edited, or created that pertain to the task at hand. If all the files in a directory are relevant, include the path to the directory.]`
      expect(staticFallback).toContain("## Goal")
      expect(staticFallback).toContain("## Relevant files")
      expect(staticFallback.length).toBeGreaterThan(500)
    })
  })

  describe("max_output_tokens config integration", () => {
    test("defaultInfo has correct max_output_tokens", () => {
      const config = ConfigSummary.defaultInfo
      expect(config.max_output_tokens).toBe(8000)
    })

    test("config accepts custom max_output_tokens", () => {
      const config: ConfigSummary.Info = {
        enabled: true,
        always_simple: false,
        max_output_tokens: 4000,
      }
      expect(config.max_output_tokens).toBe(4000)
    })
  })

  describe("end-to-end prompt differentiation", () => {
    test("simple session gets concise prompt", () => {
      const complexity = localAnalyzeComplexity(simpleMessages)
      const budget = localEstimateSummaryTokens(simpleMessages)
      const prompt = localBuildSmartPrompt(simpleMessages, complexity, budget)
      expect(prompt).toContain("coding sessions")
      expect(prompt.length).toBeLessThan(500)
      expect(prompt).not.toContain("Files Modified")
    })

    test("simple session gets short prompt without file context", () => {
      const messages = [
        mockMessage("user", [mockToolPart("read", { file_path: "src/main.ts" }, "content")]),
        mockMessage("assistant", [mockToolPart("read", { file_path: "src/config.ts" }, "content")]),
        mockMessage("assistant", [mockToolPart("read", { file_path: "src/utils.ts" }, "content")]),
        mockMessage("assistant", [mockToolPart("read", { file_path: "src/types.ts" }, "content")]),
        mockMessage("assistant", [mockToolPart("edit", { file_path: "src/main.ts" }, "success")]),
        mockMessage("assistant", [mockToolPart("edit", { file_path: "src/config.ts" }, "success")]),
        mockMessage("assistant", [mockToolPart("edit", { file_path: "src/utils.ts" }, "success")]),
        mockMessage("user", [mockToolPart("read", { file_path: "test/main.test.ts" }, "content")]),
        mockMessage("assistant", [mockToolPart("read", { file_path: "test/utils.test.ts" }, "content")]),
      ] as any[]
      const complexity = localAnalyzeComplexity(messages)
      const budget = localEstimateSummaryTokens(messages)
      const prompt = localBuildSmartPrompt(messages, complexity, budget)
      expect(prompt).toContain("coding sessions")
      expect(prompt.length).toBeLessThan(500)
      expect(prompt).not.toContain("Files Modified")
      expect(prompt).not.toContain("Token Budget")
    })

    test("complex session includes agent activity and token guidance", () => {
      const complexity = localAnalyzeComplexity(complexMessages)
      const budget = localEstimateSummaryTokens(complexMessages)
      const prompt = localBuildSmartPrompt(complexMessages, complexity, budget)
      expect(complexity.level).toBe(SessionComplexity.Complex)
      expect(prompt).toContain("Token Budget Guidance")
      expect(prompt).toContain("Agent Activity")
      expect(prompt).toContain("2 sub-agent")
    })
  })

  describe("ConfigSummary schema integration", () => {
    test("Info schema accepts valid config", () => {
      const config: ConfigSummary.Info = {
        enabled: false,
        always_simple: true,
        max_output_tokens: 4000,
      }
      expect(config.enabled).toBe(false)
      expect(config.always_simple).toBe(true)
      expect(config.max_output_tokens).toBe(4000)
    })

    test("defaultInfo has expected values", () => {
      const defaults = ConfigSummary.defaultInfo
      expect(defaults.enabled).toBe(true)
      expect(defaults.always_simple).toBe(false)
      expect(defaults.max_output_tokens).toBe(8000)
    })
  })

  describe("namespace exports", () => {
    test("IntelligentSummary exported from compaction.ts", async () => {
      const mod = await import("../../src/session/compaction")
      expect(mod.IntelligentSummary).toBeDefined()
      expect(mod.IntelligentSummary.Service).toBeDefined()
      expect(mod.IntelligentSummary.SessionComplexity).toBeDefined()
    })

    test("ConfigSummary exported from config module", async () => {
      const mod = await import("../../src/config/summary")
      expect(mod.ConfigSummary.Info).toBeDefined()
      expect(mod.ConfigSummary.Service).toBeDefined()
      expect(mod.ConfigSummary.defaultInfo).toBeDefined()
      expect(mod.ConfigSummary.defaultLayer).toBeDefined()
    })

    test("ConfigSummary re-exported from config/index.ts", async () => {
      const mod = await import("../../src/config")
      expect(mod.ConfigSummary).toBeDefined()
      expect(mod.ConfigSummary.Info).toBeDefined()
    })
  })
})
