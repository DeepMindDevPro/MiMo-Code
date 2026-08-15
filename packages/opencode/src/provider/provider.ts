import z from "zod"
import os from "os"
import fuzzysort from "fuzzysort"
import { Config } from "../config"
import { mapValues, mergeDeep, omit, pickBy, sortBy } from "remeda"
import { NoSuchModelError, type Provider as SDK } from "ai"
import { Log } from "../util"
import { Npm } from "../npm"
import { Hash } from "@mimo-ai/shared/util/hash"
import { Plugin } from "../plugin"
import { NamedError } from "@mimo-ai/shared/util/error"
import { type LanguageModelV3 } from "@ai-sdk/provider"
import * as ModelsDev from "./models"
import { Auth } from "../auth"
import { Env } from "../env"
import { InstallationVersion } from "../installation/version"
import { Flag } from "../flag/flag"
import { zod } from "@/util/effect-zod"
import { iife } from "@/util/iife"
import { Global } from "../global"
import {
  inferEffortFromMessages,
  inferEffortForGLM53Request,
  clampEffortToGLM53,
  isGLM53Model,
} from "./glm52-reasoning"
import path from "path"
import { pathToFileURL } from "url"
import { Effect, Layer, Context, Schema, Types } from "effect"
import { EffectBridge } from "@/effect"
import { InstanceState } from "@/effect"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { isRecord } from "@/util/record"
import { withStatics } from "@/util/schema"
import { createHmac } from "node:crypto"

import * as ProviderTransform from "./transform"
import { ModelID, ProviderID } from "./schema"
import { retry } from "@mimo-ai/shared/util/retry"

const log = Log.create({ service: "provider" })
const DEFAULT_CONTEXT_WINDOW = 1_000_000

// Retry and timeout configuration for model API calls
const DEFAULT_REQUEST_TIMEOUT = 300_000 // 5 minutes for HTTP request timeout (GLM-5.2 large body needs more time)
export const DEFAULT_CHUNK_TIMEOUT = 480_000 // 8 minutes for SSE chunk timeout (existing value)
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_RETRY_DELAY = 1000 // 1 second initial delay
const DEFAULT_RETRY_MAX_DELAY = 30_000 // 30 seconds max delay

// Error messages that should trigger a retry
const RETRYABLE_ERROR_PATTERNS = [
  "load failed",
  "network connection was lost",
  "network request failed",
  "failed to fetch",
  "econnreset",
  "econnrefused",
  "etimedout",
  "socket hang up",
  "timeout",
  "temporary failure",
  "service unavailable",
  "503",
  "502",
  "429", // rate limit
]

function isRetryableError(error: unknown): boolean {
  if (!error) return false
  const message = String(error instanceof Error ? error.message : error).toLowerCase()
  return RETRYABLE_ERROR_PATTERNS.some((pattern) => message.includes(pattern.toLowerCase()))
}

const GLM52_STRIP_FIELDS = new Set([
  "cache_control", "eager_input_streaming", "output_config",
  "speed", "inference_geo", "metadata", "mcp_servers",
  "container", "context_management",
])
function stripGlm52Fields(obj: any): any {
  if (Array.isArray(obj)) return obj.map(stripGlm52Fields)
  if (obj && typeof obj === "object") {
    const clean: Record<string, any> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (!GLM52_STRIP_FIELDS.has(k)) clean[k] = stripGlm52Fields(v)
    }
    return clean
  }
  return obj
}

// GPT-5.5: temperature/top_p/stop_sequences cause 模型服务调用失败 on the JD
// proxy — must be stripped (capabilities + this strip block as belt-and-suspenders).
const GPT55_STRIP_FIELDS = new Set(["temperature", "top_p", "stop_sequences"])
export function stripGpt55Fields(obj: any): any {
  if (Array.isArray(obj)) return obj.map(stripGpt55Fields)
  if (obj && typeof obj === "object") {
    const clean: Record<string, any> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (!GPT55_STRIP_FIELDS.has(k)) clean[k] = stripGpt55Fields(v)
    }
    return clean
  }
  return obj
}

// Pure transform of a parsed GPT-5.5 request body: strip HARD-FAIL fields, inject
// reasoning_effort (v2.1 reversal of v1 reasoning:false), soft-cap max_tokens
// (default 128000, validated via streaming — non-streaming long output hits
// empty-body at ~120s, but MiMoCode agent loop uses streamText so this is safe).
// Exported so the strip block in the fetch wrapper and the test suite share one
// implementation (no logic duplication). Tension A: cap default matches
// transform.ts maxOutputTokens' 128K (declared budget) — streaming validated.
// Env var GPT55_REASONING_EFFORT is also read by overflow.ts (tension B).
export function applyGpt55BodyTransform(body: Record<string, any>): Record<string, any> {
  const stripped = stripGpt55Fields(body)
  // JD Cloud gateway rejects reasoning_effort + tools in /v1/chat/completions
  // ("Function tools with reasoning_effort are not supported"). Agent mode
  // always sends tools, so only set reasoning_effort for toolless requests.
  if (stripped.tools) {
    delete stripped.reasoning_effort
  } else if (!stripped.reasoning_effort) {
    stripped.reasoning_effort = process.env.GPT55_REASONING_EFFORT || "high"
  }
  const cap = Number(process.env.GPT55_MAX_TOKENS_CAP) || 128_000
  if (typeof stripped.max_tokens === "number" && stripped.max_tokens > cap) {
    stripped.max_tokens = cap
  }
  return stripped
}

// Check if a provider ID belongs to the GLM-5.2 family (both the Anthropic
// proxy variant "glm52" and the OpenAI-compatible direct gateway "glm52-gateway").
// All GLM-5.2-specific logic (body transform, empty-sse probe, debug logging,
// interleaved thinking, etc.) applies to both providers equally.
export function isGLM52Family(providerID: string | undefined): boolean {
  if (!providerID) return false
  return providerID === "glm52" || providerID === "glm52-gateway" || providerID === "glm52-jdcloud"
}

// v3.8 (2026-08-15): "glm52-jdcloud" is a DIRECT JD Cloud OpenAI-compatible
// endpoint (pure Bearer auth) — it does NOT sit behind the internal proxy that
// has the deterministic 800KB-body / max_tokens×body empty-SSE bugs. The proxy
// mitigations in applyGlm52BodyTransform were applied to it unconditionally,
// hard-capping a 1M-token context at ~800KB (~24% usage for CJK-heavy bodies)
// and silently truncating hundreds of early messages mid-session.
export function isGLM52Proxy(providerID: string | undefined): boolean {
  return providerID === "glm52" || providerID === "glm52-gateway"
}

