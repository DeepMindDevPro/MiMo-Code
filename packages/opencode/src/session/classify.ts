import { MessageV2 } from "./message-v2"

/**
 * Intent-statement pattern for the GLM-5.2 "announce-without-executing" failure
 * mode. Matches phrases that EXPRESS a pending write/create/generate tool action
 * without performing it (e.g. "现在写入完整文件" / "I'll write the file now").
 *
 * Design: ONLY matches "future-intent cue + tool-action verb" combinations.
 * Bare adverbs (现在/let me/i'll/going to) and bare verbs (创建/生成/写入) are
 * deliberately EXCLUDED — they fire on legitimate refusals ("我现在不能"),
 * opinions ("我现在认为"), discourse ("let me think"), and noun-phrase answers
 * ("创建用户" as an answer to "创建什么实体?"). The combination form is what
 * distinguishes an announcement of pending action from these other uses.
 *
 * The interval between intent cue and action verb is capped at 15 chars (not 20)
 * to capture natural phrasings like "我现在就来把这份报告写入到目录" while still
 * excluding opinions where the gap is large AND contains opinion markers
 * (认为/觉得/应该/需要 — caught by REFUSAL_PATTERN below).
 */
const INTENT_WITHOUT_ACTION_PATTERN =
  /(?:这就|现在|接下来|即将|马上|我先|我将)[\s\S]{0,15}(?:写入|创建|生成|落盘)|继续完成|写入完整|落盘|i'll\s+(?:write|create|generate|save|edit)|i\s+will\s+(?:write|create|generate|save|edit)|i'm\s+going\s+to\s+(?:write|create|generate|save|edit)|now\s+writing|will\s+write|will\s+create|will\s+generate/i

/**
 * Refusal / opinion cues — if the short text contains any of these, it is a
 * legitimate refusal/opinion, NOT an intent-without-action. Returning final
 * (not invalid) respects the model's deliberate refusal instead of nudging it
 * to override its own safety/declination. Includes hard refusals (不能/无法)
 * and soft refusals (不想/不做/不予) plus opinion markers (认为/觉得/应该/需要).
 */
const REFUSAL_PATTERN = /(不能|无法|拒绝|不予|不便|不想|不做|不可以|无法帮|认为|觉得|应该|建议|方案|can't|cannot|won't|decline|refuse|unable|think|believe|should|recommend)/i

/**
 * Outcome of classifying a single assistant step. Pure data — `runLoop` decides
 * what side effect (nudge / retry / error / break) each category triggers.
 *
 * T00 establishes the categories; downstream tasks (T01–T05) attach distinct
 * behavior to `filtered` / `think-only` / `invalid` / `failed`. Until then
 * `runLoop` collapses every non-`continue` result to the existing break.
 */
export type StepClassification =
  | { type: "final"; degraded?: boolean }
  | { type: "continue" }
  | { type: "filtered" }
  | { type: "think-only" }
  | { type: "invalid"; reason: string }
  | { type: "failed"; reason: string }

/**
 * Single source of truth for "is this assistant step terminal, or should the
 * loop keep going?". Called from all three classification sites in `runLoop`
 * (existing-assistant top break, fork json_schema gate, main json_schema gate)
 * so a fix lands in one place instead of three.
 *
 * Pure: no Effect, no I/O, no mutation.
 *
 * Core guarantee (all downstream tasks depend on it): any finish reason plus a
 * pending non-`providerExecuted` client tool part ⇒ `continue`, with higher
 * priority than final/refusal text or any other category.
 */
