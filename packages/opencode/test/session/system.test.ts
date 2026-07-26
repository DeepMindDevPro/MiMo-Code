import { describe, expect, test } from "bun:test"
import { provider } from "../../src/session/system"
import type { Provider } from "../../src/provider"
import PROMPT_DEFAULT from "../../src/session/prompt/default.txt"
import PROMPT_GPT from "../../src/session/prompt/gpt.txt"
import PROMPT_ANTHROPIC from "../../src/session/prompt/anthropic.txt"
import PROMPT_GEMINI from "../../src/session/prompt/gemini.txt"
import PROMPT_KIMI_K27_CODE from "../../src/session/prompt/kimi-k27-code.txt"
import PROMPT_GLM52 from "../../src/session/prompt/glm52.txt"
import PROMPT_GPT55 from "../../src/session/prompt/gpt55.txt"

// system.ts reads only model.providerID and model.api.id, so a minimal cast
// suffices. system.ts:providerID==="gpt55" gate sits BEFORE the api.id branches
// (defensive position — immune to api.id case drift).
function mk(providerID: string, apiId: string): Provider.Model {
  return {
    providerID,
    api: { id: apiId, npm: "@ai-sdk/anthropic", url: "" },
  } as unknown as Provider.Model
}

describe("system.provider — GPT-5.5 routing (L0 fix)", () => {
  test("gpt55 providerID with UPPERCASE api.id GPT-5.5 → PROMPT_GPT55 (the bug fixed)", () => {
    // v1 bug: api.id.includes("gpt") is case-sensitive; "GPT-5.5" did not match
    // and fell through to PROMPT_DEFAULT. The providerID gate fixes this.
    const result = provider(mk("gpt55", "GPT-5.5"))
    expect(result[0]).toBe(PROMPT_GPT55)
  })

  test("gpt55 providerID with lowercase api.id gpt-5.5 → PROMPT_GPT55 (defensive position)", () => {
    // Even though lowercase "gpt-5.5" WOULD match the :24 gpt branch, the
    // providerID gate (placed first) must win — proving the gate is needed
    // and correctly ordered before the api.id gpt branch.
    const result = provider(mk("gpt55", "gpt-5.5"))
    expect(result[0]).toBe(PROMPT_GPT55)
  })

  test("gpt55 returns a non-empty array", () => {
    const result = provider(mk("gpt55", "GPT-5.5"))
    expect(Array.isArray(result)).toBe(true)
    expect(result.length).toBe(1)
    expect(typeof result[0]).toBe("string")
    expect(result[0].length).toBeGreaterThan(0)
  })
})

describe("system.provider — regression (other models unaffected)", () => {
  test("glm52 → PROMPT_GLM52", () => {
    expect(provider(mk("glm52", "glm-5.2"))[0]).toBe(PROMPT_GLM52)
  })

  test("claude → PROMPT_ANTHROPIC", () => {
    expect(provider(mk("anthropic", "claude-3-5-sonnet"))[0]).toBe(PROMPT_ANTHROPIC)
  })

  test("gemini- → PROMPT_GEMINI", () => {
    expect(provider(mk("google", "gemini-2.0-flash"))[0]).toBe(PROMPT_GEMINI)
  })

  test("kimi-k2.7 → PROMPT_KIMI_K27_CODE", () => {
    expect(provider(mk("kimi-jd", "kimi-k2.7-code"))[0]).toBe(PROMPT_KIMI_K27_CODE)
  })

  test("plain gpt (providerID openai) → PROMPT_GPT, NOT PROMPT_GPT55", () => {
    // Proves the gpt55 gate only catches providerID==="gpt55"; a generic gpt
    // model still routes to the generic gpt prompt.
    expect(provider(mk("openai", "gpt-5"))[0]).toBe(PROMPT_GPT)
  })

  test("unknown model → PROMPT_DEFAULT", () => {
    expect(provider(mk("foo", "bar"))[0]).toBe(PROMPT_DEFAULT)
  })
})
