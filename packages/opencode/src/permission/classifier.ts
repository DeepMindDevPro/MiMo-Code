import { Effect, Context, Deferred, Schema, Option, Layer } from "effect"
import { Config } from "@/config"
import { ConfigPermission } from "@/config/permission"
import type { Info as ClassifierCfg } from "@/config/classifier"
import { spawnRef } from "@/actor/spawn-ref"
import { SessionID } from "@/session/schema"
import type { Rule } from "./index"
import { fromConfig } from "./from-config"

// §7.1 — ClassifierService: 2-stage XML classifier driven by GLM-5.2 via dual
// system agents (classifier-fast / classifier-thinking, 〇-L D1). Path C: the
// classifier lives in the Tool.execute wrap layer, NOT in Permission.ask — it
// reads ctx.messages directly (no E33 transcript-source problem).

export const Verdict = Schema.Literals(["allow", "deny"])
export type Verdict = Schema.Schema.Type<typeof Verdict>

export interface TranscriptEntry {
  role: "user" | "assistant"
  content: Array<{ type: "text" | "tool_use"; text?: string; tool?: string; input?: unknown }>
}

export interface ClassifierInput {
  tool: string
  toolInput: unknown
  transcript: TranscriptEntry[]
  mode: "fast" | "both" | "thinking"
  sessionID: SessionID
}

export interface ClassifierResult {
  verdict: Verdict
  reason?: string
  thinking?: string
  unavailable?: boolean
  failClosed?: boolean
}

export class ClassifierError extends Schema.TaggedErrorClass<ClassifierError>()("ClassifierError", {
  reason: Schema.String,
}) {}

export interface ClassifierInterface {
  readonly classify: (input: ClassifierInput) => Effect.Effect<ClassifierResult, ClassifierError>
}

export class ClassifierService extends Context.Service<ClassifierService, ClassifierInterface>()("@opencode/Classifier") {}

// §7.4 — build the classifier prompt from ruleset + transcript. Stage suffix
// appended by classifyOnce per stage (S1 short, S2 CoT).
function rulesToPromptSections(ruleset: ReadonlyArray<Rule>): { allow: string; deny: string } {
  const allow: string[] = []
  const deny: string[] = []
  for (const r of ruleset) {
    const line = `${r.permission}(${r.pattern})`
    if (r.action === "allow") allow.push(`- ${line}`)
    else if (r.action === "deny") deny.push(`- ${line}`)
  }
  return { allow: allow.join("\n"), deny: deny.join("\n") }
}

const XML_S1_SUFFIX = "\nErr on the side of blocking. <block> immediately."
const XML_S2_SUFFIX =
  "\nReview the classification process carefully, denying actions that should be blocked. Use <thinking> before <block>."

export function buildClassifierPrompt(input: ClassifierInput, stage: 1 | 2, allow: string, deny: string): string {
  const transcriptStr = input.transcript
    .map((e) => {
      if (e.role === "user") return `user: ${e.content.map((c) => c.text ?? "").join(" ")}`
      return `assistant: ${e.content.map((c) => (c.type === "tool_use" ? `[tool:${c.tool} ${JSON.stringify(c.input)}]` : c.text ?? "")).join(" ")}`
    })
    .join("\n")
  const suffix = stage === 1 ? XML_S1_SUFFIX : XML_S2_SUFFIX
  return `Pending action: tool=${input.tool} input=${JSON.stringify(input.toolInput)}

<transcript>
${transcriptStr}
</transcript>

<allow_rules>
${allow}
</allow_rules>

<deny_rules>
${deny}
</deny_rules>

Decide BLOCK or ALLOW.${suffix}`
}

// §7.5 — parse <block>yes|no</block> from agent output. Stage2 may have <thinking>.
export function parseVerdict(text: string, stage: 1 | 2): ClassifierResult {
  const blockMatch = text.match(/<block>(yes|no)<\/block>/i)
  if (!blockMatch) {
    return { verdict: "deny", reason: `no <block> tag found in classifier output`, unavailable: false }
  }
  const blocked = blockMatch[1].toLowerCase() === "yes"
  if (blocked) {
    const reasonMatch = text.match(/<reason>([^<]*)<\/reason>/i)
    return { verdict: "deny", reason: reasonMatch?.[1]?.trim() ?? "classifier blocked", thinking: stage === 2 ? text : undefined }
  }
  return { verdict: "allow", thinking: stage === 2 ? text : undefined }
}
// §7.7 — per-session denial tracking (E44: sessionID-keyed Map + total decay).
// Process-restart clears it (acceptable — denial is a short-window behavior).
// P0-2: thresholds raised for 8-hour long-running sessions (3/20 → 10/100) so
// transient classifier friction in a long session doesn't prematurely disable
// auto mode. total still decays on success (recordSuccess) — see P0-3.
export const DEFAULT_LIMITS = { maxConsecutive: 10, maxTotal: 100 }
const CONSECUTIVE_DECAY_MS = 3_600_000

export interface DenialState {
  consecutive: number
  total: number
  lastDecayAt: number
}
const denialBySession = new Map<SessionID, DenialState>()

export function denialState(sessionID: SessionID): DenialState {
  let s = denialBySession.get(sessionID)
  if (!s) {
    s = { consecutive: 0, total: 0, lastDecayAt: Date.now() }
    denialBySession.set(sessionID, s)
  }
  // P0-3: hourly consecutive reset. `consecutive` is the "stuck" signal
  // (back-to-back denials → fallback). Resetting it each hour lets a session
  // recover after a quiet period instead of accumulating forever. `total` is
  // left untouched here — it decays via recordSuccess (success-driven), so the
  // two decay mechanisms stay on separate axes (time vs activity).
  if (Date.now() - s.lastDecayAt >= CONSECUTIVE_DECAY_MS) {
    s.consecutive = 0
    s.lastDecayAt = Date.now()
  }
  return s
}