export function classifyAssistantStep(input: {
  lastUser: MessageV2.User
  assistant: MessageV2.Assistant
  parts: MessageV2.Part[]
  phase: "existing-assistant" | "after-process"
  // Reserved for T01–T05 (stop/overflow control flow stays in runLoop for T00).
  processResult?: "continue" | "stop" | "overflow" | "text-repeat"
}): StepClassification {
  const assistant = input.assistant

  // 1. Core guarantee — beats everything: a pending client tool call must
  // re-loop so its observation is fed back to the model. EXCLUDE error-state
  // tool parts: cleanup after SSE timeout / abort marks pending tool parts
  // as state.status === "error". Those are NOT pending observation — they're
  // terminal failures. Without this guard, classify mis-routes errored steps
  // to "continue", runLoop re-enters and gets stranded on permission.ask
  // from the in-flight tool that won't ever resolve. See Spec ③.
  if (
    input.parts.some(
      (part) =>
        part.type === "tool" &&
        !part.metadata?.providerExecuted &&
        part.state.status !== "error",
    )
  )
    return { type: "continue" }

  // 2. Nothing finalized yet.
  if (!assistant.finish) return { type: "continue" }

  // 3. Provider-executed-only tool step (no client tool part left, see #1).
  if (assistant.finish === "tool-calls") return { type: "continue" }

  // 4. Stale assistant predating the current user turn — don't terminate on it.
  if (input.phase === "existing-assistant" && !(input.lastUser.id < assistant.id))
    return { type: "continue" }

  // 5. Errored step — checked before content so an errored message that also
  // carries text isn't misjudged `final`.
  if (assistant.error) return { type: "failed", reason: assistant.error.name }

  // 6. Already-resolved structured output / summary — terminal, never nudge-able.
  if (assistant.structured !== undefined) return { type: "final" }
  if (assistant.summary) return { type: "final" }

  // 7. Safety / error finish reasons.
  if (assistant.finish === "content-filter") return { type: "filtered" }
  if (assistant.finish === "error") return { type: "failed", reason: "model error finish" }

  // 7.5. Intent-without-action detection (GLM-5.2 mitigation).
  // GLM-5.2 tendency: output a short intent statement ("现在写入完整文件" /
  // "I'll write the file now") as plain text but emit NO tool_use block, then
  // the model stops. Without this guard, classify sees non-empty text → "final"
  // → runLoop breaks and the task is left undone. Detect this pattern and
  // re-route to "invalid" so autoContinueInvalidOutput nudges the model to
  // actually call the tool.
  //
  // Conditions (ALL must hold — deliberately strict to avoid false positives):
  //   (a) normal stop finish (length/other/error excluded)
  //   (b) tools were available this turn
  //   (c) NO tool part at all (regardless of status) — an errored tool attempt
  //       should route to failed/retry, not be re-judged as intent-without-action
  //   (d) NO reasoning part — the bare announce failure has no reasoning; if the
  //       model reasoned, the short text is more likely a summary/opinion
  //   (e) the short intent text (≤80 chars) is the ONLY non-synthetic non-ignored
  //       text output — if there's a longer legitimate answer elsewhere, don't flag
  //   (f) the short text matches INTENT_WITHOUT_ACTION_PATTERN (future-intent +
  //       tool-action verb combo, NOT bare adverbs/verbs)
  //   (g) the short text does NOT contain refusal cues (不能/无法/can't/...)
  if (assistant.finish === "stop" && input.lastUser.tools && Object.values(input.lastUser.tools).some(Boolean)) {
    const hasAnyToolPart = input.parts.some((p) => p.type === "tool")
    const realTextParts = input.parts.filter(
      (p): p is MessageV2.TextPart => p.type === "text" && !p.synthetic && !p.ignored && p.text.trim().length > 0,
    )
    // All non-synthetic text parts must match the intent pattern — if ANY text
    // part is a legitimate non-intent answer, the step is final, not invalid.
    // This catches both short ("现在写入") and long ("我现在就来把...写入...") intent
    // statements while allowing mixed outputs (long answer + short intent) to
    // pass through as final.
    //
    // NOTE: reasoning part presence is intentionally NOT a guard. GLM-5.2 has
    // reasoning_effort=max + preserved thinking → almost always produces a
    // reasoning part. If we skipped 7.5 when reasoning exists, it would NEVER
    // fire for GLM-5.2 — defeating the entire mitigation. The bare-announce
    // failure mode produces reasoning ("I should write the file") followed by
    // a short intent text but NO tool_use — reasoning alone doesn't make the
    // step "complete".
    const allTextIsIntent =
      realTextParts.length >= 1 &&
      realTextParts.every((p) => INTENT_WITHOUT_ACTION_PATTERN.test(p.text) && !REFUSAL_PATTERN.test(p.text))
    if (!hasAnyToolPart && allTextIsIntent) {
      return {
        type: "invalid",
        reason: "intent-without-action: short intent statement emitted but no tool call despite tools being available",
      }
    }
  }

  // 8. stop / length / other → inspect produced content. An "other" finish that
  // still produced usable text is a usable-but-abnormal completion: surface it as
  // `degraded` so runLoop can record it instead of silently treating it as clean.
  if (
    input.parts.some(
      (part) => part.type === "text" && !part.synthetic && !part.ignored && part.text.trim().length > 0,
    )
  )
    return assistant.finish === "other" ? { type: "final", degraded: true } : { type: "final" }
  if (input.parts.some((part) => part.type === "reasoning" && part.text.trim().length > 0))
    return { type: "think-only" }
  return { type: "invalid", reason: "empty output" }
}
