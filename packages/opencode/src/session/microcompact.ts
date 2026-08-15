/**
 * MicroCompact 模块
 *
 * 实时清理已完成工具的输出内容，释放上下文空间。
 */

import { Effect } from "effect"
import * as Session from "./session"
import type { SessionID } from "./schema"
import type { MessageV2 } from "./message-v2"
import { Log, Token } from "@/util"
import { makeRuntime } from "@/effect/run-service"

const log = Log.create({ service: "session.microcompact" })

export const COMPACTABLE_TOOL_NAMES = new Set<string>([
  "read",
  "bash",
  "grep",
  "glob",
  "webfetch",
  "websearch",
  "edit",
  "write",
  "multiedit",
  "apply_patch",
  "codesearch",
])

const TIME_BASED_MC_CONFIG = {
  enabled: true,
  gapThresholdMinutes: 5,
  keepRecent: 5,
  minToolsThreshold: 15,
  maxTokensPerTool: 2000,
}

export interface MicrocompactInput {
  sessionID: SessionID
  agentID?: string
  keepRecent?: number
  boundaryTime?: number
}

export interface MicrocompactResult {
  cleared: number
  total: number
  kept: number
}

export function shouldTriggerTimeBasedMC(messages: MessageV2.WithParts[]): { trigger: boolean; gapMinutes: number } {
  if (!TIME_BASED_MC_CONFIG.enabled) return { trigger: false, gapMinutes: 0 }
  const lastAssistant = messages.findLast((m) => m.info.role === "assistant")
  if (!lastAssistant) return { trigger: false, gapMinutes: 0 }
  const gapMinutes = (Date.now() - lastAssistant.info.time.created) / 60_000
  return { trigger: gapMinutes >= TIME_BASED_MC_CONFIG.gapThresholdMinutes, gapMinutes }
}

export function shouldTriggerSmartMC(
  messages: MessageV2.WithParts[],
  contextTokens?: number,
): { trigger: boolean; reason: string; savings: number } {
  if (!TIME_BASED_MC_CONFIG.enabled) return { trigger: false, reason: "disabled", savings: 0 }

  const compactable = getCompactableTools(messages)
  const uncompactedCount = compactable.length

  if (uncompactedCount < TIME_BASED_MC_CONFIG.minToolsThreshold) {
    return { trigger: false, reason: "below_min_tools", savings: 0 }
  }

  const savings = estimateTokenSavings(messages, TIME_BASED_MC_CONFIG.keepRecent)

  const tooLargeTools = compactable.filter((t) => {
    if (t.state.status !== "completed") return false
    const outputSize = typeof t.state.output === "string" ? t.state.output.length : 100
    return outputSize > TIME_BASED_MC_CONFIG.maxTokensPerTool * 4
  })

  // Dimension fix (GLM-5.2 1M-window tuning): tool outputs are measured in
  // CHARS while contextTokens is a TOKEN count — mixing the two inflated
  // pressure ~4x for English text (threshold 30 fired at ~8% real usage).
  // Convert chars to estimated tokens (~4 chars/token) before dividing.
  const contextPressure = contextTokens
    ? (compactable.reduce((acc, t) => {
        if (t.state.status !== "completed") return acc
        const outputSize = typeof t.state.output === "string" ? t.state.output.length : 100
        return acc + outputSize
      }, 0) /
      4 /
      contextTokens) * 100
    : 0

  if (tooLargeTools.length >= 5 || contextPressure > 30) {
    return {
      trigger: true,
      reason: tooLargeTools.length >= 5 ? "large_outputs" : "high_context_pressure",
      savings,
    }
  }

  return { trigger: false, reason: "within_threshold", savings }
}

export function getLastAssistantTimestamp(messages: MessageV2.WithParts[]): number | undefined {
  return messages.findLast((m) => m.info.role === "assistant")?.info.time.created
}

export function getTimeBasedMCConfig() {
  return { ...TIME_BASED_MC_CONFIG }
}

/**
 */
export function estimateTokenSavings(messages: MessageV2.WithParts[], keepRecent: number = 5): number {
  const compactableTools: Array<{ callID: string; outputSize: number }> = []
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type === "tool" && COMPACTABLE_TOOL_NAMES.has(part.tool)) {
        const state = part.state as any
        if (state.status === "completed") {
          const time = state.time as any
          if (!time || !time.compacted) {
            compactableTools.push({
              callID: part.callID,
              outputSize: typeof state.output === "string" ? state.output.length : 100,
            })
          }
        }
      }
    }
  }
  const keepSet = new Set(compactableTools.slice(-keepRecent).map((t) => t.callID))
  let savings = 0
  for (const tool of compactableTools) {
    if (!keepSet.has(tool.callID)) {
      const originalTokens = Math.ceil(tool.outputSize / 4)
      const clearedTokens = 8
      savings += Math.max(0, originalTokens - clearedTokens)
    }
  }
  return savings
}

/**
 * Get all compactable tool parts from messages, ordered by appearance (oldest first).
 */
export function getCompactableTools(messages: MessageV2.WithParts[]): MessageV2.ToolPart[] {
  const result: MessageV2.ToolPart[] = []
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (part.type === "tool" && COMPACTABLE_TOOL_NAMES.has(part.tool)) {
        if (part.state.status === "completed" && !(part.state as any).time?.compacted) {
          result.push(part)
        }
      }
    }
  }
  return result
}

/**
 * Run microcompact on a session.
 *
 * Clears output of compactable tools older than `keepRecent` (default 5).
 * A tool is considered "compactable" if its name is in COMPACTABLE_TOOL_NAMES
 * and it has status "completed" without an existing compacted timestamp.
 *
 * Returns counts of cleared, total compactable, and kept tools.
 */
export async function runMicrocompact(input: MicrocompactInput): Promise<MicrocompactResult> {
  const { runPromise } = makeRuntime(Session.Service, Session.defaultLayer)
  const keepRecent = input.keepRecent ?? TIME_BASED_MC_CONFIG.keepRecent

  const messages = await runPromise((svc) => svc.messages({ sessionID: input.sessionID, agentID: input.agentID ?? "*" }))

  const compactableTools = getCompactableTools(messages)
  const total = compactableTools.length
  const keepSet = new Set(compactableTools.slice(-keepRecent).map((t) => t.callID))

  let cleared = 0
  for (const tool of compactableTools) {
    if (!keepSet.has(tool.callID)) {
      const currentState = tool.state
      if (currentState.status !== "completed") continue
      const compactedPart: MessageV2.ToolPart = {
        ...tool,
        state: {
          ...currentState,
          output: "[Old tool result content cleared]",
          time: {
            ...currentState.time,
            compacted: Date.now(),
          },
        },
      }
      await runPromise((svc) => svc.updatePart(compactedPart))
      cleared++
    }
  }

  log.info("runMicrocompact", { sessionID: input.sessionID, cleared, total, kept: total - cleared })

  return { cleared, total, kept: total - cleared }
}

export * as SessionMicrocompact from "./microcompact"
