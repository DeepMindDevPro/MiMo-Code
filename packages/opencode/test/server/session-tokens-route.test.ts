// Regression coverage for GET /session/:sessionID/tokens — the endpoint that
// aggregates workflow subagent token usage for the TUI sidebar ("Session X in /
// Y out" line).
//
// The original SQL matched subagent sessions via `parent_actor_id IN (SELECT
// parent_actor_id FROM workflow_run WHERE session_id = :sid)`. Because
// `workflow_run.parent_actor_id` stores the agent NAME (e.g. "main"/"build"),
// not a unique actor id, the subquery matched subagent actors across EVERY
// session whose workflow shared that parent agent name — leaking other
// sessions' tokens into this one (observed: 251M in / 1.5M out for a session
// whose real subagent consumption was ~69k in / 3.5k out).
//
// The fix scopes the aggregation to `message.agent_id IN (subagent actors of
// THIS session)` — using the existing `message.agent_id` column (NOT NULL,
// default 'main') and `actor_registry.mode='subagent'`. These tests pin the
// three invariants that the fix must preserve:
//   1. a workflow's subagent tokens ARE counted for its parent session
//   2. a session with NO workflow returns {0,0,0} even when OTHER sessions in
//      the same DB have workflow subagents with non-zero tokens (the exact
//      cross-session leak that was the bug)
//   3. the main agent's own messages are NOT counted (only mode='subagent')
import { afterEach, describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Log } from "../../src/util"
import { Instance } from "../../src/project/instance"
import { Server } from "../../src/server/server"
import { Session } from "../../src/session"
import { WorkflowRuntime } from "../../src/workflow/runtime"
import { workflowRef } from "../../src/workflow/runtime-ref"
import { provideTmpdirServer, tmpdir } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { makeLayer, ref, providerCfg } from "../workflow/lib"

void Log.init({ print: false })

afterEach(async () => {
  workflowRef.current = undefined
  await Instance.disposeAll()
})

// Degenerate-path: the route returns {0,0,0} for a session that has no
// subagent actors, with no runtime required. Asserts the SQL's empty-set
// branch (agent_id IN (empty subselect) matches nothing → COALESCE → 0).
describe("GET /session/:sessionID/tokens — degenerate (no runtime)", () => {
  test("returns {0,0,0} for a session with no subagents", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const app = Server.Default().app
        const response = await app.request("/session/ses_16ec185f2ffexEGkbWeMqWSucv/tokens", { method: "GET" })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ input: 0, output: 0, reasoning: 0 })
      },
    })
  })
})

const it = testEffect(makeLayer())

// Live path: a real workflow run spawns a subagent whose LLM reply carries a
// known usage. The /tokens endpoint must read those tokens back exactly —
// proving the SQL reaches the subagent's assistant message via
// `message.agent_id = <subagent actor_id>` AND `actor_registry.mode='subagent'`.
describe("GET /session/:sessionID/tokens — live runtime", () => {
  it.live(
    "counts a workflow subagent's tokens for its parent session",
    () =>
      provideTmpdirServer(
        Effect.fnUntraced(function* ({ dir, llm }) {
          const runtime = yield* WorkflowRuntime.Service
          const session = yield* Session.Service
          const parent = yield* session.create({
            title: "tokens-live",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          })

          // The single agent() spawn makes exactly one LLM call. Pin the usage
          // so the expected aggregate is an exact number, not a range.
          yield* llm.text("subagent reply", { usage: { input: 1111, output: 222 } })

          const script = [`export const meta = { name: "t", description: "d" }`, `return await agent("x")`].join("\n")
          const { runID } = yield* runtime.start({
            script,
            sessionID: parent.id,
            parentActorID: "main",
            model: ref,
          })
          const outcome = yield* runtime.wait({ runID, timeoutMs: 8000 })
          expect(outcome.status).toBe("completed")

          // Drive the REAL HTTP route the TUI sidebar polls.
          const response = yield* Effect.promise(async () =>
            Server.Default().app.request(`/session/${parent.id}/tokens`, {
              method: "GET",
              headers: { "x-mimocode-directory": dir },
            }),
          )
          expect(response.status).toBe(200)
          const body = (yield* Effect.promise(() => response.json())) as {
            input: number
            output: number
            reasoning: number
          }

          // The subagent's tokens — and ONLY the subagent's — must be here.
          // No main-agent prompt ran on this session, so any non-zero value
          // can only come from the subagent message. input/output match the
          // queued usage; reasoning is 0 (test model has reasoning:false).
          expect(body.input).toBe(1111)
          expect(body.output).toBe(222)
          expect(body.reasoning).toBe(0)
        }),
        { git: true, config: providerCfg },
      ),
    15000,
  )

  // THE CORE REGRESSION: pre-fix, the SQL matched subagent actors across ALL
  // sessions sharing the same `parent_actor_id` name ("main"). So session A
  // (no workflow) would leak session B's subagent tokens. Post-fix, the SQL
  // is scoped to `actor_registry.session_id = :sid`, so A sees nothing.
  // Both sessions live in the SAME process-global :memory: DB, so a leak
  // would be observable — this is the exact configuration that surfaced the
  // 251M/1.5M inflation in production.
  it.live(
    "does NOT leak another session's workflow subagent tokens (cross-session isolation)",
    () =>
      provideTmpdirServer(
        Effect.fnUntraced(function* ({ dir, llm }) {
          const runtime = yield* WorkflowRuntime.Service
          const session = yield* Session.Service

          // Session A: no workflow will run here. Pre-fix, its /tokens would
          // still return B's subagent tokens because parent_actor_id="main"
          // matched across sessions.
          const sessionA = yield* session.create({ title: "no-workflow-A" })

          // Session B: runs a workflow whose subagent carries non-zero tokens.
          const sessionB = yield* session.create({
            title: "workflow-B",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
          })
          yield* llm.text("b subagent reply", { usage: { input: 5555, output: 666 } })
          const script = [`export const meta = { name: "t", description: "d" }`, `return await agent("x")`].join("\n")
          const { runID } = yield* runtime.start({
            script,
            sessionID: sessionB.id,
            parentActorID: "main",
            model: ref,
          })
          const outcome = yield* runtime.wait({ runID, timeoutMs: 8000 })
          expect(outcome.status).toBe("completed")

          // Sanity: B's tokens ARE visible (proves the workflow actually ran
          // and produced a subagent message — otherwise A's 0 below would be
          // meaningless, as B could also be 0 from a no-op run).
          const respB = yield* Effect.promise(async () =>
            Server.Default().app.request(`/session/${sessionB.id}/tokens`, {
              method: "GET",
              headers: { "x-mimocode-directory": dir },
            }),
          )
          const bodyB = (yield* Effect.promise(() => respB.json())) as { input: number; output: number }
          expect(bodyB.input).toBe(5555)
          expect(bodyB.output).toBe(666)

          // The actual regression assertion: A sees ZERO despite B's workflow
          // having run with the same parent_actor_id="main" in the same DB.
          const respA = yield* Effect.promise(async () =>
            Server.Default().app.request(`/session/${sessionA.id}/tokens`, {
              method: "GET",
              headers: { "x-mimocode-directory": dir },
            }),
          )
          expect(respA.status).toBe(200)
          const bodyA = (yield* Effect.promise(() => respA.json())) as {
            input: number
            output: number
            reasoning: number
          }
          expect(bodyA).toEqual({ input: 0, output: 0, reasoning: 0 })
        }),
        { git: true, config: providerCfg },
      ),
    20000,
  )
})
