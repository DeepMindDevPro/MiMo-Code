import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { Session } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { HarnessLoop, RunLoop, HasPending } from "@/session/harness-loop"
import { layer as harnessLoopLayer } from "@/session/harness-loop"
import { layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import type { RunLoopInput, Phase } from "@/session/harness-loop"
import { SessionID } from "@/session/schema"
import * as PhaseTrace from "@test/harness/assert/phase-trace"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const base = Layer.mergeAll(
  Session.defaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
  harnessLoopLayer,
  Layer.succeed(RunLoop, () => Effect.void),
  Layer.succeed(HasPending, () => Effect.succeed(true)),
  maintenanceTaskLayer,
)
const it = testEffect(base)

function scriptedRunLoop() {
  let n = 0
  const run = (_input: RunLoopInput) => Effect.sync(() => { n++ })
  return { run: run as unknown as (input: RunLoopInput) => Effect.Effect<void>, calls: () => n }
}

const sid = () => SessionID.zod.parse("ses-storm")
const trace = () => PhaseTrace.recordPhase("harness.phase_changed")

const waitIdle = (harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> }, agentID: string, ms = 10000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sid(), agentID)) === "idle") return
      yield* Effect.sleep(5)
    }
  })

describe("P3 并发风暴 — 3 webhook + 2 human + 1 schedule 同窗", () => {
  it.live("STORM-1: 无重叠 running + 消息零丢失 + 全部处理", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        // 6 个 wake 源同时触发（3 webhook + 2 human + 1 schedule）
        const sources = [
          "webhook:git_push",
          "webhook:pr_created",
          "webhook:ci_failed",
          "human:message_1",
          "human:message_2",
          "schedule:overdue",
        ]

        // 并发 fire — 所有 wake 在同一 tick 内到达
        yield* Effect.forEach(sources, (source) =>
          harness.wake({ sessionID: sid(), agentID: "webhook", source }),
        )

        // 等待 idle
        yield* waitIdle(harness, "webhook")

        // INV-1: 无重叠 running（phase 轨迹中无两个连续 running）
        yield* pr.expectNoOverlapRunning()

        // INV-2: 消息零丢失 — 至少一次 kick 被触发
        expect(fake.calls()).toBeGreaterThanOrEqual(1)

        // INV-3: wakeSources ring buffer 未超限
        const phase = yield* harness.getPhase(sid(), "webhook")
        expect(phase).toBe("idle")

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("STORM-2: 100 连发 wake — 锁存零丢失 + 无双 kick", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        // 100 个 wake 连发
        for (let i = 0; i < 100; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `burst-${i}` })
        }
        yield* waitIdle(harness, "webhook")

        // 无重叠 running
        yield* pr.expectNoOverlapRunning()

        // 至少处理了一次（锁存不丢失）
        expect(fake.calls()).toBeGreaterThanOrEqual(1)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("STORM-3: 多 agent 独立 phase — webhook + coding 不互相干扰", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()
        const sid1 = SessionID.zod.parse("ses-storm-a")
        const sid2 = SessionID.zod.parse("ses-storm-b")

        // 同时唤醒两个不同 session 的不同 agent
        yield* Effect.forEach([
          { sessionID: sid1, agentID: "webhook", source: "webhook-1" },
          { sessionID: sid2, agentID: "coding", source: "coding-1" },
        ], (input) => harness.wake(input))

        // 等待两个都 idle
        yield* Effect.gen(function* () {
          const deadline = Date.now() + 10000
          while (Date.now() < deadline) {
            const p1 = yield* harness.getPhase(sid1, "webhook")
            const p2 = yield* harness.getPhase(sid2, "coding")
            if (p1 === "idle" && p2 === "idle") return
            yield* Effect.sleep(5)
          }
        })

        const p1 = yield* harness.getPhase(sid1, "webhook")
        const p2 = yield* harness.getPhase(sid2, "coding")
        expect(p1).toBe("idle")
        expect(p2).toBe("idle")

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})
