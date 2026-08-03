import { Effect, Layer, Context } from "effect"
import { MessageV2 } from "./message-v2"
import { Log } from "../util"

const log = Log.create({ service: "session.intelligent-summary" })

export const SessionComplexity = {
  Simple: "simple",
  Medium: "medium",
  Complex: "complex",
} as const
export type SessionComplexity = (typeof SessionComplexity)[keyof typeof SessionComplexity]

export interface TechnicalFacts {
  files: Array<{ path: string; operations: string[] }>
  errors: Array<{ message: string; context: string }>
  decisions: string[]
  todos: string[]
  agentSpawns: number
}

export interface ComplexityResult {
  level: SessionComplexity
  score: number
  facts: TechnicalFacts
}

export interface SummaryBudget {
  min: number
  target: number
  max: number
}

export interface Interface {
  readonly analyzeComplexity: (
    messages: MessageV2.WithParts[],
  ) => Effect.Effect<ComplexityResult>
  readonly buildSmartPrompt: (
    messages: MessageV2.WithParts[],
    complexity: ComplexityResult,
    budget: SummaryBudget,
  ) => Effect.Effect<string>
  readonly estimateSummaryTokens: (messages: MessageV2.WithParts[]) => Effect.Effect<SummaryBudget>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionIntelligentSummary") {}

const COMPLEXITY_THRESHOLDS = {
  simple: { score: 0.2, fileOps: 3, errors: 1, turns: 8 },
  medium: { score: 0.4, fileOps: 10, errors: 3, turns: 20 },
  complex: { fileOps: 20, errors: 5, turns: 40 },
}

function extractFacts(messages: MessageV2.WithParts[]): TechnicalFacts {
  const files = new Map<string, Set<string>>()
  const errors: Array<{ message: string; context: string }> = []
  const decisions: string[] = []
  let agentSpawns = 0

  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type === "file" && part.source?.type === "file") {
        const path = part.source.path
        if (path) {
          if (!files.has(path)) files.set(path, new Set())
          files.get(path)!.add("referenced")
        }
      }

      if (part.type === "tool") {
        if (part.state.status === "completed") {
          const output = part.state.output.slice(0, 500).toLowerCase()
          if (output.includes("error") || output.includes("failed") || output.includes("exception")) {
            errors.push({
              message: output.slice(0, 200),
              context: msg.info.role === "assistant" ? "tool_result" : "user_input",
            })
          }
        }
        if (part.tool === "read" || part.tool === "edit" || part.tool === "write") {
          const input = part.state.input as Record<string, unknown> | undefined
          const path = (input?.file_path ?? input?.path ?? "") as string
          if (path) {
            if (!files.has(path)) files.set(path, new Set())
            files.get(path)!.add(part.tool)
          }
        }
        if (part.tool === "spawn") agentSpawns++
      }

      if (part.type === "text") {
        const lower = part.text.toLowerCase()
        if (lower.includes("decision:") || lower.includes("decided to") || lower.includes("选择")) {
          decisions.push(part.text.slice(0, 150))
        }
        if (lower.includes("todo:") || lower.includes("接下来") || lower.includes("next step")) {
          const todoMatch = part.text.match(/TODO:?\s*(.+)/i) || part.text.match(/接下来(.+)/)
          if (todoMatch) decisions.push(todoMatch[1].slice(0, 100))
        }
      }
    }
  }

  return {
    files: Array.from(files.entries()).map(([path, ops]) => ({
      path,
      operations: Array.from(ops),
    })),
    errors: errors.slice(0, 10),
    decisions: decisions.slice(0, 5),
    todos: [],
    agentSpawns,
  }
}

function calculateComplexity(facts: TechnicalFacts, turns: number): ComplexityResult {
  const fileCount = facts.files.length
  const errorCount = facts.errors.length
  const hasAgents = facts.agentSpawns > 0

  const thresholds = COMPLEXITY_THRESHOLDS.complex
  const fileScore = Math.min(fileCount / thresholds.fileOps, 1) * 0.3
  const errorScore = Math.min(errorCount / thresholds.errors, 1) * 0.3
  const turnScore = Math.min(turns / thresholds.turns, 1) * 0.25
  const agentScore = hasAgents ? 0.15 : 0

  const score = Math.min(fileScore + errorScore + turnScore + agentScore, 1)

  let level: SessionComplexity
  if (score < COMPLEXITY_THRESHOLDS.simple.score) {
    level = SessionComplexity.Simple
  } else if (score < COMPLEXITY_THRESHOLDS.medium.score) {
    level = SessionComplexity.Medium
  } else {
    level = SessionComplexity.Complex
  }

  return { level, score, facts }
}

