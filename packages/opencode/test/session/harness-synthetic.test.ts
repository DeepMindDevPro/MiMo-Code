import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { SessionDefaultLayer, SessionService } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { Service as InboxService, defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { Service as Goal, defaultLayer as goalDefaultLayer } from "@/goal/goal"
import { layer as scheduleRawLayer, Service as Schedule } from "@/schedule/schedule"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID } from "@/session/schema"
import { isHarnessSyntheticTurn } from "@/session/prompt"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"

// P2+.4 anchor tests (§4.8-4 / §4.7-7): the synthetic-marker contract and the
// fork isolation boundary.
//   U10: harness-injected turns (goal_round / schedule) carry
//        metadata.source on their synthetic text parts; taskGate reads the
//        marker via isHarnessSyntheticTurn and skips those turns.
//   U11: fork/derived sessions do NOT inherit GoalTable / ScheduleTable rows.

const base = Layer.mergeAll(
  NodeFileSystem.layer,
  CrossSpawnSpawner.defaultLayer,
  SessionDefaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
)
const inboxLayer = inboxDefaultLayer.pipe(Layer.provide(base), Layer.provideMerge(base))
const scheduleLayer = scheduleRawLayer.pipe(Layer.provide(inboxLayer))
const infra = Layer.mergeAll(inboxLayer, goalDefaultLayer, scheduleLayer)

const it = testEffect(infra)

// NOTE: Session.create() auto-registers the session's "main" actor
// (session.ts:475), so no manual ActorRegistry registration is needed.

function textPart(over: Record<string, unknown> = {}) {
  return { type: "text", text: "x", ...over } as unknown as MessageV2.TextPart
}

describe("isHarnessSyntheticTurn (U10 / §4.8-4)", () => {
  test("goal_round-marked synthetic text part is a harness turn", () => {
    expect(isHarnessSyntheticTurn([textPart({ synthetic: true, metadata: { source: "goal_round" } })])).toBe(true)
  })

  test("schedule-marked synthetic text part is a harness turn", () => {
    expect(isHarnessSyntheticTurn([textPart({ synthetic: true, metadata: { source: "schedule" } })])).toBe(true)
  })

  test("synthetic text WITHOUT marker is not a harness turn (taskGate still applies)", () => {
    expect(isHarnessSyntheticTurn([textPart({ synthetic: true })])).toBe(false)
    expect(isHarnessSyntheticTurn([textPart({ synthetic: true, metadata: {} })])).toBe(false)
  })

  test("non-synthetic text with marker-shaped metadata is not a harness turn", () => {
    // Human turns must never be exempted even if metadata leaks in.
    expect(isHarnessSyntheticTurn([textPart({ metadata: { source: "goal_round" } })])).toBe(false)
  })

  test("non-text parts are ignored", () => {
    const step = { type: "step-start" } as unknown as MessageV2.Part
    expect(isHarnessSyntheticTurn([step])).toBe(false)
    expect(isHarnessSyntheticTurn([])).toBe(false)
  })

  test("unrelated metadata.source values are not exempt", () => {
    expect(isHarnessSyntheticTurn([textPart({ synthetic: true, metadata: { source: "task-gate" } })])).toBe(false)
  })
})

describe("Inbox.synthesizeClaimed marker write (U10 / §4.8-4)", () => {
  it.live("goal_round rows drain into a synthetic user message tagged metadata.source", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "t" }))
        // A real (model-bound) user message so synthesizeClaimed has a
        // model to inherit — the `model` object lives on User messages.
        yield* SessionService.use((s) =>
          s.updateMessage({
            id: MessageID.ascending(),
            role: "user" as const,
            sessionID: sess.id,
            agentID: "main",
            agent: "main",
            model: { providerID: "test" as any, modelID: "m" as any },
            time: { created: Date.now() },
          }),
        )

        yield* InboxService.use((i) =>
          i.send({
            receiverSessionID: sess.id,
            receiverActorID: "main",
            type: "goal_round",
            target: "next-turn",
            content: "<goal_round>objective</goal_round>",
          }),
        )
        const drained = yield* InboxService.use((i) => i.drain(sess.id, "main"))
        expect(drained).toBe(1)

        const msgs = yield* SessionService.use((s) => s.messages({ sessionID: sess.id, agentID: "main" }))
        const synth = msgs.find(
          (m) => m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.synthetic),
        )
        expect(synth).toBeDefined()
        const part = synth!.parts.find((p) => p.type === "text") as MessageV2.TextPart
        expect(part.synthetic).toBe(true)
        expect((part.metadata as { source?: string } | undefined)?.source).toBe("goal_round")
        // The marker round-trips into the gate check.
        expect(isHarnessSyntheticTurn(synth!.parts)).toBe(true)
      }),
    ),
  )

  it.live("human text rows drain WITHOUT the harness marker", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "t" }))
        yield* SessionService.use((s) =>
          s.updateMessage({
            id: MessageID.ascending(),
            role: "user" as const,
            sessionID: sess.id,
            agentID: "main",
            agent: "main",
            model: { providerID: "test" as any, modelID: "m" as any },
            time: { created: Date.now() },
          }),
        )

        // Human-ish text row, delivered at turn boundary like goal rounds.
        yield* InboxService.use((i) =>
          i.send({
            receiverSessionID: sess.id,
            receiverActorID: "main",
            type: "text",
            target: "next-turn",
            content: "human interjection",
          }),
        )
        const drained = yield* InboxService.use((i) => i.drain(sess.id, "main"))
        expect(drained).toBe(1)

        const msgs = yield* SessionService.use((s) => s.messages({ sessionID: sess.id, agentID: "main" }))
        const synth = msgs.find(
          (m) => m.info.role === "user" && m.parts.some((p) => p.type === "text" && p.synthetic),
        )
        expect(synth).toBeDefined()
        const part = synth!.parts.find((p) => p.type === "text") as MessageV2.TextPart
        expect((part.metadata as { source?: string } | undefined)?.source).toBeUndefined()
        // Human turns stay subject to taskGate.
        expect(isHarnessSyntheticTurn(synth!.parts)).toBe(false)
      }),
    ),
  )
})

describe("fork isolation boundary (U11 / §4.7-7)", () => {
  it.live("fork does not inherit goal or schedule rows; original keeps them", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "t" }))

        const goalID = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(goalID, "manual"))
        yield* Schedule.use((s) =>
          s.create({ sessionID: sess.id, actorID: "main", kind: "every_seconds", everySeconds: 600, payload: "tick" }),
        )

        const forked = yield* SessionService.use((s) => s.fork({ sessionID: sess.id }))
        expect(forked.id).not.toBe(sess.id)

        // Derived session: no inherited goal, no inherited schedules.
        const g = yield* Goal.use((x) => x.get(forked.id, "main"))
        expect(g).toBeNull()
        const rows = yield* Schedule.use((s) => s.list(forked.id, "main"))
        expect(rows.length).toBe(0)

        // Original session keeps its rows untouched.
        const g2 = yield* Goal.use((x) => x.get(sess.id, "main"))
        expect(g2!.id).toBe(goalID)
        const rows2 = yield* Schedule.use((s) => s.list(sess.id, "main"))
        expect(rows2.length).toBe(1)
      }),
    ),
  )
})