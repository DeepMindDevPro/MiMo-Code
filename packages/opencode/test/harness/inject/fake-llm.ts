import { Effect } from "effect"
import { TestLLMServer } from "@test/lib/llm-server"

/**
 * FakeLLM injector.
 *
 * Thin scripting layer over the existing {@link TestLLMServer}. Every server
 * method is an `Effect`, so a "script" is just a function `(llm) => Effect`.
 * Compose sequences with {@link sequence}; read counters with {@link calls} /
 * {@link pending}; await a call count with {@link wait}.
 *
 * Mapping to the HarnessLoop failure modes (§4.2):
 * - success  → normal turn
 * - fail     → transport/stream error (counted toward circuit breaker)
 * - timeout  → hang (turn never resolves; used with FakeClock to drive the
 *   15-min wait-timeout path, R3)
 * - httpError→ HTTP error (retried by provider resilience)
 * - downThenUp→ fail N then success (health-check recovery path)
 *
 * Note: a true `Effect.die` (orDie path, §4.2 P0-U4) is injected via
 * {@link CrashInjector.die}, not here — the LLM server can only simulate
 * transport-level failures.
 */

export type LLM = TestLLMServer["Service"]

/** A script queues items onto the LLM server. */
export type Script = (llm: LLM) => Effect.Effect<void>

export const success = (text = "ok"): Script => (llm) => llm.text(text)
export const fail = (message = "boom"): Script => (llm) => llm.fail(message)
export const timeout = (): Script => (llm) => llm.hang
export const httpError = (status = 500, body = "err"): Script => (llm) => llm.error(status, body)
export const reset = (): Script => (llm) => llm.reset

/** Queue `n` failures then a success — simulates down→up recovery. */
export const downThenUp = (n: number, message = "boom"): Script => (llm) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) yield* llm.fail(message)
    yield* llm.text("recovered")
  })

/** Apply a sequence of scripts in order. */
export const sequence = (...scripts: Script[]): Script => (llm) =>
  Effect.gen(function* () {
    for (const s of scripts) yield* s(llm)
  })

/** Apply a script to a live server. */
export const run = (script: Script, llm: LLM): Effect.Effect<void> => script(llm)

// --- counters / observers -------------------------------------------------

export const calls = (llm: LLM): Effect.Effect<number> => llm.calls
export const pending = (llm: LLM): Effect.Effect<number> => llm.pending
export const inputs = (llm: LLM): Effect.Effect<Record<string, unknown>[]> => llm.inputs

/** Block until the server has received at least `count` calls. */
export const wait = (llm: LLM, count: number): Effect.Effect<void> => llm.wait(count)