function countUserTurns(messages: MessageV2.WithParts[]): number {
  return messages.filter((m) => m.info.role === "user").length
}

function buildFileContext(facts: TechnicalFacts): string {
  if (facts.files.length === 0) return ""
  const lines = ["### Files Modified/Accessed\n"]
  for (const file of facts.files.slice(0, 20)) {
    lines.push(`- \`${file.path}\` (${file.operations.join(", ")})`)
  }
  if (facts.files.length > 20) lines.push(`- ... and ${facts.files.length - 20} more files`)
  return lines.join("\n")
}

function buildErrorContext(facts: TechnicalFacts): string {
  if (facts.errors.length === 0) return ""
  const lines = ["### Errors Encountered\n"]
  for (const err of facts.errors.slice(0, 5)) {
    lines.push(`- ${err.message}`)
  }
  return lines.join("\n")
}

function buildDecisionContext(facts: TechnicalFacts): string {
  if (facts.decisions.length === 0) return ""
  const lines = ["### Key Decisions\n"]
  for (const decision of facts.decisions) {
    lines.push(`- ${decision}`)
  }
  return lines.join("\n")
}

const PROMPTS = {
  simple: `You are a context summarization assistant for coding sessions.

Summarize the conversation concisely. Preserve:
- The goal being worked toward
- Any files being read or edited
- Current status (completed/in-progress/pending)

Output format:
## Summary
[2-3 sentences describing what was done and the current goal]

## Status
- Completed: [what finished]
- In Progress: [what happening now]
- Pending: [what remains]

Do not explain your summarization process. Respond in the same language as the conversation.`,

  medium: `You are an anchored context summarization assistant for code editing sessions.

Summarize the conversation history accurately. Focus on:
- File operations (read, edit, create, delete)
- Error resolution steps
- Architecture decisions and their rationale
- Current state and next steps

IMPORTANT RULES:
- Keep every section requested below
- Preserve exact file paths and identifiers
- Use terse bullets over paragraphs
- Do not answer the current question - only summarize past work
- If a <previous-summary> block exists, UPDATE it (preserve truths, remove stale, add new)
- Respond in the same language as the conversation

Output format:
---
## Goal
[What goal(s) is the user trying to accomplish? Be specific about the desired outcome.]

## Instructions
- [Important instructions given that affect how to continue]
- [Plan or spec information if provided]

## Discoveries
[Notable findings: error solutions, API quirks, workaround decisions]

## Accomplished
- Completed: [finished work]
- In Progress: [ongoing work]
- Remaining: [pending tasks]

## Relevant Files
[Structured list of files by type:]
- Config: [config files]
- Source: [source files modified]
- Tests: [test files]
- Other: [other relevant files]
---

`,

  complex: `You are an expert context summarization assistant for complex code editing sessions.

This is a long/complex session that requires detailed summarization to preserve all critical information for a future agent to seamlessly continue the work.

CRITICAL INSTRUCTIONS:
1. Analyze the FULL conversation chronologically
2. Preserve all file paths, function names, class names, variable names verbatim
3. Document WHY decisions were made, not just WHAT was done
4. Keep track of partial/incomplete work that needs continuation
5. Note any error patterns and their resolutions
6. Include cross-file dependencies and refactoring relationships
7. If a <previous-summary> block exists, MERGE new information with it intelligently

OUTPUT FORMAT (ALL sections required):
---
## Primary Goal
[Clear statement of what the user ultimately wants to accomplish]

## Sub-Goals / Phases
[If the work is multi-phase, list each phase]
- Phase 1: [description] - Status: [completed/in-progress/pending]
- Phase 2: ...

## File Operations Summary
By operation type:
- Created: [list files with their purpose]
- Modified: [list files with what changed and why]
- Deleted: [list files if any]

## Technical Decisions & Rationale
[Architecture choices, library selections, patterns adopted]
- Decision: [what was decided]
  - Rationale: [why this choice was made]
  - Alternative considered: [what else was tried/rejected]

## Error Resolution Log
- Error: [what went wrong]
  - Root cause: [why it happened]
  - Fix: [how it was resolved]

## Cross-File Dependencies
[File A imports/depends on File B, changes in X affect Y, etc.]

## Current State
- Last completed action: [what finished]
- Current focus: [what the agent was working on when compaction triggered]
- Partial work: [incomplete changes, TODOs left behind]

## Pending Work / Next Steps
1. [specific next action with context]
2. ...

## Session Metadata
- Total turns: [approximate]
- Agent spawns: [number if any]
- Major file count: [count]

---

## Quality Checks
Before finalizing, verify:
✓ All mentioned file paths are preserved verbatim
✓ Error resolutions are documented with root causes
✓ Partial work is clearly marked as incomplete
✓ Next steps have enough context to resume without re-exploration
`,

  default: `When constructing the summary, try to stick to this template:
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

[Construct a structured list of relevant files that have been read, edited, or created that pertain to the task at hand. If all the files in a directory are relevant, include the path to the directory.]
---`,
}

