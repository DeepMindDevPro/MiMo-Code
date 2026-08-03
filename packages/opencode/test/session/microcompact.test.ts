import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Memory } from "../../src/memory"
import * as SessionNs from "../../src/session"
import { SessionService, SessionDefaultLayer } from "../../src/session"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Instance } from "../../src/project/instance"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Log } from "../../src/util"
import {
  runMicrocompact,
  shouldTriggerTimeBasedMC,
  getLastAssistantTimestamp,
  estimateTokenSavings,
  COMPACTABLE_TOOL_NAMES,
  getTimeBasedMCConfig,
} from "../../src/session/microcompact"

void Log.init({ print: false })

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

afterEach(async () => {
  await Instance.disposeAll()
})

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Bus.defaultLayer,
    Config.defaultLayer,
    Memory.defaultLayer,
    SessionDefaultLayer,
  ),
)

// 使用与 rebuild-microcompact.test.ts 相同的模式
async function seedToolMessage(
  sessionID: SessionID,
  time: number,
  toolName: string,
  output: string,
) {
  const parentID = MessageID.ascending()
  const msg = await Effect.runPromise(
    SessionService.use((s) =>
      s.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        sessionID,
        agent: "build",
        parentID,
        providerID: ref.providerID,
        modelID: ref.modelID,
        mode: "build",
        path: { cwd: "/", root: "/" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: time },
      })
    ).pipe(Effect.provide(SessionDefaultLayer))
  )
  await Effect.runPromise(
    SessionService.use((s) =>
      s.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID,
        type: "tool",
        callID: `call-${msg.id}`,
        tool: toolName,
        state: {
          status: "completed",
          input: {},
          output,
          title: toolName,
          metadata: {},
          time: { start: time, end: time + 1 },
        },
      })
    ).pipe(Effect.provide(SessionDefaultLayer))
  )
  return { msgId: msg.id }
}

describe("runMicrocompact", () => {
  it.live(
    "clears completed compactable tool_result older than keepRecent; preserves recent ones",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()
        const gap = 60_000 // 1 minute between messages

        // Create 10 read tool messages, each 1 minute apart
        for (let i = 0; i < 10; i++) {
          yield* Effect.promise(() =>
            seedToolMessage(info.id, now - (10 - i) * gap, "read", `BODY_${i}`)
          )
        }

        // Run microcompact with keepRecent=3
        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 3 })
        )

        // Should have cleared 7 (10 - 3)
        expect(result.cleared).toBe(7)
        expect(result.total).toBe(10)
        expect(result.kept).toBe(3)
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "preserves non-compactable tool outputs (actor, task, skill)",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // Create compactable tools
        yield* Effect.promise(() => seedToolMessage(info.id, now, "read", "READ_BODY"))
        yield* Effect.promise(() => seedToolMessage(info.id, now - 60_000, "bash", "BASH_BODY"))
        yield* Effect.promise(() => seedToolMessage(info.id, now - 120_000, "grep", "GREP_BODY"))

        // Create non-compactable tools
        yield* Effect.promise(() => seedToolMessage(info.id, now - 180_000, "actor", "ACTOR_BODY"))
        yield* Effect.promise(() => seedToolMessage(info.id, now - 240_000, "task", "TASK_BODY"))
        yield* Effect.promise(() => seedToolMessage(info.id, now - 300_000, "skill", "SKILL_BODY"))

        // Run microcompact with keepRecent=1
        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 1 })
        )

        // Should have cleared 2 (read, bash) and kept 1 (grep - most recent compactable)
        expect(result.cleared).toBe(2)
        expect(result.total).toBe(3)

        // Verify non-compactable tools are NOT compacted
        const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
        for (const msg of messages) {
          for (const part of msg.parts) {
            if (part.type === "tool" && ["actor", "task", "skill"].includes(part.tool)) {
              if (part.state.status === "completed") {
                expect(part.state.time?.compacted).toBeUndefined()
              }
            }
          }
        }
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "skips already compacted tools",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // Create 5 read tool messages
        for (let i = 0; i < 5; i++) {
          yield* Effect.promise(() =>
            seedToolMessage(info.id, now - i * 60_000, "read", `BODY_${i}`)
          )
        }

        // First microcompact with keepRecent=2
        const result1 = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 2 })
        )
        expect(result1.cleared).toBe(3)

        // Second microcompact should clear 0 more
        const result2 = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 2 })
        )
        expect(result2.cleared).toBe(0)
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "handles empty session gracefully",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        expect(result.cleared).toBe(0)
        expect(result.total).toBe(0)
      })
    ),
    { timeout: 30000 }
  )
})

