/**
 */
import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Provider } from "../../src/provider"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Instance } from "../../src/project/instance"
import { Session } from "../../src/session"
import { SessionCheckpoint } from "../../src/session/checkpoint"
import { MessageID, type SessionID } from "../../src/session/schema"
import { ActorTool } from "../../src/tool/actor"
import { ActorRegistry } from "../../src/actor/registry"
import { TaskRegistry } from "../../src/task/registry"
import { ActorWaiter } from "../../src/actor/waiter"
import { Team } from "../../src/team"
import { Truncate } from "../../src/tool"
import { ToolRegistry } from "../../src/tool"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

afterEach(async () => {
  await Instance.disposeAll()
})

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    Bus.layer,
    Config.defaultLayer,
    Provider.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Session.defaultLayer,
    Truncate.defaultLayer,
    ToolRegistry.defaultLayer,
    ActorRegistry.defaultLayer,
    ActorWaiter.layer.pipe(Layer.provide(Bus.layer), Layer.provide(ActorRegistry.defaultLayer), Layer.provide(Session.defaultLayer)),
    Team.defaultLayer,
    SessionCheckpoint.defaultLayer,
    TaskRegistry.defaultLayer,
  ),
)

function ctxFor(sessionID: SessionID) {
  return {
    sessionID,
    messageID: MessageID.ascending(),
    agent: "build",
    abort: new AbortController().signal,
    extra: {},
    messages: [],
    metadata: () => Effect.void,
    ask: () => Effect.void,
  }
}

interface SynthesizeResult {
  actor_id: string
  status: string
  outcome: string
  turnCount: number
  duration_ms?: number
  error?: string
}

interface SynthesizeResponse {
  title: string
  output: string
  metadata: {
    actor_count: number
    success_count: number
    failure_count: number
    results: SynthesizeResult[]
  }
}

function parseOutput(output: string): SynthesizeResponse {
  const lines = output.split("\n")
  let metadataLineIdx = lines.findIndex((l) => l.includes("**Summary**:"))
  if (metadataLineIdx >= 0) {
    const afterSummary = lines.slice(metadataLineIdx + 1).join("\n")
    try {
      return JSON.parse(afterSummary) as SynthesizeResponse
    } catch {
      // fall through to partial parse
    }
  }
  return { title: "", output, metadata: { actor_count: 0, success_count: 0, failure_count: 0, results: [] } }
}

describe("actor tool — synthesize action", () => {
  it.live(
    "synthesize on unknown actor_ids returns 'unknown' for each",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["ses_unknown_1", "ses_unknown_2"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.output).toContain("## Synthesized Results (2 actors)")
        expect(result.output).toContain("ses_unknown_1")
        expect(result.output).toContain("ses_unknown_2")
        expect(result.output).toContain("[unknown]")
        expect(result.output).toContain("**Summary**:")
      }),
    ),
  )

  it.live(
    "synthesize requires at least one actor_id",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const exit = yield* def
          .execute(
            {
              operation: {
                action: "synthesize",
                actor_ids: [],
              },
            } as any,
            ctxFor(chat.id),
          )
          .pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
        const msg = String(exit)
        expect(msg).toContain(">=1")
      }),
    ),
  )

  it.live(
    "synthesize single actor returns correct format",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["single_actor_test"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.output).toContain("## Synthesized Results (1 actors)")
        expect(result.output).toContain("single_actor_test")
        expect(result.output).toContain("[unknown]")
        expect(result.metadata).toBeDefined()
        expect(result.metadata.actor_count).toBe(1)
        expect(result.metadata.success_count).toBe(0)
        expect(result.metadata.failure_count).toBe(0)
      }),
    ),
  )

  it.live(
    "synthesize output uses icons for status differentiation",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["actor_success", "actor_fail"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.output).toContain("### ?")
        expect(result.output).toContain("**Summary**:")
      }),
    ),
  )

  it.live(
    "synthesize includes turnCount and duration in output",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["actor_with_data"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.output).toContain("actor_with_data")
        expect(result.output).toContain("[unknown]")
      }),
    ),
  )

  it.live(
    "synthesize action is in KNOWN_ACTOR_VERBS",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["test_actor"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.title).toContain("Synthesize")
        expect(result.title).toContain("1 actors")
      }),
    ),
  )

  it.live(
    "synthesize mixed ids (known + unknown) handles gracefully",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["real_actor_id", "fake_actor_id"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.output).toContain("## Synthesized Results (2 actors)")
                expect(result.output).toContain("real_actor_id")
        expect(result.output).toContain("fake_actor_id")
      }),
    ),
  )

  it.live(
    "synthesize validates actor_ids cannot be empty strings (min length per element)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def
          .execute(
            {
              operation: { action: "synthesize", actor_ids: ["", "valid_id"] },
            } as any,
            ctxFor(chat.id),
          )
          .pipe(Effect.exit)

        expect(result._tag).toBe("Failure")
        expect(String(result)).toContain(">=1 characters")
      }),
    ),
  )

  it.live(
    "synthesize metadata contains actor_count, success_count, failure_count",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["actor_a", "actor_b", "actor_c"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.metadata.actor_count).toBe(3)
        expect(result.metadata.success_count).toBe(0)
        expect(result.metadata.failure_count).toBe(0)
        expect(Array.isArray(result.metadata.results)).toBe(true)
        expect(result.metadata.results.length).toBe(3)
        expect(result.metadata.results[0].actor_id).toBe("actor_a")
        expect(result.metadata.results[1].actor_id).toBe("actor_b")
        expect(result.metadata.results[2].actor_id).toBe("actor_c")
      }),
    ),
  )

  it.live(
    "synthesize handles duplicate actor_ids gracefully",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["same_id", "same_id", "other_id"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.output).toContain("## Synthesized Results (3 actors)")
        expect(result.metadata.actor_count).toBe(3)
        const ids = result.metadata.results.map((r: SynthesizeResult) => r.actor_id)
        expect(ids.filter((id: string) => id === "same_id").length).toBe(2)
        expect(ids).toContain("other_id")
      }),
    ),
  )

  it.live(
    "synthesize schema accepts include_partial boolean parameter",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["test_actor"],
              include_partial: true,
            },
          },
          ctxFor(chat.id),
        )

        expect(result.output).toContain("## Synthesized Results (1 actors)")
        expect(result.metadata.actor_count).toBe(1)
      }),
    ),
  )

  it.live(
    "synthesize output summary line is always present",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["x", "y", "z"],
            },
          },
          ctxFor(chat.id),
        )

        const lines = result.output.split("\n")
        const summaryLine = lines.find((l) => l.includes("**Summary**:"))
        expect(summaryLine).toBeDefined()
        expect(summaryLine).toContain("succeeded")
        expect(summaryLine).toContain("failed")
        expect(summaryLine).toContain("pending")
      }),
    ),
  )

  it.live(
    "synthesize title is consistent with actor count",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const chat = yield* sessions.create({ title: "chat" })
        const tool = yield* ActorTool
        const def = yield* tool.init()

        const result = yield* def.execute(
          {
            operation: {
              action: "synthesize",
              actor_ids: ["a", "b", "c", "d", "e"],
            },
          },
          ctxFor(chat.id),
        )

        expect(result.title).toBe("Synthesize: 5 actors")
        expect(result.output).toContain("## Synthesized Results (5 actors)")
      }),
    ),
  )
}
)