// P2 fix (glm52 empty-output remediation, consolidated): mirrors
// applyGpt55BodyTransform. (1) Strip Anthropic-incompatible fields. (2) Inject
// reasoning_effort (env CODEWHALE_REASONING_EFFORT, default "high") and ensure
// thinking.clear_thinking=false for preserved-thinking multi-turn coherence.
// (3) Dynamic-cap max_tokens based on body size (env GLM52_MAX_TOKENS_CAP
// overrides with a static cap). The upstream proxy returns empty SSE when
// max_tokens is too large relative to the request body size.
// Exported so fetch wrapper + test suite share one implementation.
export function applyGlm52BodyTransform(body: Record<string, any>, providerID?: string): Record<string, any> {
  const stripped = stripGlm52Fields(body)
  // Detect Anthropic-native thinking (via @ai-sdk/anthropic).
  // The AI SDK serializes providerOptions.thinking into a top-level Anthropic
  // `thinking: {type:"enabled", budget_tokens:N}` field. In that case we MUST NOT
  // add OpenAI-style `reasoning_effort` or the GLM private `clear_thinking` flag —
  // both are invalid over the Anthropic protocol and make the upstream return an
  // empty stream (surfaces as glm52-empty-output).
  const t = stripped.thinking
  const isAnthropicThinking =
    t && typeof t === "object" && (t.budget_tokens !== undefined || t.budgetTokens !== undefined)
  const isAdaptiveThinking =
    t && typeof t === "object" && t.type === "adaptive"
  if (!isAnthropicThinking) {
    if (!stripped.reasoning_effort) {
      const modelId = String(stripped.model || "").toLowerCase()
      if (modelId.includes("gpt")) {
        stripped.reasoning_effort = process.env.GPT56_REASONING_EFFORT || "high"
      } else {
        const effort = process.env.CODEWHALE_REASONING_EFFORT || "max"
        // GLM-5.3 value set is {low, high, max} — clamp env/invalid values
        // (e.g. "medium" would be rejected with HTTP 400 by the 5.3 endpoint).
        stripped.reasoning_effort = isGLM53Model(modelId)
          ? clampEffortToGLM53(effort)
          : effort
      }
    }
    if (t && typeof t === "object" && t.clear_thinking === undefined) {
      stripped.thinking.clear_thinking = false
    }
  } else {
    // Anthropic protocol: a stray reasoning_effort may have leaked in — drop it.
    if (stripped.reasoning_effort !== undefined) delete stripped.reasoning_effort
  }
  // v3.4 (2026-08-02): Adaptive effort based on input complexity.
  // For adaptive thinking mode, dynamically infer effort level from user messages.
  // This replaces the static "high" default set in transform.ts.
  // The inference is based on:
  //   1. High-complexity keywords (architecture, refactor, trace, etc.) → max
  //   2. Low-complexity keywords (what, which, list, etc.) → low
  //   3. Token count thresholds → medium/high
  if (isAdaptiveThinking && Array.isArray(stripped.messages)) {
    const inferredEffort = inferEffortFromMessages(stripped.messages)
    // Only override if effort wasn't explicitly set by user config
    const envEffort = process.env.CODEWHALE_REASONING_EFFORT
    if (!envEffort) {
      stripped.thinking.effort = inferredEffort
    }
  }
  // v3.7 (2026-08-14): Dynamic effort for GLM-5.3 (OpenAI-compatible path).
  // GLM-5.3 via jdcloud direct speaks the OpenAI-compatible protocol where
  // thinking.type is "enabled" (NOT "adaptive"), so the branch above never
  // fires and 5.3 was stuck at the static "max" default. Infer effort from
  // the last user message and clamp to the 5.3 value set {low, high, max}:
  // 5.3 is the first GLM to support "low", unlocking large token savings on
  // trivial turns (5.3 token efficiency +22% vs 5.2 on Z.ai Code Bench).
  // This overrides the static default injected by transform.ts — same
  // precedence as the adaptive branch above: env CODEWHALE_REASONING_EFFORT
  // (explicit user override) always wins over dynamic inference.
  if (
    !isAnthropicThinking &&
    !isAdaptiveThinking &&
    Array.isArray(stripped.messages) &&
    isGLM53Model(String(stripped.model || ""))
  ) {
    const envEffort = process.env.CODEWHALE_REASONING_EFFORT
    if (!envEffort) {
      stripped.reasoning_effort = clampEffortToGLM53(
        inferEffortForGLM53Request(stripped.messages),
      )
    }
  }
  // v3.5 (2026-08-02): Enable prefix cache for GLM-5.2 Anthropic protocol.
  // curl 测试证实 cache_control 有效: input 从 89→80 tokens (节省 10%)。
  // System prompt 和 tool schemas 会被缓存，减少每次请求的重复传输。
  const isAnthropicProtocol = isAnthropicThinking || isAdaptiveThinking
  if (isAnthropicProtocol && stripped.system) {
    if (typeof stripped.system === "string") {
      stripped.system = {
        type: "text",
        text: stripped.system,
        cache_control: { type: "ephemeral" },
      }
    } else if (Array.isArray(stripped.system)) {
      stripped.system = stripped.system.map((s: any) => {
        if (s.type === "text" && !s.cache_control) {
          return { ...s, cache_control: { type: "ephemeral" } }
        }
        return s
      })
    } else if (typeof stripped.system === "object" && !stripped.system.cache_control) {
      stripped.system.cache_control = { type: "ephemeral" }
    }
  }
  // v3.1 (2026-07-31): Body truncation for hard forbidden zone (≥900KB).
  // Testing (2026-08-01) proved the ≥800KB "hard zone" has been FIXED by proxy.
  // Live API tests confirm: 750KB-1MB + various max_tokens + thinking = all ✅
  // The upstream proxy's hard body-size ceiling is no longer at 750KB.
  // To keep GLM-5.2 usable with very large contexts, we truncate the messages
  // array from the earliest messages (preserving system + most recent context)
  // until body < 800KB.
  // Gate: env GLM52_BODY_TRUNCATE (default "1" = enabled, "0" = disabled).
  // Target: 800KB (verified safe on 2026-08-01 live API test).
  // CRITICAL: Use UTF-8 byte length (Buffer.byteLength), NOT string.length.
  // JS string.length counts UTF-16 code units, which underestimates body size
  // when content contains multi-byte UTF-8 characters (Chinese, emoji, etc.).
  // This caused truncation to NOT trigger for 774KB bodies that appeared as
  // 654KB in .length, sending oversized requests that return empty SSE.
  // v3.8 (2026-08-15): jdcloud direct (1M-context GLM-5.2/5.3) gets a much
  // higher target — 800KB ≈ only ~24% of a 1M-token window for CJK-heavy
  // bodies and caused "[system notice: N earlier messages truncated]" at low
  // usage. Default 2800KB (~70% of 1M tokens at ~2.8 bytes/token for CJK).
  // Set GLM52_JDCLOUD_BODY_TARGET_KB=0 to disable body truncation for jdcloud
  // entirely; set it to 800 to restore the old proxy behavior.
  const jdcloudDirect = providerID === "glm52-jdcloud"
  const jdTargetKB = Number(process.env.GLM52_JDCLOUD_BODY_TARGET_KB)
  const jdcloudTargetKB = Number.isFinite(jdTargetKB) ? jdTargetKB : 2800
  const bodyTruncateEnabled = jdcloudDirect
    ? jdcloudTargetKB > 0
    : process.env.GLM52_BODY_TRUNCATE !== "0"
  const utf8ByteLen = (s: string): number => {
    // Bun/Node: Buffer.byteLength is fastest. Fallback: TextEncoder.
    if (typeof Buffer !== "undefined") return Buffer.byteLength(s, "utf8")
    return new TextEncoder().encode(s).length
  }
  if (bodyTruncateEnabled && Array.isArray(stripped.messages)) {
    let bodySize = utf8ByteLen(JSON.stringify(stripped))
    // Proxy: 800KB (verified safe on 2026-08-01 live API test).
    // jdcloud direct: GLM52_JDCLOUD_BODY_TARGET_KB (default 2800KB).
    const TARGET_BYTES = (jdcloudDirect ? jdcloudTargetKB : 800) * 1024
    if (bodySize > TARGET_BYTES) {
      const messages = stripped.messages as any[]
      // Never truncate system messages (index 0 if role=system)
      const startIndex = messages[0]?.role === "system" ? 1 : 0
      // Remove oldest non-system messages until under target
      let removed = 0
      while (bodySize > TARGET_BYTES && messages.length > startIndex + 2) {
        // Keep at least the system message + last 2 messages
        messages.splice(startIndex, 1)
        removed++
        bodySize = utf8ByteLen(JSON.stringify(stripped))
      }
      if (removed > 0) {
        // Append a truncation notice so the model knows context was pruned
        messages.push({
          role: "user",
          content: `[system notice: ${removed} earlier message(s) truncated to fit context window limit]`,
        })
      }
    }
  }
  // 2026-07-31 (v3→v3.1): Dynamic cap based on request body size. The upstream GLM-5.2
  // proxy has a DETERMINISTIC bug: large max_tokens + large request body triggers
  // HTTP 200 with 0-byte SSE (empty output). 584-request dual-model deep testing
  // (GLM-5.2 variants, 5× repeated sampling per point) revealed IDENTICAL
  // boundaries for both models — this is an upstream proxy limit, not model-specific.
  // Precise safe/empty boundaries (max_safe → min_empty):
  //   - 100KB:      131072 OK   (safe)
  //   - 300-480KB:  131072 EMPTY(!) → safe cap must be < 131072 even for medium body
  //   - 500KB:      80000 OK  / 84000 EMPTY
  //   - 600KB:      60000 OK  / 62000 EMPTY
  //   - 700KB:      38000 OK  / 40000 EMPTY
  //   - ≥800KB:     ALWAYS EMPTY (even mt=500) → hard forbidden zone
  // NOTE: v2's "≤400KB safe at 131072" was WRONG (single-sample artifact). v3's
  // 3× sampling proved 300KB @ 131072 is 3/3 EMPTY on both models.
  // Linear fit from binary-search points (500/600/700KB): safe = 185000 - 210*bodyKB
  //   verify: 600KB → 185000-126000=59000 (measured safe 60000) ✓
  //   verify: 300KB → 185000-63000=122000 < 131072 (explains why 131072 empty) ✓
  // v3.1 (2026-07-31): safety margin tightened 15%→8% based on 584-request validation.
  // 50 data points confirmed OK at values exceeding v3's cap by 5000-13000 tokens,
  // proving 15% was overly conservative. 8% retains a safe buffer while recovering
  // ~7000 tokens of output headroom per request. Hard zone ≥750KB → 8000 unchanged.
  // Override via env GLM52_MAX_TOKENS_CAP.
  //
  // v3.2 (2026-08-01): CRITICAL FIX — thinking.budget_tokens must be included in the
  // total token budget. The upstream proxy enforces a limit on max_tokens +
  // thinking.budget_tokens COMBINED, not just max_tokens alone. 199 empty-SSE dumps
  // showed that even with max_tokens=8781 (degraded retry), budget_tokens=32000 made
  // the total 40781 — well above the ~35000 safe ceiling for a 699KB body. Every
  // single dump had mt+budget > 35000, and none had mt+budget <= 35000.
  // Fix: the cap now applies to (max_tokens + budget_tokens). We subtract budget_tokens
  // from the cap to get the effective max_tokens limit.
  // v3.3 (2026-08-01): Default budget_tokens reduced from 32000 to 16000 (in transform.ts).
  // This recovers +16000 tokens of max_tokens headroom at medium body sizes (500KB:
  // 41600→57600, +38%). The 60% cap below still protects against budget_tokens
  // exceeding totalCap for very large bodies.
  const envCap = Number(process.env.GLM52_MAX_TOKENS_CAP)
  // v3.8 (2026-08-15): skip the proxy-specific dynamic cap for jdcloud direct
  // unless an explicit GLM52_MAX_TOKENS_CAP override is set. The
  // 185000-210*bodyKB formula was measured against the INTERNAL proxy; on the
  // direct JD Cloud API it needlessly slashed output budgets for large
  // 1M-context bodies (e.g. an 800KB body capped max_tokens to ~28K).
  const totalCap = envCap > 0 ? envCap : (jdcloudDirect ? undefined : (() => {
    const bodyBytes = utf8ByteLen(JSON.stringify(stripped))
    const bodyKB = bodyBytes / 1024
    if (bodyKB < 150) return 131_072  // very small body: safe at full 131072
    if (bodyKB >= 750) return 8_000   // hard forbidden zone: minimize to survive
    const raw = (185_000 - bodyKB * 210) * 0.92  // 8% safety margin (v3.1: was 0.85)
    return Math.max(8_000, Math.min(131_072, Math.floor(raw)))
  })())
  // v3.8: jdcloud direct without an explicit env cap — no proxy bug to work
  // around, leave max_tokens/budget_tokens untouched.
  if (totalCap === undefined) return stripped
  // Extract budget_tokens from thinking field (Anthropic protocol)
  const thinking = stripped.thinking
  let budgetTokens = (thinking && typeof thinking === "object"
    && (thinking.budget_tokens || thinking.budgetTokens))
    ? Number(thinking.budget_tokens || thinking.budgetTokens)
    : 0
  // v3.2: If budget_tokens alone exceeds totalCap, cap it too. This happens for
  // large bodies where totalCap drops below the budget_tokens value. With v3.3's
  // default budget=16000, this triggers at ~800KB+ bodies (cap drops below ~26667).
  // Without this, effectiveMaxTokens hits the 4000 floor but total still exceeds
  // totalCap. Split the cap: budget gets 60%, max_tokens gets 40%.
  if (budgetTokens > totalCap * 0.6) {
    budgetTokens = Math.max(4_000, Math.floor(totalCap * 0.6))
    if (thinking && typeof thinking === "object") {
      if (thinking.budget_tokens !== undefined) thinking.budget_tokens = budgetTokens
      else if (thinking.budgetTokens !== undefined) thinking.budgetTokens = budgetTokens
    }
  }
  // The cap applies to max_tokens + budget_tokens combined
  const effectiveMaxTokens = Math.max(4_000, totalCap - budgetTokens)
  if (typeof stripped.max_tokens === "number" && stripped.max_tokens > effectiveMaxTokens) {
    stripped.max_tokens = effectiveMaxTokens
  }
  return stripped
}
// Reserved built-in model tiers: always resolve, falling back to the default
// model when not configured in `model_groups` (zero-config never errors).
const BUILTIN_TIERS = new Set(["ultra", "standard", "lite"])
// F41: warn once per (providerID, modelID) when limit.context falls back to default
const warnedContextDefaults = new Set<string>()

function shouldUseCopilotResponsesApi(modelID: string): boolean {
  const match = /^gpt-(\d+)/.exec(modelID)
  if (!match) return false
  return Number(match[1]) >= 5 && !modelID.startsWith("gpt-5-mini")
}

// Optional debug tap for wrapSSE. It observes the SINGLE main-stream reader
// (never a res.clone()), so it can never introduce a second concurrent
// consumer of the underlying socket. This is the safe replacement for the
// old res.clone() tee, which — under Bun — could race the main stream and
// leave the AI SDK reading 0 bytes (the glm52-empty-output root cause).
type SSEDebugTap = {
  onChunk?: (bytes: Uint8Array) => void
  onDone?: (info: { totalBytes: number }) => void
}

function wrapSSE(res: Response, ms: number, ctl: AbortController, tap?: SSEDebugTap) {
  const hasTimeout = typeof ms === "number" && ms > 0
  // When there is no chunk timeout AND no debug tap, there is nothing to do —
  // return the original response untouched (identical to prior behavior).
  if (!hasTimeout && !tap) return res
  if (!res.body) return res
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return res

  const reader = res.body.getReader()
  let totalBytes = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const doRead = () => reader.read()
      const part = hasTimeout
        ? await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
            const id = setTimeout(() => {
              const err = new Error("SSE read timed out")
              ctl.abort(err)
              void reader.cancel(err)
              reject(err)
            }, ms)

            doRead().then(
              (part) => {
                clearTimeout(id)
                resolve(part)
              },
              (err) => {
                clearTimeout(id)
                reject(err)
              },
            )
          })
        : await doRead()

      if (part.done) {
        try {
          tap?.onDone?.({ totalBytes })
        } catch {
          // debug tap must never affect the main stream
        }
        ctrl.close()
        return
      }

      if (part.value) {
        totalBytes += part.value.byteLength
        try {
          tap?.onChunk?.(part.value)
        } catch {
          // debug tap must never affect the main stream
        }
      }
      ctrl.enqueue(part.value)
    },
    async cancel(reason) {
      if (hasTimeout) ctl.abort(reason)
      await reader.cancel(reason)
    },
  })

  return new Response(body, {
    headers: new Headers(res.headers),
    status: res.status,
    statusText: res.statusText,
  })
}

type BundledSDK = {
  languageModel(modelId: string): LanguageModelV3
}

const BUNDLED_PROVIDERS: Record<string, () => Promise<(opts: any) => BundledSDK>> = {
  "@ai-sdk/amazon-bedrock": () => import("@ai-sdk/amazon-bedrock").then((m) => m.createAmazonBedrock),
  "@ai-sdk/anthropic": () => import("@ai-sdk/anthropic").then((m) => m.createAnthropic),
  "@ai-sdk/azure": () => import("@ai-sdk/azure").then((m) => m.createAzure),
  "@ai-sdk/google": () => import("@ai-sdk/google").then((m) => m.createGoogleGenerativeAI),
  "@ai-sdk/google-vertex": () => import("@ai-sdk/google-vertex").then((m) => m.createVertex),
  "@ai-sdk/google-vertex/anthropic": () =>
    import("@ai-sdk/google-vertex/anthropic").then((m) => m.createVertexAnthropic),
  "@ai-sdk/openai": () => import("@ai-sdk/openai").then((m) => m.createOpenAI),
  "@ai-sdk/openai-compatible": () => import("@ai-sdk/openai-compatible").then((m) => m.createOpenAICompatible),
  "@openrouter/ai-sdk-provider": () => import("@openrouter/ai-sdk-provider").then((m) => m.createOpenRouter),
  "@ai-sdk/xai": () => import("@ai-sdk/xai").then((m) => m.createXai),
  "@ai-sdk/mistral": () => import("@ai-sdk/mistral").then((m) => m.createMistral),
  "@ai-sdk/groq": () => import("@ai-sdk/groq").then((m) => m.createGroq),
  "@ai-sdk/deepinfra": () => import("@ai-sdk/deepinfra").then((m) => m.createDeepInfra),
  "@ai-sdk/cerebras": () => import("@ai-sdk/cerebras").then((m) => m.createCerebras),
  "@ai-sdk/cohere": () => import("@ai-sdk/cohere").then((m) => m.createCohere),
  "@ai-sdk/gateway": () => import("@ai-sdk/gateway").then((m) => m.createGateway),
  "@ai-sdk/togetherai": () => import("@ai-sdk/togetherai").then((m) => m.createTogetherAI),
  "@ai-sdk/perplexity": () => import("@ai-sdk/perplexity").then((m) => m.createPerplexity),
  "@ai-sdk/vercel": () => import("@ai-sdk/vercel").then((m) => m.createVercel),
  "@ai-sdk/alibaba": () => import("@ai-sdk/alibaba").then((m) => m.createAlibaba),
  "gitlab-ai-provider": () => import("gitlab-ai-provider").then((m) => m.createGitLab),
  "@ai-sdk/github-copilot": () => import("./sdk/copilot").then((m) => m.createOpenaiCompatible),
  "venice-ai-sdk-provider": () => import("venice-ai-sdk-provider").then((m) => m.createVenice),
}

type CustomModelLoader = (sdk: any, modelID: string, options?: Record<string, any>) => Promise<any>
type CustomVarsLoader = (options: Record<string, any>) => Record<string, string>
type CustomDiscoverModels = () => Promise<Record<string, Model>>
type CustomLoader = (provider: Info) => Effect.Effect<{
  autoload: boolean
  getModel?: CustomModelLoader
  vars?: CustomVarsLoader
  options?: Record<string, any>
  discoverModels?: CustomDiscoverModels
}>

type CustomDep = {
  auth: (id: string) => Effect.Effect<Auth.Info | undefined>
  config: () => Effect.Effect<Config.Info>
  env: () => Effect.Effect<Record<string, string | undefined>>
  get: (key: string) => Effect.Effect<string | undefined>
}

function useLanguageModel(sdk: any) {
  return sdk.responses === undefined && sdk.chat === undefined
}