function getPromptForComplexity(level: SessionComplexity): string {
  return PROMPTS[level] ?? PROMPTS.default
}

export const layer: Layer.Layer<
  Service,
  never,
  never
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const analyzeComplexity = Effect.fn("SessionIntelligentSummary.analyzeComplexity")(function* (
      messages: MessageV2.WithParts[],
    ) {
      const facts = extractFacts(messages)
      const turns = countUserTurns(messages)
      return calculateComplexity(facts, turns)
    })

    const estimateSummaryTokens = Effect.fn("SessionIntelligentSummary.estimateSummaryTokens")(function* (
      messages: MessageV2.WithParts[],
    ) {
      const facts = extractFacts(messages)
      const turns = countUserTurns(messages)
      const fileCount = facts.files.length

      const baseMin = 500
      const baseTarget = 1500
      const baseMax = 5000

      const turnMultiplier = Math.max(1, Math.min(turns / 10, 3))
      const fileMultiplier = Math.max(1, Math.min(fileCount / 5, 4))

      return {
        min: Math.floor(baseMin * turnMultiplier),
        target: Math.floor(baseTarget * Math.max(turnMultiplier, fileMultiplier)),
        max: Math.floor(baseMax * Math.max(turnMultiplier, fileMultiplier)),
      }
    })

    const buildSmartPrompt = Effect.fn("SessionIntelligentSummary.buildSmartPrompt")(function* (
      messages: MessageV2.WithParts[],
      complexity: ComplexityResult,
      budget: SummaryBudget,
    ) {
      const basePrompt = getPromptForComplexity(complexity.level)

      if (complexity.level === SessionComplexity.Simple) {
        return basePrompt
      }

      const sections: string[] = [basePrompt]

      const fileContext = buildFileContext(complexity.facts)
      if (fileContext) sections.push(fileContext)

      if (complexity.level === SessionComplexity.Complex) {
        const errorContext = buildErrorContext(complexity.facts)
        if (errorContext) sections.push(errorContext)

        const decisionContext = buildDecisionContext(complexity.facts)
        if (decisionContext) sections.push(decisionContext)

        sections.push(
          `\n### Token Budget Guidance\n` +
            `- Target summary length: ~${budget.target} tokens\n` +
            `- Minimum acceptable: ${budget.min} tokens\n` +
            `- Maximum (if needed): ${budget.max} tokens\n` +
            `- Priority: accuracy over completeness. If over budget, omit lower-priority details.`,
        )

        if (complexity.facts.agentSpawns > 0) {
          sections.push(`\n### Agent Activity\nThis session spawned ${complexity.facts.agentSpawns} sub-agent(s). Track their outcomes in the summary.`)
        }
      }

      return sections.join("\n\n")
    })

    return {
      analyzeComplexity,
      buildSmartPrompt,
      estimateSummaryTokens,
    }
  }),
)

export const defaultLayer = layer

export * as IntelligentSummary from "./intelligent-summary"