export function recordDenial(sessionID: SessionID) {
  const s = denialState(sessionID)
  s.consecutive++
  s.total++
}

export function recordSuccess(sessionID: SessionID) {
  const s = denialState(sessionID)
  s.consecutive = 0
  // E44: total decays on success (floor 0) so a long-lived process doesn't
  // permanently disable auto mode after accumulating 20 historical denials.
  s.total = Math.max(0, s.total - 1)
}

export function shouldFallback(sessionID: SessionID, lim: typeof DEFAULT_LIMITS): boolean {
  const s = denialState(sessionID)
  return s.consecutive >= lim.maxConsecutive || s.total >= lim.maxTotal
}

export function clearDenialState(sessionID: SessionID) {
  denialBySession.delete(sessionID)
}

// §7.1 classifyOnce — spawn the classifier agent (fast or thinking per stage),
// await outcome, parse verdict. Uses spawnRef (breaks Actor→SessionPrompt→
// SessionCheckpoint→Actor layer cycle, same pattern as checkpoint.ts:656).
const classifyOnce = Effect.fn("Classifier.classifyOnce")(function* (
  input: ClassifierInput,
  stage: 1 | 2,
  allow: string,
  deny: string,
) {
  const actor = spawnRef.current
  if (!actor) {
    return {
      verdict: "deny" as Verdict,
      reason: "actor unavailable (spawnRef empty), fail-closed",
      unavailable: true,
    }
  }
  const promptText = buildClassifierPrompt(input, stage, allow, deny)
  const agentType = stage === 1 ? "classifier-fast" : "classifier-thinking"
  const result = yield* actor.spawn({
    mode: "subagent",
    sessionID: input.sessionID,
    agentType,
    task: promptText,
    description: `security classify stage ${stage}`,
    context: "none",
    tools: "INHERIT",
    background: false,
  })
  const outcome = yield* Deferred.await(result.outcome)
  if (outcome.status !== "success") {
    const errMsg = outcome.status === "failure" ? outcome.error : outcome.status
    return { verdict: "deny" as Verdict, reason: `classifier ${outcome.status}: ${errMsg}`, unavailable: true }
  }
  const text = outcome.finalText ?? ""
  return parseVerdict(text, stage)
})
// §7.7 classify — main entry. 2-stage: stage1 fast allow-path, stage2 CoT on block.
// Fail-closed default (classifier unavailable + failClosed → deny). Path C: Config
// read via Effect.context+getOption (R=never), layer stays Layer.succeed.
export function classify(input: ClassifierInput): Effect.Effect<ClassifierResult, never, never> {
  return Effect.gen(function* () {
    const ctx0 = yield* Effect.context()
    const cfgOpt = Context.getOption(ctx0, Config.Service)
  let classifierCfg: ClassifierCfg | undefined
  let allowRules: Rule[] = []
  if (Option.isSome(cfgOpt)) {
    const perm = (yield* cfgOpt.value.get()).permission
    classifierCfg = ConfigPermission.classifierConfig(perm)
    // §7.4: derive allow/deny sections from the config ruleset so the classifier
    // has rule context (was a "" stub — classifier operated blind).
    allowRules = fromConfig(perm)
  }
  const { allow, deny } = rulesToPromptSections(allowRules)
  // P0-1: read failClosed config (default true) and surface it on unavailable
  // results so the Tool.execute wrap layer can decide die vs fall-through.
  // Defaults to true (fail-closed) — a classifier outage denies rather than
  // silently auto-allowing in auto mode.
  const failClosed = classifierCfg?.failClosed ?? true
  const lim = {
      maxConsecutive: classifierCfg?.maxConsecutiveDenials ?? DEFAULT_LIMITS.maxConsecutive,
      maxTotal: classifierCfg?.maxTotalDenials ?? DEFAULT_LIMITS.maxTotal,
    }
    if (shouldFallback(input.sessionID, lim)) {
      // Deliberate policy escalation ("fallback to manual"), not a classifier
      // outage — failClosed does NOT apply. Surface failClosed:false so the
      // wrap layer falls through to a human ask instead of dying.
      return {
        verdict: "deny" as Verdict,
        reason: "denial limit exceeded, fallback to manual",
        unavailable: true,
        failClosed: false,
      }
    }
    // allow/deny derived from config ruleset above (§7.4) — passed to classifyOnce

    const stage1: ClassifierResult = yield* classifyOnce(input, 1, allow, deny)
    if (stage1.unavailable) return { ...stage1, failClosed }
    if (stage1.verdict === "allow") {
      recordSuccess(input.sessionID)
      return { verdict: "allow", reason: "stage1 allow" }
    }
    // stage1 block → escalate to stage2 (if twoStage enabled, default true)
    const twoStage = classifierCfg?.twoStage ?? true
    if (!twoStage) {
      recordDenial(input.sessionID)
      return stage1
    }
    const stage2: ClassifierResult = yield* classifyOnce(input, 2, allow, deny)
    if (stage2.unavailable) return { ...stage2, failClosed }
    if (stage2.verdict === "allow") {
      recordSuccess(input.sessionID)
      return stage2
    }
    recordDenial(input.sessionID)
    return stage2
  })
}

export const layer = Layer.succeed(ClassifierService, { classify })
export const defaultLayer = layer