function custom(dep: CustomDep): Record<string, CustomLoader> {
  return {
    anthropic: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "anthropic-beta": "interleaved-thinking-2025-05-14,fine-grained-tool-streaming-2025-05-14",
          },
        },
      }),
    "kimi-proxy": () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "anthropic-version": "2023-06-01",
          },
          fetch: async (input: any, init?: any) => {
            if (init?.headers) {
              const headers = new Headers(init.headers)
              const apiKeyValue = headers.get("x-api-key")
              if (apiKeyValue && !headers.has("Authorization")) {
                headers.delete("x-api-key")
                headers.set("Authorization", `Bearer ${apiKeyValue}`)
              }
              headers.delete("anthropic-beta")
              init.headers = headers
            }

            // Inject prompt_cache_key: Kimi Coding Agent best practice for multi-turn
            // cache hit rate. @ai-sdk/anthropic doesn't set this natively (it's a
            // Moonshot extension, not standard Anthropic). Internal proxy accepts the field.
            // Use system-message hash as a stable per-session cache key.
            if (init?.method === "POST" && init?.body) {
              try {
                const body = JSON.parse(init.body as string)
                if (!body.prompt_cache_key) {
                  const systemStr = typeof body.system === "string" ? body.system : JSON.stringify(body.system ?? "")
                  if (systemStr) body.prompt_cache_key = String(Hash.fast(systemStr))
                }
                init.body = JSON.stringify(body)
              } catch {}
            }

            const maxRetries = 3
            const backoffMs = [5000, 10000, 20000]
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
              const res = await fetch(input, init)

              if (!res.ok && attempt === 0) {
                log.warn(`[kimi-proxy] request failed: ${res.status}`)
              }

              if (attempt < maxRetries) {
                let shouldRetry = res.status === 429
                if (!shouldRetry && res.headers.get("content-type")?.includes("application/json")) {
                  try {
                    const body = await res.clone().json()
                    // Proxy rate limit message — some proxies return Chinese error text
                    // instead of HTTP 429. Treat it as a retryable rate-limit condition.
                    if (body?.error?.message?.includes("访问限制")) shouldRetry = true
                  } catch {}
                }
                if (shouldRetry) {
                  await new Promise((r) => setTimeout(r, backoffMs[attempt]))
                  continue
                }
              }
              return res
            }
            return fetch(input, init)
          },
        },
      }),
    "glm52-gateway": () =>
      Effect.succeed({
        autoload: false,
        options: {
          fetch: async (input: any, init?: any) => {
            // GLM-5.2 JD Gateway Direct: rewrite SDK's /v1/chat/completions URL into
            // the signed gateway URL ?appid=&functionId=&t=&sign=<HMAC-SHA256>.
            // Ported from glm_sdk.py GatewayTransport — faithful 1:1 translation.
            const GLM52_SIGN_SECRET = process.env.GLM52_SIGN_SECRET
            if (!GLM52_SIGN_SECRET) {
              throw new Error(
                "GLM52_SIGN_SECRET env var is required for glm52-gateway provider",
              )
            }
            const GLM52_GATEWAY_ENDPOINT = process.env.GLM52_GATEWAY_ENDPOINT
            const GLM52_APPID = process.env.GLM52_APPID
            const GLM52_FUNCTION_ID = process.env.GLM52_FUNCTION_ID ?? "chat_completions"
            if (!GLM52_GATEWAY_ENDPOINT || !GLM52_APPID) {
              throw new Error(
                "GLM52_GATEWAY_ENDPOINT and GLM52_APPID env vars are required for glm52-gateway provider",
              )
            }

            // HMAC-SHA256: sorted params key → join values with "&" → hex digest
            const t = String(Date.now())
            const params: Record<string, string> = {
              appid: GLM52_APPID,
              functionId: GLM52_FUNCTION_ID,
              t,
            }
            const signStr = Object.keys(params)
              .sort()
              .filter((k) => params[k] !== "" && params[k] !== undefined)
              .map((k) => params[k])
              .join("&")
            const sign = createHmac("sha256", GLM52_SIGN_SECRET)
              .update(signStr)
              .digest("hex")
            const gatewayUrl = `${GLM52_GATEWAY_ENDPOINT}?appid=${GLM52_APPID}&functionId=${GLM52_FUNCTION_ID}&t=${t}&sign=${sign}`

            // Inject ptKey / loginType / tenant headers for JD gateway auth
            const headers = new Headers(init?.headers)
            const ptKey = process.env.GLM52_PTKEY
            if (ptKey) {
              headers.set("ptKey", ptKey)
              headers.set("loginType", process.env.GLM52_LOGIN_TYPE || "ERP")
              headers.set("tenant", process.env.GLM52_TENANT || "JD")
            }
            // Remove Authorization header — gateway uses ptKey, not Bearer token
            headers.delete("Authorization")
            init = { ...init, headers }

            return fetch(gatewayUrl, init)
          },
        },
      }),
    opencode: Effect.fnUntraced(function* (input: Info) {
      const env = yield* dep.env()
      const hasKey = iife(() => {
        if (input.env.some((item) => env[item])) return true
        return false
      })
      const ok =
        hasKey ||
        Boolean(yield* dep.auth(input.id)) ||
        Boolean((yield* dep.config()).provider?.["opencode"]?.options?.apiKey)

      // Never surface the free/public tier (cost.input === 0). Without a
      // subscription/key, hide the remaining (paid) models too — they can't be
      // used unauthenticated. So: authenticated -> subscription models only,
      // unauthenticated -> nothing.
      for (const [key, value] of Object.entries(input.models)) {
        if (!ok || value.cost.input === 0) delete input.models[key]
      }

      return {
        autoload: Object.keys(input.models).length > 0,
        options: {},
      }
    }),
    openai: () =>
      Effect.succeed({
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          return sdk.responses(modelID)
        },
        options: {},
      }),
    xai: () =>
      Effect.succeed({
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          return sdk.responses(modelID)
        },
        options: {},
      }),
    "github-copilot": () =>
      Effect.succeed({
        autoload: false,
        async getModel(sdk: any, modelID: string, _options?: Record<string, any>) {
          if (useLanguageModel(sdk)) return sdk.languageModel(modelID)
          return shouldUseCopilotResponsesApi(modelID) ? sdk.responses(modelID) : sdk.chat(modelID)
        },
        options: {},
      }),
    azure: Effect.fnUntraced(function* (provider: Info) {
      const env = yield* dep.env()
      const resource = iife(() => {
        const name = provider.options?.resourceName
        if (typeof name === "string" && name.trim() !== "") return name
        return env["AZURE_RESOURCE_NAME"]
      })

      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          if (useLanguageModel(sdk)) return sdk.languageModel(modelID)
          if (options?.["useCompletionUrls"]) {
            return sdk.chat(modelID)
          } else {
            return sdk.responses(modelID)
          }
        },
        options: {},
        vars(_options) {
          return {
            ...(resource && { AZURE_RESOURCE_NAME: resource }),
          }
        },
      }
    }),
    "azure-cognitive-services": Effect.fnUntraced(function* () {
      const resourceName = yield* dep.get("AZURE_COGNITIVE_SERVICES_RESOURCE_NAME")
      return {
        autoload: false,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          if (useLanguageModel(sdk)) return sdk.languageModel(modelID)
          if (options?.["useCompletionUrls"]) {
            return sdk.chat(modelID)
          } else {
            return sdk.responses(modelID)
          }
        },
        options: {
          baseURL: resourceName ? `https://${resourceName}.cognitiveservices.azure.com/openai` : undefined,
        },
      }
    }),
    "amazon-bedrock": Effect.fnUntraced(function* () {
      const providerConfig = (yield* dep.config()).provider?.["amazon-bedrock"]
      const auth = yield* dep.auth("amazon-bedrock")
      const env = yield* dep.env()

      // Region precedence: 1) config file, 2) env var, 3) default
      const configRegion = providerConfig?.options?.region
      const envRegion = env["AWS_REGION"]
      const defaultRegion = configRegion ?? envRegion ?? "us-east-1"

      // Profile: config file takes precedence over env var
      const configProfile = providerConfig?.options?.profile
      const envProfile = env["AWS_PROFILE"]
      const profile = configProfile ?? envProfile

      const awsAccessKeyId = env["AWS_ACCESS_KEY_ID"]

      // TODO: Using process.env directly because Env.set only updates a process.env shallow copy,
      // until the scope of the Env API is clarified (test only or runtime?)
      const awsBearerToken = iife(() => {
        const envToken = process.env.AWS_BEARER_TOKEN_BEDROCK
        if (envToken) return envToken
        if (auth?.type === "api") {
          process.env.AWS_BEARER_TOKEN_BEDROCK = auth.key
          return auth.key
        }
        return undefined
      })

      const awsWebIdentityTokenFile = env["AWS_WEB_IDENTITY_TOKEN_FILE"]

      const containerCreds = Boolean(
        process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
      )

      if (!profile && !awsAccessKeyId && !awsBearerToken && !awsWebIdentityTokenFile && !containerCreds)
        return { autoload: false }

      const { fromNodeProviderChain } = yield* Effect.promise(() => import("@aws-sdk/credential-providers"))

      const providerOptions: Record<string, any> = {
        region: defaultRegion,
      }

      // Only use credential chain if no bearer token exists
      // Bearer token takes precedence over credential chain (profiles, access keys, IAM roles, web identity tokens)
      if (!awsBearerToken) {
        // Build credential provider options (only pass profile if specified)
        const credentialProviderOptions = profile ? { profile } : {}

        providerOptions.credentialProvider = fromNodeProviderChain(credentialProviderOptions)
      }

      // Add custom endpoint if specified (endpoint takes precedence over baseURL)
      const endpoint = providerConfig?.options?.endpoint ?? providerConfig?.options?.baseURL
      if (endpoint) {
        providerOptions.baseURL = endpoint
      }

      return {
        autoload: true,
        options: providerOptions,
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          // Skip region prefixing if model already has a cross-region inference profile prefix
          // Models from models.dev may already include prefixes like us., eu., global., etc.
          const crossRegionPrefixes = ["global.", "us.", "eu.", "jp.", "apac.", "au."]
          if (crossRegionPrefixes.some((prefix) => modelID.startsWith(prefix))) {
            return sdk.languageModel(modelID)
          }

          // Region resolution precedence (highest to lowest):
          // 1. options.region from mimocode.json provider config
          // 2. defaultRegion from AWS_REGION environment variable
          // 3. Default "us-east-1" (baked into defaultRegion)
          const region = options?.region ?? defaultRegion

          let regionPrefix = region.split("-")[0]

          switch (regionPrefix) {
            case "us": {
              const modelRequiresPrefix = [
                "nova-micro",
                "nova-lite",
                "nova-pro",
                "nova-premier",
                "nova-2",
                "claude",
                "deepseek",
              ].some((m) => modelID.includes(m))
              const isGovCloud = region.startsWith("us-gov")
              if (modelRequiresPrefix && !isGovCloud) {
                modelID = `${regionPrefix}.${modelID}`
              }
              break
            }
            case "eu": {
              const regionRequiresPrefix = [
                "eu-west-1",
                "eu-west-2",
                "eu-west-3",
                "eu-north-1",
                "eu-central-1",
                "eu-south-1",
                "eu-south-2",
              ].some((r) => region.includes(r))
              const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "llama3", "pixtral"].some((m) =>
                modelID.includes(m),
              )
              if (regionRequiresPrefix && modelRequiresPrefix) {
                modelID = `${regionPrefix}.${modelID}`
              }
              break
            }
            case "ap": {
              const isAustraliaRegion = ["ap-southeast-2", "ap-southeast-4"].includes(region)
              const isTokyoRegion = region === "ap-northeast-1"
              if (
                isAustraliaRegion &&
                ["anthropic.claude-sonnet-4-5", "anthropic.claude-haiku"].some((m) => modelID.includes(m))
              ) {
                regionPrefix = "au"
                modelID = `${regionPrefix}.${modelID}`
              } else if (isTokyoRegion) {
                // Tokyo region uses jp. prefix for cross-region inference
                const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "nova-pro"].some((m) =>
                  modelID.includes(m),
                )
                if (modelRequiresPrefix) {
                  regionPrefix = "jp"
                  modelID = `${regionPrefix}.${modelID}`
                }
              } else {
                // Other APAC regions use apac. prefix
                const modelRequiresPrefix = ["claude", "nova-lite", "nova-micro", "nova-pro"].some((m) =>
                  modelID.includes(m),
                )
                if (modelRequiresPrefix) {
                  regionPrefix = "apac"
                  modelID = `${regionPrefix}.${modelID}`
                }
              }
              break
            }
          }

          return sdk.languageModel(modelID)
        },
      }
    }),
    llmgateway: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://mimo.xiaomi.com/coder/",
            "X-Title": "mimocode",
            "X-Source": "mimocode",
          },
        },
      }),
    openrouter: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://mimo.xiaomi.com/coder/",
            "X-Title": "mimocode",
            "X-OpenRouter-Categories": "programming,programming-app,cli-agent",
          },
        },
      }),
    nvidia: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://mimo.xiaomi.com/coder/",
            "X-Title": "mimocode",
          },
        },
      }),
    vercel: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "http-referer": "https://mimo.xiaomi.com/coder/",
            "x-title": "mimocode",
          },
        },
      }),
    "google-vertex": Effect.fnUntraced(function* (provider: Info) {
      const env = yield* dep.env()
      const project =
        provider.options?.project ?? env["GOOGLE_CLOUD_PROJECT"] ?? env["GCP_PROJECT"] ?? env["GCLOUD_PROJECT"]

      const location = String(
        provider.options?.location ??
          env["GOOGLE_VERTEX_LOCATION"] ??
          env["GOOGLE_CLOUD_LOCATION"] ??
          env["VERTEX_LOCATION"] ??
          "us-central1",
      )

      const autoload = Boolean(project)
      if (!autoload) return { autoload: false }
      return {
        autoload: true,
        vars(_options: Record<string, any>) {
          const endpoint = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`
          return {
            ...(project && { GOOGLE_VERTEX_PROJECT: project }),
            GOOGLE_VERTEX_LOCATION: location,
            GOOGLE_VERTEX_ENDPOINT: endpoint,
          }
        },
        options: {
          project,
          location,
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const { GoogleAuth } = await import("google-auth-library")
            const auth = new GoogleAuth()
            const client = await auth.getApplicationDefault()
            const token = await client.credential.getAccessToken()

            const headers = new Headers(init?.headers)
            headers.set("Authorization", `Bearer ${token.token}`)

            return fetch(input, { ...init, headers })
          },
        },
        async getModel(sdk: any, modelID: string) {
          const id = String(modelID).trim()
          return sdk.languageModel(id)
        },
      }
    }),
    "google-vertex-anthropic": Effect.fnUntraced(function* () {
      const env = yield* dep.env()
      const project = env["GOOGLE_CLOUD_PROJECT"] ?? env["GCP_PROJECT"] ?? env["GCLOUD_PROJECT"]
      const location = env["GOOGLE_CLOUD_LOCATION"] ?? env["VERTEX_LOCATION"] ?? "global"
      const autoload = Boolean(project)
      if (!autoload) return { autoload: false }
      return {
        autoload: true,
        options: {
          project,
          location,
        },
        async getModel(sdk: any, modelID) {
          const id = String(modelID).trim()
          return sdk.languageModel(id)
        },
      }
    }),
    "sap-ai-core": Effect.fnUntraced(function* () {
      const auth = yield* dep.auth("sap-ai-core")
      // TODO: Using process.env directly because Env.set only updates a shallow copy (not process.env),
      // until the scope of the Env API is clarified (test only or runtime?)
      const envServiceKey = iife(() => {
        const envAICoreServiceKey = process.env.AICORE_SERVICE_KEY
        if (envAICoreServiceKey) return envAICoreServiceKey
        if (auth?.type === "api") {
          process.env.AICORE_SERVICE_KEY = auth.key
          return auth.key
        }
        return undefined
      })
      const deploymentId = process.env.AICORE_DEPLOYMENT_ID
      const resourceGroup = process.env.AICORE_RESOURCE_GROUP

      return {
        autoload: !!envServiceKey,
        options: envServiceKey ? { deploymentId, resourceGroup } : {},
        async getModel(sdk: any, modelID: string) {
          return sdk(modelID)
        },
      }
    }),
    zenmux: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://mimo.xiaomi.com/coder/",
            "X-Title": "mimocode",
          },
        },
      }),
    gitlab: Effect.fnUntraced(function* (input: Info) {
      const {
        VERSION: GITLAB_PROVIDER_VERSION,
        isWorkflowModel,
        discoverWorkflowModels,
      } = yield* Effect.promise(() => import("gitlab-ai-provider"))

      const instanceUrl = (yield* dep.get("GITLAB_INSTANCE_URL")) || "https://gitlab.com"

      const auth = yield* dep.auth(input.id)
      const apiKey = yield* Effect.sync(() => {
        if (auth?.type === "oauth") return auth.access
        if (auth?.type === "api") return auth.key
        return undefined
      })
      const token = apiKey ?? (yield* dep.get("GITLAB_TOKEN"))

      const providerConfig = (yield* dep.config()).provider?.["gitlab"]
      const directory = yield* InstanceState.directory

      const aiGatewayHeaders = {
        "User-Agent": `mimocode/${InstallationVersion} gitlab-ai-provider/${GITLAB_PROVIDER_VERSION} (${os.platform()} ${os.release()}; ${os.arch()})`,
        "anthropic-beta": "context-1m-2025-08-07",
        ...providerConfig?.options?.aiGatewayHeaders,
      }

      const featureFlags = {
        duo_agent_platform_agentic_chat: true,
        duo_agent_platform: true,
        ...providerConfig?.options?.featureFlags,
      }

      return {
        autoload: !!token,
        options: {
          instanceUrl,
          apiKey: token,
          aiGatewayHeaders,
          featureFlags,
        },
        async getModel(sdk: any, modelID: string, options?: Record<string, any>) {
          if (modelID.startsWith("duo-workflow-")) {
            const workflowRef = typeof options?.workflowRef === "string" ? options.workflowRef : undefined
            // Use the static mapping if it exists, otherwise use duo-workflow with selectedModelRef
            const sdkModelID = isWorkflowModel(modelID) ? modelID : "duo-workflow"
            const workflowDefinition =
              typeof options?.workflowDefinition === "string" ? options.workflowDefinition : undefined
            const model = sdk.workflowChat(sdkModelID, {
              featureFlags,
              workflowDefinition,
            })
            if (workflowRef) {
              model.selectedModelRef = workflowRef
            }
            return model
          }
          return sdk.agenticChat(modelID, {
            aiGatewayHeaders,
            featureFlags,
          })
        },
        async discoverModels(): Promise<Record<string, Model>> {
          if (!apiKey) {
            log.info("gitlab model discovery skipped: no apiKey")
            return {}
          }

          try {
            const token = apiKey
            const getHeaders = (): Record<string, string> =>
              auth?.type === "api" ? { "PRIVATE-TOKEN": token } : { Authorization: `Bearer ${token}` }

            log.info("gitlab model discovery starting", { instanceUrl })
            const result = await discoverWorkflowModels({ instanceUrl, getHeaders }, { workingDirectory: directory })

            if (!result.models.length) {
              log.info("gitlab model discovery skipped: no models found", {
                project: result.project
                  ? {
                      id: result.project.id,
                      path: result.project.pathWithNamespace,
                    }
                  : null,
              })
              return {}
            }

            const models: Record<string, Model> = {}
            for (const m of result.models) {
              if (!input.models[m.id]) {
                models[m.id] = {
                  id: ModelID.make(m.id),
                  providerID: ProviderID.make("gitlab"),
                  name: `Agent Platform (${m.name})`,
                  family: "",
                  api: {
                    id: m.id,
                    url: instanceUrl,
                    npm: "gitlab-ai-provider",
                  },
                  status: "active",
                  headers: {},
                  options: { workflowRef: m.ref },
                  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
                  limit: { context: m.context, output: m.output },
                  capabilities: {
                    temperature: false,
                    reasoning: true,
                    attachment: true,
                    toolcall: true,
                    input: {
                      text: true,
                      audio: false,
                      image: true,
                      video: false,
                      pdf: true,
                    },
                    output: {
                      text: true,
                      audio: false,
                      image: false,
                      video: false,
                      pdf: false,
                    },
                    interleaved: false,
                  },
                  release_date: "",
                  variants: {},
                }
              }
            }

            log.info("gitlab model discovery complete", {
              count: Object.keys(models).length,
              models: Object.keys(models),
            })
            return models
          } catch (e) {
            log.warn("gitlab model discovery failed", { error: e })
            return {}
          }
        },
      }
    }),
    "cloudflare-workers-ai": Effect.fnUntraced(function* (input: Info) {
      // When baseURL is already configured (e.g. corporate config routing through a proxy/gateway),
      // skip the account ID check because the URL is already fully specified.
      if (input.options?.baseURL) return { autoload: false }

      const auth = yield* dep.auth(input.id)
      const env = yield* dep.env()
      const accountId = env["CLOUDFLARE_ACCOUNT_ID"] || (auth?.type === "api" ? auth.metadata?.accountId : undefined)
      if (!accountId)
        return {
          autoload: false,
          async getModel() {
            throw new Error(
              "CLOUDFLARE_ACCOUNT_ID is missing. Set it with: export CLOUDFLARE_ACCOUNT_ID=<your-account-id>",
            )
          },
        }

      const apiKey = yield* Effect.gen(function* () {
        const envToken = env["CLOUDFLARE_API_KEY"]
        if (envToken) return envToken
        if (auth?.type === "api") return auth.key
        return undefined
      })

      return {
        autoload: !!apiKey,
        options: {
          apiKey,
          headers: {
            "User-Agent": `mimocode/${InstallationVersion} cloudflare-workers-ai (${os.platform()} ${os.release()}; ${os.arch()})`,
          },
        },
        async getModel(sdk: any, modelID: string) {
          return sdk.languageModel(modelID)
        },
        vars(_options) {
          return {
            CLOUDFLARE_ACCOUNT_ID: accountId,
          }
        },
      }
    }),
    "cloudflare-ai-gateway": Effect.fnUntraced(function* (input: Info) {
      // When baseURL is already configured (e.g. corporate config), skip the ID checks.
      if (input.options?.baseURL) return { autoload: false }

      const auth = yield* dep.auth(input.id)
      const env = yield* dep.env()
      const accountId = env["CLOUDFLARE_ACCOUNT_ID"] || (auth?.type === "api" ? auth.metadata?.accountId : undefined)
      const gateway = env["CLOUDFLARE_GATEWAY_ID"] || (auth?.type === "api" ? auth.metadata?.gatewayId : undefined)

      if (!accountId || !gateway) {
        const missing = [
          !accountId ? "CLOUDFLARE_ACCOUNT_ID" : undefined,
          !gateway ? "CLOUDFLARE_GATEWAY_ID" : undefined,
        ].filter((x): x is string => Boolean(x))
        return {
          autoload: false,
          async getModel() {
            throw new Error(
              `${missing.join(" and ")} missing. Set with: ${missing.map((x) => `export ${x}=<value>`).join(" && ")}`,
            )
          },
        }
      }

      // Get API token from env or auth - required for authenticated gateways
      const apiToken = yield* Effect.gen(function* () {
        const envToken = env["CLOUDFLARE_API_TOKEN"] || env["CF_AIG_TOKEN"]
        if (envToken) return envToken
        if (auth?.type === "api") return auth.key
        return undefined
      })

      if (!apiToken) {
        throw new Error(
          "CLOUDFLARE_API_TOKEN (or CF_AIG_TOKEN) is required for Cloudflare AI Gateway. " +
            "Set it via environment variable or run `mimocode auth cloudflare-ai-gateway`.",
        )
      }

      // Use official ai-gateway-provider package (v2.x for AI SDK v5 compatibility)
      const { createAiGateway } = yield* Effect.promise(() => import("ai-gateway-provider"))
      const { createUnified } = yield* Effect.promise(() => import("ai-gateway-provider/providers/unified"))

      const metadata = iife(() => {
        if (input.options?.metadata) return input.options.metadata
        try {
          return JSON.parse(input.options?.headers?.["cf-aig-metadata"])
        } catch {
          return undefined
        }
      })
      const opts = {
        metadata,
        cacheTtl: input.options?.cacheTtl,
        cacheKey: input.options?.cacheKey,
        skipCache: input.options?.skipCache,
        collectLog: input.options?.collectLog,
        headers: {
          "User-Agent": `mimocode/${InstallationVersion} cloudflare-ai-gateway (${os.platform()} ${os.release()}; ${os.arch()})`,
        },
      }

      const aigateway = createAiGateway({
        accountId,
        gateway,
        apiKey: apiToken,
        ...(Object.values(opts).some((v) => v !== undefined) ? { options: opts } : {}),
      })
      const unified = createUnified()

      return {
        autoload: true,
        async getModel(_sdk: any, modelID: string, _options?: Record<string, any>) {
          // Model IDs use Unified API format: provider/model (e.g., "anthropic/claude-sonnet-4-5")
          return aigateway(unified(modelID))
        },
        options: {},
      }
    }),
    cerebras: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "X-Cerebras-3rd-Party-Integration": "mimocode",
          },
        },
      }),
    kilo: () =>
      Effect.succeed({
        autoload: false,
        options: {
          headers: {
            "HTTP-Referer": "https://mimo.xiaomi.com/coder/",
            "X-Title": "mimocode",
          },
        },
      }),
  }
}

const ProviderApiInfo = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  npm: Schema.String,
})

const ProviderModalities = Schema.Struct({
  text: Schema.Boolean,
  audio: Schema.Boolean,
  image: Schema.Boolean,
  video: Schema.Boolean,
  pdf: Schema.Boolean,
})

const ProviderInterleaved = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    field: Schema.Literals(["reasoning_content", "reasoning_details"]),
  }),
])

const ProviderCapabilities = Schema.Struct({
  temperature: Schema.Boolean,
  reasoning: Schema.Boolean,
  attachment: Schema.Boolean,
  toolcall: Schema.Boolean,
  input: ProviderModalities,
  output: ProviderModalities,
  interleaved: ProviderInterleaved,
})

const ProviderCacheCost = Schema.Struct({
  read: Schema.Number,
  write: Schema.Number,
})

const ProviderCost = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  cache: ProviderCacheCost,
  experimentalOver200K: Schema.optional(
    Schema.Struct({
      input: Schema.Number,
      output: Schema.Number,
      cache: ProviderCacheCost,
    }),
  ),
})

const ProviderLimit = Schema.Struct({
  context: Schema.Number,
  input: Schema.optional(Schema.Number),
  output: Schema.Number,
})

export const Model = Schema.Struct({
  id: ModelID,
  providerID: ProviderID,
  api: ProviderApiInfo,
  name: Schema.String,
  family: Schema.optional(Schema.String),
  capabilities: ProviderCapabilities,
  cost: ProviderCost,
  limit: ProviderLimit,
  status: Schema.Literals(["alpha", "beta", "deprecated", "active"]),
  options: Schema.Record(Schema.String, Schema.Any),
  headers: Schema.Record(Schema.String, Schema.String),
  release_date: Schema.String,
  variants: Schema.optional(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Any))),
  cacheTTL: Schema.optional(Schema.Number),
  cachePromptTTL: Schema.optional(Schema.Literals(["5m", "1h"])),
})
  .annotate({ identifier: "Model" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type Model = Types.DeepMutable<Schema.Schema.Type<typeof Model>>

export const Info = Schema.Struct({
  id: ProviderID,
  name: Schema.String,
  source: Schema.Literals(["env", "config", "custom", "api"]),
  env: Schema.Array(Schema.String),
  key: Schema.optional(Schema.String),
  options: Schema.Record(Schema.String, Schema.Any),
  models: Schema.Record(Schema.String, Model),
})
  .annotate({ identifier: "Provider" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type Info = Types.DeepMutable<Schema.Schema.Type<typeof Info>>

const DefaultModelIDs = Schema.Record(Schema.String, Schema.String)

export const ListResult = Schema.Struct({
  all: Schema.Array(Info),
  default: DefaultModelIDs,
  connected: Schema.Array(Schema.String),
}).pipe(withStatics((s) => ({ zod: zod(s) })))
export type ListResult = Types.DeepMutable<Schema.Schema.Type<typeof ListResult>>

export const ConfigProvidersResult = Schema.Struct({
  providers: Schema.Array(Info),
  default: DefaultModelIDs,
}).pipe(withStatics((s) => ({ zod: zod(s) })))
export type ConfigProvidersResult = Types.DeepMutable<Schema.Schema.Type<typeof ConfigProvidersResult>>

export function defaultModelIDs<T extends { models: Record<string, { id: string }> }>(providers: Record<string, T>) {
  return mapValues(providers, (item) => sort(Object.values(item.models))[0].id)
}

export interface Interface {
  readonly list: () => Effect.Effect<Record<ProviderID, Info>>
  readonly getProvider: (providerID: ProviderID) => Effect.Effect<Info>
  readonly getModel: (providerID: ProviderID, modelID: ModelID) => Effect.Effect<Model>
  readonly getLanguage: (model: Model) => Effect.Effect<LanguageModelV3>
  readonly closest: (
    providerID: ProviderID,
    query: string[],
  ) => Effect.Effect<{ providerID: ProviderID; modelID: string } | undefined>
  readonly getSmallModel: (providerID: ProviderID) => Effect.Effect<Model | undefined>
  readonly resolveModelRef: (ref: string, contextProviderID?: ProviderID) => Effect.Effect<Model>
  readonly defaultModel: () => Effect.Effect<{ providerID: ProviderID; modelID: ModelID }>
}

interface State {
  models: Map<string, LanguageModelV3>
  providers: Record<ProviderID, Info>
  sdk: Map<string, BundledSDK>
  modelLoaders: Record<string, CustomModelLoader>
  varsLoaders: Record<string, CustomVarsLoader>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Provider") {}

function cost(c: ModelsDev.Model["cost"]): Model["cost"] {
  const result: Model["cost"] = {
    input: c?.input ?? 0,
    output: c?.output ?? 0,
    cache: {
      read: c?.cache_read ?? 0,
      write: c?.cache_write ?? 0,
    },
  }
  if (c?.context_over_200k) {
    result.experimentalOver200K = {
      cache: {
        read: c.context_over_200k.cache_read ?? 0,
        write: c.context_over_200k.cache_write ?? 0,
      },
      input: c.context_over_200k.input,
      output: c.context_over_200k.output,
    }
  }
  return result
}

function fromModelsDevModel(provider: ModelsDev.Provider, model: ModelsDev.Model): Model {
  const base: Model = {
    id: ModelID.make(model.id),
    providerID: ProviderID.make(provider.id),
    name: model.name,
    family: model.family,
    api: {
      id: model.id,
      url: model.provider?.api ?? provider.api ?? "",
      npm: model.provider?.npm ?? provider.npm ?? "@ai-sdk/openai-compatible",
    },
    status: model.status ?? "active",
    headers: {},
    options: {},
    cost: cost(model.cost),
    limit: {
      context: model.limit.context,
      input: model.limit.input,
      output: model.limit.output,
    },
    capabilities: {
      temperature: model.temperature ?? false,
      reasoning: model.reasoning ?? false,
      attachment: model.attachment ?? false,
      toolcall: model.tool_call ?? true,
      input: {
        text: model.modalities?.input?.includes("text") ?? false,
        audio: model.modalities?.input?.includes("audio") ?? false,
        image: model.modalities?.input?.includes("image") ?? false,
        video: model.modalities?.input?.includes("video") ?? false,
        pdf: model.modalities?.input?.includes("pdf") ?? false,
      },
      output: {
        text: model.modalities?.output?.includes("text") ?? false,
        audio: model.modalities?.output?.includes("audio") ?? false,
        image: model.modalities?.output?.includes("image") ?? false,
        video: model.modalities?.output?.includes("video") ?? false,
        pdf: model.modalities?.output?.includes("pdf") ?? false,
      },
      // GLM-5.2 supports interleaved thinking (边思考边工具调用).
      // curl 测试证实: 可以同时输出 thinking + tool_use (如 list_dir('/tmp') + list_dir('/home')).
      // 覆盖 models.dev 数据中的 false 值。
      interleaved: isGLM52Family(provider.id) ? true : (model.interleaved ?? false),
    },
    release_date: model.release_date ?? "",
    variants: {},
  }

  return {
    ...base,
    variants: mapValues(ProviderTransform.variants(base), (v) => v),
  }
}

export function fromModelsDevProvider(provider: ModelsDev.Provider): Info {
  const models: Record<string, Model> = {}
  for (const [key, model] of Object.entries(provider.models)) {
    models[key] = fromModelsDevModel(provider, model)
    for (const [mode, opts] of Object.entries(model.experimental?.modes ?? {})) {
      const id = `${model.id}-${mode}`
      const base = fromModelsDevModel(provider, model)
      models[id] = {
        ...base,
        id: ModelID.make(id),
        name: `${model.name} ${mode[0].toUpperCase()}${mode.slice(1)}`,
        cost: opts.cost ? mergeDeep(base.cost, cost(opts.cost)) : base.cost,
        options: opts.provider?.body
          ? Object.fromEntries(
              Object.entries(opts.provider.body).map(([k, v]) => [
                k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
                v,
              ]),
            )
          : base.options,
        headers: opts.provider?.headers ?? base.headers,
      }
    }
  }
  return {
    id: ProviderID.make(provider.id),
    source: "custom",
    name: provider.name,
    env: provider.env ?? [],
    options: {},
    models,
  }
}

const layer: Layer.Layer<
  Service,
  never,
  Config.Service | Auth.Service | Plugin.Service | AppFileSystem.Service | Env.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const config = yield* Config.Service
    const auth = yield* Auth.Service
    const env = yield* Env.Service
    const plugin = yield* Plugin.Service

    const state = yield* InstanceState.make<State>(() =>
      Effect.gen(function* () {
        using _ = log.time("state")
        const bridge = yield* EffectBridge.make()
        const cfg = yield* config.get()
        const modelsDev = yield* Effect.promise(() => ModelsDev.get())
        const database = mapValues(modelsDev, fromModelsDevProvider)

        const providers: Record<ProviderID, Info> = {} as Record<ProviderID, Info>
        const languages = new Map<string, LanguageModelV3>()
        const modelLoaders: {
          [providerID: string]: CustomModelLoader
        } = {}
        const varsLoaders: {
          [providerID: string]: CustomVarsLoader
        } = {}
        const sdk = new Map<string, BundledSDK>()
        const discoveryLoaders: {
          [providerID: string]: CustomDiscoverModels
        } = {}
        const dep = {
          auth: (id: string) => auth.get(id).pipe(Effect.orDie),
          config: () => config.get(),
          env: () => env.all(),
          get: (key: string) => env.get(key),
        }

        log.info("init")

        function mergeProvider(providerID: ProviderID, provider: Partial<Info>) {
          const existing = providers[providerID]
          if (existing) {
            // @ts-expect-error
            providers[providerID] = mergeDeep(existing, provider)
            return
          }
          const match = database[providerID]
          if (!match) return
          // @ts-expect-error
          providers[providerID] = mergeDeep(match, provider)
        }

        // load plugins first so config() hook runs before reading cfg.provider
        const plugins = yield* plugin.list()

        // now read config providers - includes any modifications from plugin config() hook
        const configProviders = Object.entries(cfg.provider ?? {})
        const disabled = new Set(cfg.disabled_providers ?? [])
        const enabled = cfg.enabled_providers ? new Set(cfg.enabled_providers) : null

        function isProviderAllowed(providerID: ProviderID): boolean {
          if (enabled && !enabled.has(providerID)) return false
          if (disabled.has(providerID)) return false
          return true
        }

        // extend database from config
        for (const [providerID, provider] of configProviders) {
          const existing = database[providerID]
          const parsed: Info = {
            id: ProviderID.make(providerID),
            name: provider.name ?? existing?.name ?? providerID,
            env: provider.env ?? existing?.env ?? [],
            options: mergeDeep(existing?.options ?? {}, provider.options ?? {}),
            source: "config",
            models: existing?.models ?? {},
          }

          for (const [modelID, model] of Object.entries(provider.models ?? {})) {
            const existingModel = parsed.models[model.id ?? modelID]
            const apiID = model.id ?? existingModel?.api.id ?? modelID
            const apiNpm =
              model.provider?.npm ??
              provider.npm ??
              existingModel?.api.npm ??
              modelsDev[providerID]?.npm ??
              "@ai-sdk/openai-compatible"
            const name = iife(() => {
              if (model.name) return model.name
              if (model.id && model.id !== modelID) return modelID
              return existingModel?.name ?? modelID
            })
            const parsedModel: Model = {
              id: ModelID.make(modelID),
              api: {
                id: apiID,
                npm: apiNpm,
                url: model.provider?.api ?? provider?.api ?? existingModel?.api.url ?? modelsDev[providerID]?.api ?? "",
              },
              status: model.status ?? existingModel?.status ?? "active",
              name,
              providerID: ProviderID.make(providerID),
              capabilities: {
                temperature: model.temperature ?? existingModel?.capabilities.temperature ?? false,
                reasoning: model.reasoning ?? existingModel?.capabilities.reasoning ?? false,
                attachment: model.attachment ?? existingModel?.capabilities.attachment ?? false,
                toolcall: model.tool_call ?? existingModel?.capabilities.toolcall ?? true,
                input: {
                  text: model.modalities?.input?.includes("text") ?? existingModel?.capabilities.input.text ?? true,
                  audio: model.modalities?.input?.includes("audio") ?? existingModel?.capabilities.input.audio ?? false,
                  image: model.modalities?.input?.includes("image") ?? existingModel?.capabilities.input.image ?? false,
                  video: model.modalities?.input?.includes("video") ?? existingModel?.capabilities.input.video ?? false,
                  pdf: model.modalities?.input?.includes("pdf") ?? existingModel?.capabilities.input.pdf ?? false,
                },
                output: {
                  text: model.modalities?.output?.includes("text") ?? existingModel?.capabilities.output.text ?? true,
                  audio:
                    model.modalities?.output?.includes("audio") ?? existingModel?.capabilities.output.audio ?? false,
                  image:
                    model.modalities?.output?.includes("image") ?? existingModel?.capabilities.output.image ?? false,
                  video:
                    model.modalities?.output?.includes("video") ?? existingModel?.capabilities.output.video ?? false,
                  pdf: model.modalities?.output?.includes("pdf") ?? existingModel?.capabilities.output.pdf ?? false,
                },
                interleaved:
                  model.interleaved ??
                  existingModel?.capabilities.interleaved ??
                  (!existingModel && apiNpm === "@ai-sdk/openai-compatible" && apiID.includes("deepseek")
                    ? { field: "reasoning_content" }
                    : false),
              },
              cost: {
                input: model?.cost?.input ?? existingModel?.cost?.input ?? 0,
                output: model?.cost?.output ?? existingModel?.cost?.output ?? 0,
                cache: {
                  read: model?.cost?.cache_read ?? existingModel?.cost?.cache.read ?? 0,
                  write: model?.cost?.cache_write ?? existingModel?.cost?.cache.write ?? 0,
                },
              },
              options: mergeDeep(existingModel?.options ?? {}, model.options ?? {}),
              limit: {
                context: (() => {
                  const explicit = model.limit?.context ?? existingModel?.limit?.context
                  if (explicit !== undefined) return explicit
                  const key = `${providerID}/${modelID}`
                  if (!warnedContextDefaults.has(key)) {
                    warnedContextDefaults.add(key)
                    log.warn("limit.context not configured and not found in models.dev", {
                      providerID,
                      modelID,
                      defaulting_to: DEFAULT_CONTEXT_WINDOW,
                      fix: `Set limit.context explicitly in mimocode.json under provider.${providerID}.models.${modelID}`,
                    })
                  }
                  return DEFAULT_CONTEXT_WINDOW
                })(),
                input: model.limit?.input ?? existingModel?.limit?.input,
                output: model.limit?.output ?? existingModel?.limit?.output ?? 0,
              },
              headers: mergeDeep(existingModel?.headers ?? {}, model.headers ?? {}),
              family: model.family ?? existingModel?.family ?? "",
              release_date: model.release_date ?? existingModel?.release_date ?? "",
              cachePromptTTL: model.cachePromptTTL ?? existingModel?.cachePromptTTL,
              variants: {},
            }
            const merged = mergeDeep(ProviderTransform.variants(parsedModel), model.variants ?? {})
            parsedModel.variants = mapValues(
              pickBy(merged, (v) => !v.disabled),
              (v) => omit(v, ["disabled"]),
            )
            parsed.models[modelID] = parsedModel
          }
          database[providerID] = parsed
        }

        // load env (skipped in mimo-only mode so ANTHROPIC_API_KEY etc. don't auto-light other providers)
        // Exception: in JDCLOUD_ONLY mode, env loading is skipped globally BUT glm52-jdcloud
        // must still load its API key from env — otherwise provider.key is undefined and
        // the API key never reaches the HTTP Authorization header (400 "异常apikey").
        {
          const shouldLoadEnv =
            !Flag.MIMOCODE_DISABLE_PROVIDER_ENV ||
            (Flag.MIMOCODE_JDCLOUD_ONLY && !Flag.MIMOCODE_MIMO_ONLY)
          if (shouldLoadEnv) {
            const envs = yield* env.all()
            for (const [id, provider] of Object.entries(database)) {
              const providerID = ProviderID.make(id)
              const apiKey = provider.env.map((item) => envs[item]).find(Boolean)
              if (!apiKey) continue
              mergeProvider(providerID, {
                source: "env",
                key: provider.env.length === 1 ? apiKey : undefined,
              })
            }
          }
        }

        // load apikeys
        const auths = yield* auth.all().pipe(Effect.orDie)
        for (const [id, provider] of Object.entries(auths)) {
          const providerID = ProviderID.make(id)
          if (disabled.has(providerID)) continue
          if (provider.type === "api") {
            mergeProvider(providerID, {
              source: "api",
              key: provider.key,
            })
          }
        }

        // plugin auth loader - database now has entries for config providers
        for (const plugin of plugins) {
          if (!plugin.auth) continue
          const providerID = ProviderID.make(plugin.auth.provider)
          if (disabled.has(providerID)) continue

          const stored = yield* auth.get(providerID).pipe(Effect.orDie)
          if (!stored) continue
          if (!plugin.auth.loader) continue

          const options = yield* Effect.promise(() =>
            plugin.auth!.loader!(
              () => bridge.promise(auth.get(providerID).pipe(Effect.orDie)) as any,
              database[plugin.auth!.provider],
            ),
          )
          const opts = options ?? {}
          const patch: Partial<Info> = providers[providerID] ? { options: opts } : { source: "custom", options: opts }
          mergeProvider(providerID, patch)
        }

        for (const [id, fn] of Object.entries(custom(dep))) {
          const providerID = ProviderID.make(id)
          if (disabled.has(providerID)) continue
          const data = database[providerID]
          if (!data) {
            log.error("Provider does not exist in model list " + providerID)
            continue
          }
          const result = yield* fn(data)
          if (result && (result.autoload || providers[providerID])) {
            if (result.getModel) modelLoaders[providerID] = result.getModel
            if (result.vars) varsLoaders[providerID] = result.vars
            if (result.discoverModels) discoveryLoaders[providerID] = result.discoverModels
            const opts = result.options ?? {}
            const patch: Partial<Info> = providers[providerID] ? { options: opts } : { source: "custom", options: opts }
            mergeProvider(providerID, patch)
          }
        }

        // load config - re-apply with updated data
        for (const [id, provider] of configProviders) {
          const providerID = ProviderID.make(id)
          const partial: Partial<Info> = { source: "config" }
          if (provider.env) partial.env = provider.env
          if (provider.name) partial.name = provider.name
          if (provider.options) partial.options = provider.options
          mergeProvider(providerID, partial)
        }

        const gitlab = ProviderID.make("gitlab")
        if (discoveryLoaders[gitlab] && providers[gitlab] && isProviderAllowed(gitlab)) {
          yield* Effect.promise(async () => {
            try {
              const discovered = await discoveryLoaders[gitlab]()
              for (const [modelID, model] of Object.entries(discovered)) {
                if (!providers[gitlab].models[modelID]) {
                  providers[gitlab].models[modelID] = model
                }
              }
            } catch (e) {
              log.warn("state discovery error", { id: "gitlab", error: e })
            }
          })
        }

        for (const hook of plugins) {
          const p = hook.provider
          const models = p?.models
          if (!p || !models) continue

          const providerID = ProviderID.make(p.id)
          if (disabled.has(providerID)) continue

          const provider = providers[providerID]
          if (!provider) continue
          const pluginAuth = yield* auth.get(providerID).pipe(Effect.orDie)

          provider.models = yield* Effect.promise(async () => {
            const next = await models(provider, { auth: pluginAuth })
            return Object.fromEntries(
              Object.entries(next).map(([id, model]) => [
                id,
                {
                  ...model,
                  id: ModelID.make(id),
                  providerID,
                },
              ]),
            )
          })
        }

        for (const [id, provider] of Object.entries(providers)) {
          const providerID = ProviderID.make(id)
          if (!isProviderAllowed(providerID)) {
            delete providers[providerID]
            continue
          }

          const configProvider = cfg.provider?.[providerID]

          for (const [modelID, model] of Object.entries(provider.models)) {
            model.api.id = model.api.id ?? model.id ?? modelID
            if (
              modelID === "gpt-5-chat-latest" ||
              (providerID === ProviderID.openrouter && modelID === "openai/gpt-5-chat")
            )
              delete provider.models[modelID]
            if (model.status === "alpha" && !Flag.MIMOCODE_ENABLE_EXPERIMENTAL_MODELS) delete provider.models[modelID]
            if (model.status === "deprecated") delete provider.models[modelID]
            if (
              (configProvider?.blacklist && configProvider.blacklist.includes(modelID)) ||
              (configProvider?.whitelist && !configProvider.whitelist.includes(modelID))
            )
              delete provider.models[modelID]

            model.variants = mapValues(ProviderTransform.variants(model), (v) => v)

            const configVariants = configProvider?.models?.[modelID]?.variants
            if (configVariants && model.variants) {
              const merged = mergeDeep(model.variants, configVariants)
              model.variants = mapValues(
                pickBy(merged, (v) => !v.disabled),
                (v) => omit(v, ["disabled"]),
              )
            }
          }

          if (Object.keys(provider.models).length === 0) {
            delete providers[providerID]
            continue
          }

          log.info("found", { providerID })
        }

        if (Flag.MIMOCODE_JDCLOUD_ONLY) {
          const allowed = new Set([ProviderID.make("glm52-jdcloud"), ProviderID.make("jdcloud"), ProviderID.make("gpt55")])
          for (const id of Object.keys(providers)) {
            if (!allowed.has(ProviderID.make(id))) delete providers[ProviderID.make(id)]
          }
        }

        return {
          models: languages,
          providers,
          sdk,
          modelLoaders,
          varsLoaders,
        }
      }),
    )

    const list = Effect.fn("Provider.list")(() => InstanceState.use(state, (s) => s.providers))

    async function resolveSDK(model: Model, s: State, envs: Record<string, string | undefined>) {
      try {
        using _ = log.time("getSDK", {
          providerID: model.providerID,
        })
        const provider = s.providers[model.providerID]
        const options = { ...provider.options }

        if (model.providerID === "google-vertex" && !model.api.npm.includes("@ai-sdk/openai-compatible")) {
          delete options.fetch
        }

        if (model.api.npm.includes("@ai-sdk/openai-compatible") && options["includeUsage"] !== false) {
          options["includeUsage"] = true
        }

        const baseURL = iife(() => {
          let url =
            typeof options["baseURL"] === "string" && options["baseURL"] !== "" ? options["baseURL"] : model.api.url
          if (!url) return

          const loader = s.varsLoaders[model.providerID]
          if (loader) {
            const vars = loader(options)
            for (const [key, value] of Object.entries(vars)) {
              const field = "${" + key + "}"
              url = url.replaceAll(field, value)
            }
          }

          url = url.replace(/\$\{([^}]+)\}/g, (item, key) => {
            const val = envs[String(key)]
            return val ?? item
          })
          return url
        })

        if (baseURL !== undefined) options["baseURL"] = baseURL
        if (options["apiKey"] === undefined && options["authToken"] === undefined && provider.key) {
          // Anthropic-SDK providers use authToken; OpenAI-compatible providers use apiKey.
          // glm52-jdcloud, glm52-gateway, and gpt55 use @ai-sdk/openai-compatible and must NOT
          // use authToken — otherwise the API key is never injected into the
          // Authorization header, causing 400 "异常apikey" from upstream.
          if (
            model.providerID === "glm52" ||
            model.providerID === "kimi-proxy"
          ) {
            options["authToken"] = provider.key
          } else {
            options["apiKey"] = provider.key
          }
        }
        if (model.headers)
          options["headers"] = {
            ...options["headers"],
            ...model.headers,
          }

        const key = Hash.fast(
          JSON.stringify({
            providerID: model.providerID,
            npm: model.api.npm,
            options,
          }),
        )
        const existing = s.sdk.get(key)
        if (existing) return existing

        const customFetch = options["fetch"]
        const userChunkTimeout = options["chunkTimeout"]
        const chunkTimeout =
          typeof userChunkTimeout === "number"
            ? userChunkTimeout  // user-set value (incl. 0 / negative to disable)
            : DEFAULT_CHUNK_TIMEOUT
        delete options["chunkTimeout"]

        const requestTimeout = options["timeout"] !== undefined && options["timeout"] !== null && options["timeout"] !== false
          ? Number(options["timeout"])
          : DEFAULT_REQUEST_TIMEOUT
        const maxRetries = Number(process.env.MIMOCODE_MAX_RETRIES ?? DEFAULT_MAX_RETRIES)
        const retryDelay = Number(process.env.MIMOCODE_RETRY_DELAY ?? DEFAULT_RETRY_DELAY)
        const retryMaxDelay = Number(process.env.MIMOCODE_RETRY_MAX_DELAY ?? DEFAULT_RETRY_MAX_DELAY)
        const enableRetry = process.env.MIMOCODE_ENABLE_RETRY !== "false" && maxRetries > 0

        options["fetch"] = async (input: any, init?: BunFetchRequestInit) => {
          const fetchFn = customFetch ?? fetch
          const opts = init ?? {}
          const requestStartTime = Date.now()
          const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

          // Log request start
          const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.href : String(input)
          const requestBodySize = opts.body ? (typeof opts.body === "string" ? opts.body.length : JSON.stringify(opts.body).length) : 0
          log.info(`[${requestId}] → ${opts.method ?? "GET"} ${requestUrl} (body: ${requestBodySize}b, chunkTimeout: ${chunkTimeout}ms, timeout: ${requestTimeout}ms)`)

          // Build abort signals
          const chunkAbortCtl = typeof chunkTimeout === "number" && chunkTimeout > 0 ? new AbortController() : undefined
          const signals: AbortSignal[] = []
          if (opts.signal) signals.push(opts.signal)
          if (chunkAbortCtl) signals.push(chunkAbortCtl.signal)
          if (requestTimeout > 0) signals.push(AbortSignal.timeout(requestTimeout))

          const combined = signals.length === 0 ? null : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
          if (combined) opts.signal = combined

          // GLM-5.2 proxy: P2 fix consolidates strip + inject + cap into a single
          // applyGlm52BodyTransform call (mirror of applyGpt55BodyTransform). This
          // fixes the duplicate JSON.parse issue and adds a max_tokens soft-cap
          // (env GLM52_MAX_TOKENS_CAP, default 131072) symmetric to GPT-5.5.
          // IMPORTANT: keep `thinking` — GLM-5.2 is a reasoning model and rejects
          // requests without it with 400.
          // Holds this request's exact wire body so the tee reader can dump it
          // verbatim IF the upstream returns an empty SSE stream (totalBytes=0).
          // Auto-dump on empty is the reliable way to capture the ONE triggering
          // request out of dozens in a real session.
          let glm52WireBody: string | undefined
          // Passive debug tap installed on the main SSE stream (wrapSSE) when the
          // glm52 response-debug flag is on. Never clones the response.
          let sseDebugTap: SSEDebugTap | undefined
          // v3.1 (2026-07-31): Degraded-retry state for empty-sse recovery.
          // When the upstream returns 200+0-byte SSE, the retry mechanism re-invokes
          // executeFetch. On each empty-sse retry, we progressively reduce max_tokens
          // to 50% then 25% of the v3 cap, so even if the v3 cap was slightly too
          // aggressive for an edge-case body size, the retry will find a safe level.
          // The original body is preserved for re-transform.
          // v3.5 (2026-08-02): Extended to gpt55 — same upstream proxy, same empty-sse
          // symptom. GPT-5.5 uses reasoning_effort (not thinking.budget_tokens), so
          // degraded-retry only halves max_tokens for gpt55.
          let emptySseOriginalBody: Record<string, any> | undefined
          let emptySseRetries = 0
          if (isGLM52Family(model.providerID) && opts.body && opts.method === "POST") {
            try {
              const body = JSON.parse(opts.body as string)
              emptySseOriginalBody = body
              const transformed = applyGlm52BodyTransform(body, model.providerID)
              opts.body = JSON.stringify(transformed)
              glm52WireBody = opts.body as string
              // Dump the exact wire body so we can replay the empty-stream case
              // verbatim with curl and bisect which field triggers the upstream
              // 200-with-empty-SSE. Gated behind its own flag; overwrites each POST.
              if (process.env.MIMOCODE_DEBUG_GLM52_DUMP_BODY === "1") {
                try {
                  const os = await import("node:os")
                  const path = await import("node:path")
                  const fs = await import("node:fs/promises")
                  const dir = process.env.MIMOCODE_GLM52_DUMP_DIR || os.tmpdir()
                  const file = path.join(dir, `glm52-wire-${requestId}.json`)
                  await fs.writeFile(file, opts.body as string, "utf8")
                  log.info("[glm52-wire-dump] wrote wire body", { requestId, file })
                } catch (e) {
                  log.error("[glm52-wire-dump] failed", {
                    requestId,
                    error: e instanceof Error ? e.message : String(e),
                  })
                }
              }
              if (process.env.MIMOCODE_DEBUG_GLM52_SCHEMA) {
                const tools = Array.isArray(transformed?.tools) ? transformed.tools : []
                const actor = tools.find((t: any) => t?.name === "actor")
                log.info("[glm52-schema-debug] actor input_schema (model view)", {
                  tool_count: tools.length,
                  tool_names: tools.map((t: any) => t?.name),
                  reasoning_effort: transformed?.reasoning_effort,
                  max_tokens: transformed?.max_tokens,
                  thinking: transformed?.thinking,
                  actor_input_schema: JSON.stringify(actor?.input_schema ?? null, null, 2),
                })
              }
            } catch {
              // body not valid JSON — leave as-is
            }
            if (opts.headers) {
              const h = new Headers(opts.headers as HeadersInit)
              h.delete("anthropic-beta")
              // 2026-07-31: REMOVED forced `accept: text/event-stream` header.
              // The upstream LLM proxy now REJECTS requests with that header,
              // returning HTTP 406 "Token balance API returned not acceptable".
              // The previous empty-SSE issue has been resolved server-side —
              // streaming requests without the accept header now work correctly.
              // Force a fresh connection per request to avoid keep-alive socket
              // reuse interactions under high concurrency.
              h.set("connection", "close")
              opts.headers = h
            } else {
              opts.headers = new Headers({ connection: "close" })
            }
          }

          // GPT-5.5 proxy: strip HARD-FAIL params (temperature/top_p/stop_sequences),
          // inject reasoning_effort (v2.1 reversal of v1's reasoning:false), and
          // soft-cap max_tokens. Tension A resolved by streaming: transform.ts
          // maxOutputTokens returns 128K (declared budget); the cap default is also
          // 128K — validated via streaming probes (27116 deltas / 1.6MB / 152s at
          // max_tokens=128000). Non-streaming long output hits empty-body at ~120s,
          // but MiMoCode agent loop uses streamText (llm.ts:554) with no non-streaming
          // gpt55 path, so cap matches declared budget. Set GPT55_MAX_TOKENS_CAP
          // lower (e.g. 16000) only for non-streaming use. Mirror of the glm52 block;
          // env var GPT55_REASONING_EFFORT is also read by overflow.ts (tension B).
          if (model.providerID === "gpt55" && opts.body && opts.method === "POST") {
            try {
              const body = JSON.parse(opts.body as string)
              emptySseOriginalBody = body
              opts.body = JSON.stringify(applyGpt55BodyTransform(body))
            } catch {
              // body not valid JSON — leave as-is
            }
            if (opts.headers) {
              const h = new Headers(opts.headers as HeadersInit)
              h.delete("anthropic-beta")
              // Mirror glm52: force a fresh connection per request to avoid
              // keep-alive socket reuse causing empty SSE streams under the
              // upstream LLM proxy.
              h.set("connection", "close")
              opts.headers = h
            } else {
              opts.headers = new Headers({ connection: "close" })
            }
          }

          // Strip openai itemId metadata following what codex does
          if (model.api.npm === "@ai-sdk/openai" && opts.body && opts.method === "POST") {
            try {
              const body = JSON.parse(opts.body as string)
              const isAzure = model.providerID.includes("azure")
              const keepIds = isAzure && body.store === true
              if (!keepIds && Array.isArray(body.input)) {
                for (const item of body.input) {
                  if ("id" in item) {
                    delete item.id
                  }
                }
                opts.body = JSON.stringify(body)
              }
            } catch {
              // body not valid JSON — leave as-is
            }
          }

          // Execute request with retry logic
          const executeFetch = async (): Promise<Response> => {
            const attemptStartTime = Date.now()
            try {
              // v3.1: Degraded-retry — if previous attempt got empty-sse, reduce
              // max_tokens before re-sending. Each retry halves the cap: 50% → 25%.
              // This handles edge cases where body size is near a boundary and the
              // v3 cap was marginally too high for that specific request shape.
              // v3.5: Extended to gpt55 — uses applyGpt55BodyTransform instead of
              // applyGlm52BodyTransform. GPT-5.5 has no thinking.budget_tokens.
              if (emptySseRetries > 0 && emptySseOriginalBody) {
                let retransformed: Record<string, any>
                if (model.providerID === "gpt55") {
                  retransformed = applyGpt55BodyTransform({ ...emptySseOriginalBody })
                } else {
                  retransformed = applyGlm52BodyTransform({ ...emptySseOriginalBody }, model.providerID)
                }
                const currentCap = typeof retransformed.max_tokens === "number" ? retransformed.max_tokens : 131_072
                const degradedCap = Math.max(4_000, Math.floor(currentCap / Math.pow(2, emptySseRetries)))
                retransformed.max_tokens = degradedCap
                // v3.2: Also degrade thinking.budget_tokens — the upstream proxy
                // enforces a limit on max_tokens + budget_tokens COMBINED. Halving
                // only max_tokens is insufficient when budget_tokens is large.
                // Each retry halves budget_tokens too (floor 4000).
                // v3.3: Default budget is now 16000 (was 32000), so halving gives
                // 8000 → 4000 across 2 retries — still adequate for reasoning.
                // GPT-5.5 does not have thinking.budget_tokens — skip.
                if (retransformed.thinking && typeof retransformed.thinking === "object") {
                  const curBudget = Number(retransformed.thinking.budget_tokens || retransformed.thinking.budgetTokens || 0)
                  if (curBudget > 0) {
                    const degradedBudget = Math.max(4_000, Math.floor(curBudget / Math.pow(2, emptySseRetries)))
                    if (retransformed.thinking.budget_tokens !== undefined) {
                      retransformed.thinking.budget_tokens = degradedBudget
                    } else if (retransformed.thinking.budgetTokens !== undefined) {
                      retransformed.thinking.budgetTokens = degradedBudget
                    }
                    log.warn(`[${requestId}] ${model.providerID} degraded-retry #${emptySseRetries}: budget_tokens reduced to ${degradedBudget}`)
                  }
                }
                opts.body = JSON.stringify(retransformed)
                if (isGLM52Family(model.providerID)) {
                  glm52WireBody = opts.body as string
                }
                log.warn(`[${requestId}] ${model.providerID} degraded-retry #${emptySseRetries}: max_tokens reduced to ${degradedCap}`)
              }
              const res = await fetchFn(input, {
                ...opts,
                // @ts-ignore see here: https://github.com/oven-sh/bun/issues/16682
                timeout: false,
              })
              const attemptDuration = Date.now() - attemptStartTime

              // Log response
              const contentType = res.headers.get("content-type") ?? "unknown"
              const responseBodySize = res.headers.get("content-length") ?? "unknown"
              const isSSE = contentType.includes("text/event-stream")
              log.info(`[${requestId}] ← ${res.status} ${res.statusText} (${contentType}, body: ${responseBodySize}b, duration: ${attemptDuration}ms${isSSE ? ", SSE stream" : ""})`)

              // Log error responses with details
              if (!res.ok) {
                const errorBody = await res.clone().text().catch(() => "<unable to read body>")
                const errorPreview = errorBody.slice(0, 500)
                log.error(`[${requestId}] request failed: ${res.status} ${res.statusText}`, {
                  providerID: model.providerID,
                  status: res.status,
                  statusText: res.statusText,
                  bodyPreview: errorPreview,
                  duration: attemptDuration,
                })
              }

              // GLM-5.2 debug logging: log response headers and initial content for troubleshooting
              // empty output issues. Only logs when MIMOCODE_DEBUG_GLM52_RESPONSE is set.
              if (isGLM52Family(model.providerID) && process.env.MIMOCODE_DEBUG_GLM52_RESPONSE === "1") {
                log.info("[glm52-response-debug] response received", {
                  requestId,
                  status: res.status,
                  statusText: res.statusText,
                  contentType: res.headers.get("content-type"),
                  contentLength: res.headers.get("content-length"),
                  duration: attemptDuration,
                })

                // SAFE DEBUG TAP (replaces the old res.clone() tee).
                //
                // Root cause of glm52-empty-output: the previous implementation
                // did `res.clone()` and spun up a SECOND concurrent reader of the
                // SSE stream. Under Bun, cloning a streaming Response tees the
                // underlying socket; the two branches race, and the AI SDK's
                // main-stream branch could end up reading 0 bytes even though the
                // upstream returned a full body (verified: curl AND raw Bun fetch
                // replays of the exact wire body always return 15-28KB non-empty).
                //
                // Fix: never clone. Instead install a passive tap on the SINGLE
                // main-stream reader inside wrapSSE, which observes bytes as they
                // flow to the AI SDK — one reader, no race, main stream untouched.
                if (res.ok && isSSE) {
                  const MAX_BYTES = 32 * 1024 // cap raw dump at 32KB
                  const decoder = new TextDecoder()
                  let raw = ""
                  let truncated = false
                  sseDebugTap = {
                    onChunk(bytes) {
                      if (raw.length < MAX_BYTES) {
                        raw += decoder.decode(bytes, { stream: true })
                      } else {
                        truncated = true
                      }
                    },
                    onDone({ totalBytes }) {
                      if (raw.length > MAX_BYTES) {
                        raw = raw.slice(0, MAX_BYTES)
                        truncated = true
                      }
                      log.info("[glm52-sse-raw] upstream SSE bytes", {
                        requestId,
                        totalBytes,
                        truncated,
                        raw,
                      })
                      // AUTO-DUMP ON EMPTY: when upstream returns 200 but 0 SSE
                      // bytes reach the AI SDK, persist the EXACT wire body that
                      // triggered it so it can be replayed with
                      // scripts/glm52_replay_wire.sh and bisected.
                      if (totalBytes === 0 && glm52WireBody) {
                        void (async () => {
                          try {
                            const os = await import("node:os")
                            const path = await import("node:path")
                            const fs = await import("node:fs/promises")
                            const dir = process.env.MIMOCODE_GLM52_DUMP_DIR || os.tmpdir()
                            const file = path.join(dir, `glm52-empty-${requestId}.json`)
                            await fs.writeFile(file, glm52WireBody!, "utf8")
                            log.warn("[glm52-empty-dump] EMPTY SSE body — dumped triggering wire body", {
                              requestId,
                              file,
                            })
                          } catch (e) {
                            log.error("[glm52-empty-dump] failed", {
                              requestId,
                              error: e instanceof Error ? e.message : String(e),
                            })
                          }
                        })()
                      }
                    },
                  }
                }
              }

              // GLM-5.2 / GPT-5.5 EMPTY-SSE AUTO-RETRY (approved fix).
              //
              // Even with a single-reader wrapSSE (no res.clone tee), the upstream
              // proxy occasionally returns "200 OK + text/event-stream" and then
              // immediately EOFs with 0 SSE bytes on REUSED keep-alive connections
              // under high concurrency — affecting BOTH glm52 and gpt55 providers.
              // The identical wire body replayed on a fresh connection always returns
              // a full non-empty stream, so a retry (which — combined with
              // `Connection: close` above — opens a new socket) reliably recovers.
              //
              // Strategy: peek the FIRST chunk of the SSE body. If the stream is
              // empty (done on the first read), throw a retryable error so `retry()`
              // re-invokes executeFetch on a fresh connection. If a first chunk
              // arrives, losslessly reassemble it with the remaining reader into a
              // new Response so downstream (wrapSSE / AI SDK) reads the full stream.
              if ((isGLM52Family(model.providerID) || model.providerID === "gpt55") && res.ok && isSSE && res.body) {
                const reader = res.body.getReader()
                let first: ReadableStreamReadResult<Uint8Array>
                try {
                  first = await reader.read()
                } catch (peekErr) {
                  // Reading the first chunk failed (socket reset etc.) — surface as
                  // a retryable error so a fresh connection is attempted.
                  reader.releaseLock()
                  try {
                    const sig = opts.signal as AbortSignal | undefined
                    const reason = sig?.reason
                    log.warn(`[${requestId}] [glm52-empty-signal-probe] peek threw`, {
                      peekError: peekErr instanceof Error ? `${peekErr.name}: ${peekErr.message}` : String(peekErr),
                      signalAborted: sig?.aborted ?? null,
                      signalReason: reason === undefined ? null : reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason),
                    })
                  } catch {}
                  throw new Error(`empty-sse-stream: peek failed: ${peekErr instanceof Error ? peekErr.message : String(peekErr)}`)
                }

                if (first.done || !first.value || first.value.byteLength === 0) {
                  // Upstream returned 200 headers then immediately EOF'd the body.
                  reader.releaseLock()
                  // [glm52-empty-signal-probe] Confirm whether the empty stream was
                  // caused by a client-side abort (scoped AbortController released /
                  // AI SDK cancel / request timeout) rather than a genuine upstream EOF.
                  // opts.signal here is the COMBINED signal (AbortSignal.any of AI SDK
                  // signal + chunk-timeout + request-timeout).
                  try {
                    const sig = opts.signal as AbortSignal | undefined
                    const reason = sig?.reason
                    log.warn(`[${requestId}] [glm52-empty-signal-probe] signal state at empty-stream detection`, {
                      firstDone: first.done,
                      firstHasValue: !!first.value,
                      firstByteLength: first.value?.byteLength ?? 0,
                      signalPresent: !!sig,
                      signalAborted: sig?.aborted ?? null,
                      signalReason: reason === undefined ? null : reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason),
                    })
                  } catch {}
                  // Dump the EXACT wire body that triggered the empty stream so it
                  // can be replayed/bisected. (The wrapSSE debug tap never runs on
                  // this path because we throw before wrapping, so dump here.)
                  if (glm52WireBody) {
                    try {
                      const os = await import("node:os")
                      const path = await import("node:path")
                      const fs = await import("node:fs/promises")
                      const dir = process.env.MIMOCODE_GLM52_DUMP_DIR || os.tmpdir()
                      const file = path.join(dir, `glm52-emptysse-${requestId}.json`)
                      await fs.writeFile(file, glm52WireBody, "utf8")
                      // Also capture the EXACT request headers + url so the replay
                      // can be made byte-identical to what MiMoCode actually sent.
                      const hdrObj: Record<string, string> = {}
                      try {
                        const hh = new Headers(opts.headers as HeadersInit)
                        hh.forEach((v, k) => {
                          hdrObj[k] = k.toLowerCase().includes("authorization") || k.toLowerCase().includes("api-key") ? `<redacted len=${v.length}>` : v
                        })
                      } catch {}
                      await fs.writeFile(path.join(dir, `glm52-emptysse-${requestId}.headers.json`), JSON.stringify({ url: requestUrl, method: opts.method, headers: hdrObj }, null, 2), "utf8")
                      log.warn(`[${requestId}] [glm52-emptysse-dump] dumped triggering wire body + headers`, { file, headers: hdrObj })
                    } catch {}
                  }
                  log.warn(`[${requestId}] ${model.providerID} upstream returned 200 with EMPTY SSE stream — will retry on a fresh connection${emptySseRetries > 0 ? ` with degraded max_tokens` : ""}`)
                  emptySseRetries++
                  throw new Error("empty-sse-stream: upstream 200 with 0 SSE bytes")
                }

                // Non-empty: rebuild a lossless stream = first chunk + remaining reader.
                const firstChunk = first.value
                const rebuilt = new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(firstChunk)
                  },
                  async pull(controller) {
                    try {
                      const part = await reader.read()
                      if (part.done) {
                        controller.close()
                        reader.releaseLock()
                        return
                      }
                      controller.enqueue(part.value)
                    } catch (streamErr) {
                      controller.error(streamErr)
                      try { reader.releaseLock() } catch {}
                    }
                  },
                  cancel(reason) {
                    void reader.cancel(reason)
                  },
                })
                return new Response(rebuilt, {
                  status: res.status,
                  statusText: res.statusText,
                  headers: res.headers,
                })
              }

              return res
            } catch (error) {
              const attemptDuration = Date.now() - attemptStartTime
              const errorMessage = error instanceof Error ? error.message : String(error)
              const isAbortError = errorMessage.includes("aborted") || errorMessage.includes("abort")

              log.error(`[${requestId}] request error: ${errorMessage} (duration: ${attemptDuration}ms)`, {
                providerID: model.providerID,
                error: errorMessage,
                duration: attemptDuration,
                isAbortError,
              })

              throw error
            }
          }

          // Apply retry logic for retryable errors
          let res: Response
          if (enableRetry) {
            try {
              res = await retry(executeFetch, {
                attempts: maxRetries,
                delay: retryDelay,
                maxDelay: retryMaxDelay,
                retryIf: (error) => {
                  const message = error instanceof Error ? error.message : String(error)
                  if (error instanceof DOMException) return false
                  const isTimeout = message === "SSE read timed out"
                  const isNetworkError = isRetryableError(error)
                  const isEmptySSE = message.includes("empty-sse-stream")
                  const shouldRetry = isTimeout || isNetworkError || isEmptySSE
                  if (shouldRetry) {
                    log.warn(`[${requestId}] retrying after error: ${message}`)
                  }
                  return shouldRetry
                },
              })
            } catch (retryError) {
              const totalDuration = Date.now() - requestStartTime
              const errorMessage = retryError instanceof Error ? retryError.message : String(retryError)
              log.error(`[${requestId}] all ${maxRetries} retries exhausted after ${totalDuration}ms: ${errorMessage}`, {
                providerID: model.providerID,
                totalDuration,
                maxRetries,
              })
              throw retryError
            }
          } else {
            res = await executeFetch()
          }

          const totalDuration = Date.now() - requestStartTime

          // Summary log for completed requests
          if (res.ok) {
            log.info(`[${requestId}] request completed successfully in ${totalDuration}ms`)
          } else if (!enableRetry) {
            log.warn(`[${requestId}] request failed with ${res.status} after ${totalDuration}ms (retry disabled)`)
          }

          // Wrap the SSE stream when either a chunk-timeout guard is needed OR a
          // debug tap is installed. wrapSSE reads the stream with a SINGLE reader
          // and passes bytes straight through, so it never introduces a second
          // concurrent consumer (unlike the old res.clone() tee). When neither is
          // needed, the response is returned untouched.
          if (!chunkAbortCtl && !sseDebugTap) return res
          const ctl = chunkAbortCtl ?? new AbortController()
          return wrapSSE(res, chunkTimeout, ctl, sseDebugTap)
        }

        const bundledLoader = BUNDLED_PROVIDERS[model.api.npm]
        if (bundledLoader) {
          log.info("using bundled provider", {
            providerID: model.providerID,
            pkg: model.api.npm,
          })
          const factory = await bundledLoader()
          const loaded = factory({
            name: model.providerID,
            ...options,
          })
          s.sdk.set(key, loaded)
          return loaded as SDK
        }

        let installedPath: string
        if (!model.api.npm.startsWith("file://")) {
          const item = await Npm.add(model.api.npm)
          if (!item.entrypoint) throw new Error(`Package ${model.api.npm} has no import entrypoint`)
          installedPath = item.entrypoint
        } else {
          log.info("loading local provider", { pkg: model.api.npm })
          installedPath = model.api.npm
        }

        // `installedPath` is a local entry path or an existing `file://` URL. Normalize
        // only path inputs so Node on Windows accepts the dynamic import.
        const importSpec = installedPath.startsWith("file://") ? installedPath : pathToFileURL(installedPath).href
        const mod = await import(importSpec)

        const fn = mod[Object.keys(mod).find((key) => key.startsWith("create"))!]
        const loaded = fn({
          name: model.providerID,
          ...options,
        })
        s.sdk.set(key, loaded)
        return loaded as SDK
      } catch (e) {
        throw new InitError({ providerID: model.providerID }, { cause: e })
      }
    }

    const getProvider = Effect.fn("Provider.getProvider")((providerID: ProviderID) =>
      InstanceState.use(state, (s) => s.providers[providerID]),
    )

    const getModel = Effect.fn("Provider.getModel")(function* (providerID: ProviderID, modelID: ModelID) {
      const s = yield* InstanceState.get(state)
      const provider = s.providers[providerID]
      if (!provider) {
        const available = Object.keys(s.providers)
        const matches = fuzzysort.go(providerID, available, { limit: 3, threshold: -10000 })
        throw new ModelNotFoundError({ providerID, modelID, suggestions: matches.map((m) => m.target) })
      }

      const info = provider.models[modelID]
      if (!info) {
        const available = Object.keys(provider.models)
        const matches = fuzzysort.go(modelID, available, { limit: 3, threshold: -10000 })
        throw new ModelNotFoundError({ providerID, modelID, suggestions: matches.map((m) => m.target) })
      }
      return info
    })

    const getLanguage = Effect.fn("Provider.getLanguage")(function* (model: Model) {
      const s = yield* InstanceState.get(state)
      const envs = yield* env.all()
      const key = `${model.providerID}/${model.id}`
      if (s.models.has(key)) return s.models.get(key)!

      return yield* Effect.promise(async () => {
        const provider = s.providers[model.providerID]
        const sdk = await resolveSDK(model, s, envs)

        try {
          const language = s.modelLoaders[model.providerID]
            ? await s.modelLoaders[model.providerID](sdk, model.api.id, {
                ...provider.options,
                ...model.options,
              })
            : sdk.languageModel(model.api.id)
          s.models.set(key, language)
          return language
        } catch (e) {
          if (e instanceof NoSuchModelError)
            throw new ModelNotFoundError(
              {
                modelID: model.id,
                providerID: model.providerID,
              },
              { cause: e },
            )
          throw e
        }
      })
    })

    const closest = Effect.fn("Provider.closest")(function* (providerID: ProviderID, query: string[]) {
      const s = yield* InstanceState.get(state)
      const provider = s.providers[providerID]
      if (!provider) return undefined
      for (const item of query) {
        for (const modelID of Object.keys(provider.models)) {
          if (modelID.includes(item)) return { providerID, modelID }
        }
      }
      return undefined
    })

    const resolveModelRef = Effect.fn("Provider.resolveModelRef")(function* (
      ref: string,
      contextProviderID?: ProviderID,
    ) {
      // Literal "provider/model" — unchanged path.
      if (ref.includes("/")) {
        const parsed = parseModel(ref)
        return yield* getModel(parsed.providerID, parsed.modelID)
      }

      // Otherwise it's a group name.
      const cfg = yield* config.get()
      const group = cfg.model_groups?.[ref]
      if (!group) {
        if (BUILTIN_TIERS.has(ref)) {
          const fallback = yield* defaultModel()
          return yield* getModel(fallback.providerID, fallback.modelID)
        }
        const names = Object.keys(cfg.model_groups ?? {})
        const matches = fuzzysort.go(ref, names, { limit: 3, threshold: -10000 })
        throw new ModelGroupNotFoundError({ group: ref, suggestions: matches.map((m) => m.target) })
      }

      const def = typeof group === "string" ? group : group.default
      const members = typeof group === "string" ? [group] : (group.models ?? [group.default])

      // Provider-aware: prefer a member on the caller's provider.
      if (contextProviderID) {
        for (const member of members) {
          const parsed = parseModel(member)
          if (parsed.providerID !== contextProviderID) continue
          const resolved = yield* getModel(parsed.providerID, parsed.modelID).pipe(Effect.exit)
          if (resolved._tag === "Success") return resolved.value
        }
      }

      // Fall back to the group default.
      const parsedDefault = parseModel(def)
      return yield* getModel(parsedDefault.providerID, parsedDefault.modelID)
    })

    const getSmallModel = Effect.fn("Provider.getSmallModel")(function* (providerID: ProviderID) {
      const cfg = yield* config.get()

      // Explicit small_model literal wins (back-compat).
      if (cfg.small_model) {
        const parsed = parseModel(cfg.small_model)
        return yield* getModel(parsed.providerID, parsed.modelID)
      }

      // Otherwise route through the `lite` tier: configured lite group
      // (provider-aware) → else the built-in tier fallback to defaultModel().
      return yield* resolveModelRef("lite", providerID)
    })

    const defaultModel = Effect.fn("Provider.defaultModel")(function* () {
      const cfg = yield* config.get()
      if (cfg.model) return parseModel(cfg.model)

      const s = yield* InstanceState.get(state)
      const recent = yield* fs.readJson(path.join(Global.Path.state, "model.json")).pipe(
        Effect.map((x): { providerID: ProviderID; modelID: ModelID }[] => {
          if (!isRecord(x) || !Array.isArray(x.recent)) return []
          return x.recent.flatMap((item) => {
            if (!isRecord(item)) return []
            if (typeof item.providerID !== "string") return []
            if (typeof item.modelID !== "string") return []
            return [{ providerID: ProviderID.make(item.providerID), modelID: ModelID.make(item.modelID) }]
          })
        }),
        Effect.catch(() => Effect.succeed([] as { providerID: ProviderID; modelID: ModelID }[])),
      )
      for (const entry of recent) {
        const provider = s.providers[entry.providerID]
        if (!provider) continue
        if (!provider.models[entry.modelID]) continue
        return { providerID: entry.providerID, modelID: entry.modelID }
      }

      const mimo = s.providers[ProviderID.make("mimo")]
      if (mimo?.models[ModelID.make("mimo-auto")]) {
        return { providerID: mimo.id, modelID: ModelID.make("mimo-auto") }
      }

      const provider = Object.values(s.providers).find((p) => !cfg.provider || Object.keys(cfg.provider).includes(p.id))
      if (!provider) throw new Error("no providers found")
      const [model] = sort(Object.values(provider.models))
      if (!model) throw new Error("no models found")
      return {
        providerID: provider.id,
        modelID: model.id,
      }
    })

    return Service.of({ list, getProvider, getModel, getLanguage, closest, getSmallModel, defaultModel, resolveModelRef })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Env.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Auth.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
  ),
)

const priority = ["gpt-5", "claude-sonnet-4", "big-pickle", "gemini-3-pro"]
export function sort<T extends { id: string }>(models: T[]) {
  return sortBy(
    models,
    [(model) => priority.findIndex((filter) => model.id.includes(filter)), "desc"],
    [(model) => (model.id.includes("latest") ? 0 : 1), "asc"],
    [(model) => model.id, "desc"],
  )
}

export function parseModel(model: string) {
  const [providerID, ...rest] = model.split("/")
  return {
    providerID: ProviderID.make(providerID),
    modelID: ModelID.make(rest.join("/")),
  }
}

export const ModelNotFoundError = NamedError.create(
  "ProviderModelNotFoundError",
  z.object({
    providerID: ProviderID.zod,
    modelID: ModelID.zod,
    suggestions: z.array(z.string()).optional(),
  }),
)

export const ModelGroupNotFoundError = NamedError.create(
  "ProviderModelGroupNotFoundError",
  z.object({
    group: z.string(),
    suggestions: z.array(z.string()).optional(),
  }),
)

export const InitError = NamedError.create(
  "ProviderInitError",
  z.object({
    providerID: ProviderID.zod,
  }),
)