// Pure unit tests (no Effect needed)
describe("shouldTriggerTimeBasedMC", () => {
  test("returns true when gap exceeds threshold", () => {
    const now = Date.now()
    const messages = [
      {
        info: { role: "assistant" as const, time: { created: now - 6 * 60 * 1000 } },
        parts: [],
      },
    ]
    const result = shouldTriggerTimeBasedMC(messages as any)
    expect(result.trigger).toBe(true)
    expect(result.gapMinutes).toBeGreaterThanOrEqual(6)
  })

  test("returns false when gap is under threshold", () => {
    const now = Date.now()
    const messages = [
      {
        info: { role: "assistant" as const, time: { created: now - 3 * 60 * 1000 } },
        parts: [],
      },
    ]
    const result = shouldTriggerTimeBasedMC(messages as any)
    expect(result.trigger).toBe(false)
  })

  test("returns false when no assistant message", () => {
    const messages = [
      {
        info: { role: "user" as const, time: { created: Date.now() } },
        parts: [],
      },
    ]
    const result = shouldTriggerTimeBasedMC(messages as any)
    expect(result.trigger).toBe(false)
  })
})

describe("getLastAssistantTimestamp", () => {
  test("returns timestamp of last assistant message", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "user" as const, time: { created: now - 100 } }, parts: [] },
      { info: { role: "assistant" as const, time: { created: now - 50 } }, parts: [] },
      { info: { role: "assistant" as const, time: { created: now } }, parts: [] },
    ]
    expect(getLastAssistantTimestamp(messages as any)).toBe(now)
  })

  test("returns undefined when no assistant message", () => {
    const messages = [
      { info: { role: "user" as const, time: { created: Date.now() } }, parts: [] },
    ]
    expect(getLastAssistantTimestamp(messages as any)).toBeUndefined()
  })
})

describe("COMPACTABLE_TOOL_NAMES", () => {
  test("contains expected compactable tools", () => {
    const expected = ["read", "bash", "grep", "glob", "webfetch", "websearch", "edit", "write", "multiedit", "apply_patch", "codesearch"]
    for (const tool of expected) {
      expect(COMPACTABLE_TOOL_NAMES.has(tool)).toBe(true)
    }
  })

  test("does not contain stateful tools", () => {
    const nonCompactable = ["actor", "task", "question", "skill", "memory", "todowrite"]
    for (const tool of nonCompactable) {
      expect(COMPACTABLE_TOOL_NAMES.has(tool)).toBe(false)
    }
  })
})

describe("estimateTokenSavings", () => {
  test("estimates positive savings for old tool outputs", () => {
    const now = Date.now()
    const messages = [
      {
        info: { role: "assistant" as const, time: { created: now - 600_000 } },
        parts: [{ type: "tool", tool: "read", callID: "call-1", state: { status: "completed", input: {}, output: "A".repeat(1000), time: { start: 0, end: 1 } } }],
      },
      {
        info: { role: "assistant" as const, time: { created: now } },
        parts: [{ type: "tool", tool: "read", callID: "call-2", state: { status: "completed", input: {}, output: "B".repeat(1000), time: { start: 0, end: 1 } } }],
      },
    ] as any
    expect(estimateTokenSavings(messages, 1)).toBeGreaterThan(0)
  })

  test("returns 0 when all tools are recent", () => {
    const now = Date.now()
    const messages = [
      {
        info: { role: "assistant" as const, time: { created: now } },
        parts: [{ type: "tool", tool: "read", callID: "call-1", state: { status: "completed", input: {}, output: "A".repeat(1000), time: { start: 0, end: 1 } } }],
      },
    ] as any
    expect(estimateTokenSavings(messages, 1)).toBe(0)
  })
})
