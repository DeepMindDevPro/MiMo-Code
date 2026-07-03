// Real-LLM end-to-end verification of Dynamic Workflows changes.
//
// Tests that the 5 changes work with a real GLM-5.2 model:
//   - handoff:true → StructuredOutput returns {result, handoff}
//   - verify() → multiple real agents converge
//   - parallel() + handoff → multiple agents each return structured handoff
//
// Gated behind RUN_WORKFLOW_E2E=1 so it never runs in the normal suite.
// Run with:
//   RUN_WORKFLOW_E2E=1 bun test test/workflow/e2e-dynamic-workflows.test.ts
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { readFileSync } from "fs"
import path from "path"
import { Session } from "../../src/session"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { WorkflowRuntime } from "../../src/workflow/runtime"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { makeLayer } from "./lib"

const ENABLED = process.env["RUN_WORKFLOW_E2E"] === "1"

function realConfig() {
  const configPath = path.resolve(__dirname, "..", "..", "..", "..", ".mimocode", "mimocode.jsonc")
  const raw = readFileSync(configPath, "utf8")
  const full = JSON.parse(raw)
  const glm52 = full.provider?.glm52
  if (!glm52) throw new Error("no glm52 provider in " + configPath)
  if (!process.env["GLM52_API_KEY"]) throw new Error("GLM52_API_KEY not set")
  return { provider: { glm52 } }
}

const realRef = { providerID: ProviderID.make("glm52"), modelID: ModelID.make("GLM-5.2") }

const it = testEffect(makeLayer())
const maybe = ENABLED ? it.live : it.live.skip

describe("Dynamic Workflows real-LLM e2e", () => {
  if (!ENABLED) {
    test("skipped (set RUN_WORKFLOW_E2E=1 to run against GLM-5.2)", () => {
      expect(true).toBe(true)
    })
  }

  maybe(
    "handoff:true returns {result, handoff} from real GLM-5.2",
    () =>
      provideTmpdirInstance(
        (dir) =>
          Effect.gen(function* () {
            const runtime = yield* WorkflowRuntime.Service
            const session = yield* Session.Service
            const parent = yield* session.create({
              title: "e2e-handoff",
              permission: [{ permission: "*", pattern: "*", action: "allow" }],
            })
            const script = [
              `export const meta = { name: "e2e-handoff", description: "test handoff with real LLM" }`,
              `const r = await agent("Write a one-line hello world function in TypeScript. Keep it minimal.", { handoff: true })`,
              `return r`,
            ].join("\n")
            const { runID } = yield* runtime.start({
              script,
              sessionID: parent.id,
              parentActorID: "main",
              model: realRef,
              agentTimeoutMs: 60_000,
              scriptDeadlineMs: 120_000,
            })
            const outcome = yield* runtime.wait({ runID })

            yield* Effect.sync(() => {
              // eslint-disable-next-line no-console
              console.log("E2E-HANDOFF outcome:", JSON.stringify(outcome, null, 2))
            })

            expect(outcome.status).toBe("completed")
            const result = (outcome as { result: { result: string; handoff: string } }).result
            expect(result).not.toBeNull()
            expect(typeof result.result).toBe("string")
            expect(result.result.length).toBeGreaterThan(0)
            expect(typeof result.handoff).toBe("string")
            expect(result.handoff.length).toBeGreaterThan(0)
          }),
        { git: true, config: realConfig() },
      ),
    180_000,
  )

  maybe(
    "verify() converges with 3 real review agents (majority)",
    () =>
      provideTmpdirInstance(
        (dir) =>
          Effect.gen(function* () {
            const runtime = yield* WorkflowRuntime.Service
            const session = yield* Session.Service
            const parent = yield* session.create({
              title: "e2e-verify",
              permission: [{ permission: "*", pattern: "*", action: "allow" }],
            })
            const script = [
              `export const meta = { name: "e2e-verify", description: "test verify with real LLM" }`,
              `const code = "function add(a, b) { return a + b }"`,
              `const result = await verify([`,
              `  () => agent("Review this code for security issues. If clean, reply with 'OK'. If issues, reply with 'FAIL: <reason>'. Code: " + code),`,
              `  () => agent("Review this code for correctness. If correct, reply with 'OK'. If issues, reply with 'FAIL: <reason>'. Code: " + code),`,
              `  () => agent("Review this code for performance. If fine, reply with 'OK'. If issues, reply with 'FAIL: <reason>'. Code: " + code),`,
              `], { convergeOn: "majority", maxRounds: 1 })`,
              `return result`,
            ].join("\n")
            const { runID } = yield* runtime.start({
              script,
              sessionID: parent.id,
              parentActorID: "main",
              model: realRef,
              agentTimeoutMs: 60_000,
              scriptDeadlineMs: 180_000,
            })
            const outcome = yield* runtime.wait({ runID })

            yield* Effect.sync(() => {
              // eslint-disable-next-line no-console
              console.log("E2E-VERIFY outcome:", JSON.stringify(outcome, null, 2))
            })

            expect(outcome.status).toBe("completed")
            const result = (outcome as {
              result: { converged: boolean; round: number; results: unknown[] }
            }).result
            expect(result.results).toHaveLength(3)
            // For trivial add() code, majority should converge (at least 2 pass)
            expect(result.converged).toBe(true)
          }),
        { git: true, config: realConfig() },
      ),
    300_000,
  )

  maybe(
    "parallel + handoff: 2 agents each return {result, handoff}",
    () =>
      provideTmpdirInstance(
        (dir) =>
          Effect.gen(function* () {
            const runtime = yield* WorkflowRuntime.Service
            const session = yield* Session.Service
            const parent = yield* session.create({
              title: "e2e-parallel-handoff",
              permission: [{ permission: "*", pattern: "*", action: "allow" }],
            })
            const script = [
              `export const meta = { name: "e2e-parallel-handoff", description: "parallel handoff with real LLM" }`,
              `const results = await parallel([`,
              `  () => agent("Write a one-line function that reverses a string in TypeScript.", { handoff: true }),`,
              `  () => agent("Write a one-line function that checks if a number is even in TypeScript.", { handoff: true }),`,
              `])`,
              `return results`,
            ].join("\n")
            const { runID } = yield* runtime.start({
              script,
              sessionID: parent.id,
              parentActorID: "main",
              model: realRef,
              agentTimeoutMs: 60_000,
              scriptDeadlineMs: 180_000,
            })
            const outcome = yield* runtime.wait({ runID })

            yield* Effect.sync(() => {
              // eslint-disable-next-line no-console
              console.log("E2E-PARALLEL-HANDOFF outcome:", JSON.stringify(outcome, null, 2))
            })

            expect(outcome.status).toBe("completed")
            const results = (outcome as {
              result: Array<{ result: string; handoff: string }>
            }).result
            expect(results).toHaveLength(2)
            for (const r of results) {
              expect(r).not.toBeNull()
              expect(typeof r.result).toBe("string")
              expect(r.result.length).toBeGreaterThan(0)
              expect(typeof r.handoff).toBe("string")
              expect(r.handoff.length).toBeGreaterThan(0)
            }
          }),
        { git: true, config: realConfig() },
      ),
    300_000,
  )
})
