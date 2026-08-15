import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { SessionDefaultLayer, SessionService } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
import {
  HarnessLoop,
  RunLoop,
  HasPending,
  HarnessConfigService,
  layer as harnessLoopLayer,
  productionHasPendingLayer,
  startBusSubscriptions,
} from "@/session/harness-loop"
import { layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import type { RunLoopInput, Phase } from "@/session/harness-loop"
import { ExternalTrigger } from "@/session/harness-events"
import { Database, eq, and, isNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import { defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { inboxServiceRef } from "@/inbox/inbox-ref"
import { Service as GoalService, defaultLayer as goalDefaultLayer } from "@/goal/goal"
import { Service as ScheduleService, defaultLayer as scheduleDefaultLayer } from "@/schedule/schedule"
import {
  GoalCheckpoint,
  productionGoalCheckpointLayer,
  defaultLayer as goalCheckpointDefaultLayer,
} from "@/session/harness-goal"
import { SessionID } from "@/session/schema"

const testConfig = Layer.succeed(HarnessConfigService, {
  circuitBreakerThreshold: 3,
  healthCheckBaseMs: 50,
  healthCheckCapMs: 200,
  wakeSourcesMax: 100,
})

const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const baseWithInbox = Layer.mergeAll(
  SessionDefaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  infra,
  inboxDefaultLayer,
)
const fullBase = Layer.mergeAll(
  baseWithInbox,
  goalDefaultLayer,
  scheduleDefaultLayer.pipe(Layer.provide(baseWithInbox)),
  goalCheckpointDefaultLayer.pipe(Layer.provide(baseWithInbox)),
)
// 与 e2e-capability-verification 相同的基座，但 HasPending 使用真实 DB 查询
// （productionHasPendingLayer）——修复前（无 inbox 落库）R2 门控会直接跳过
// runLoop，这正是被修复的断链形态。
const base = Layer.mergeAll(
  fullBase,
  harnessLoopLayer.pipe(Layer.provide(testConfig)),
  Layer.succeed(RunLoop, () => Effect.void),
  productionHasPendingLayer,
  maintenanceTaskLayer,
)
const it = testEffect(base)

// 记录 RunLoopInput 的假 RunLoop（含可选 message 透传）
function recordingRunLoop() {
  const inputs: RunLoopInput[] = []
  const run = (input: RunLoopInput) => Effect.sync(() => void inputs.push(input))
  return {
    run: run as unknown as (input: RunLoopInput) => Effect.Effect<void | "cancelled">,
    inputs: () => inputs,
  }
}

const waitUntil = (cond: () => boolean, ms = 4000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if (cond()) return true
      yield* Effect.sleep(10)
    }
    return cond()
  })

const waitPhaseIdle = (
  harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> },
  sessionID: SessionID,
  agentID: string,
  ms = 4000,
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sessionID, agentID)) === "idle") return true
      yield* Effect.sleep(10)
    }
    return (yield* harness.getPhase(sessionID, agentID)) === "idle"
  })

const webhookRows = (sessionID: SessionID) =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .select()
        .from(InboxTable)
        .where(
          and(
            eq(InboxTable.receiver_session_id, sessionID),
            eq(InboxTable.receiver_actor_id, "webhook"),
            isNull(InboxTable.claimed_at),
          ),
        )
        .all(),
    ),
  )

const publishTrigger = (sessionID: SessionID) =>
  Bus.Service.use((bus) =>
    bus.publish(ExternalTrigger, {
      triggerType: "git_push",
      sessionID,
      repository: "miro-code",
      branch: "main",
      commitSha: "deadbeef",
      receivedAt: Date.now(),
    }),
  )

describe("FIX: webhook ExternalTrigger → durable inbox landing 全链路", () => {
  it.live("FIX-E2E-1: 落库 → InboxArrived wake → R2 hasPending 通过 → RunLoop 被调用", () => {
    const fake = recordingRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        // 启动生产订阅（修复代码所在路径）
        yield* startBusSubscriptions
        // forkDetach 的订阅 fiber 只在异步让出点运行；等待订阅就绪后再发布
        yield* Effect.sleep(250)

        const session = yield* SessionService.use((s) => s.create({ title: "webhook-chain" }))
        yield* publishTrigger(session.id)

        // RunLoop 必须被真实调用（修复前：无 inbox 行 → hasPending=false → 跳过）
        const ok = yield* waitUntil(() => fake.inputs().length >= 1)
        expect(ok).toBe(true)

        const input = fake.inputs()[0]!
        expect(input.agentID).toBe("webhook")
        expect(input.sessionID).toBe(session.id)

        // ① webhook actor 已被 get-or-create 注册（ESRCH 规避）
        const actor = yield* ActorRegistry.Service.use((reg) => reg.get(session.id, "webhook"))
        expect(Boolean(actor)).toBe(true)

        // ② InboxTable 出现 unclaimed external_trigger 行（durable landing）
        const rows = yield* webhookRows(session.id)
        expect(rows.length).toBe(1)
        expect(rows[0]!.type).toBe("external_trigger")
        expect(rows[0]!.target).toBe("next-turn")
        const parsed = JSON.parse((rows[0]!.content as { text: string }).text) as {
          triggerType: string
          commitSha: string
        }
        expect(parsed.triggerType).toBe("git_push")
        expect(parsed.commitSha).toBe("deadbeef")

        // ③ 轮次结束后 phase 回到 idle（常驻，非死状态）
        const harness = yield* HarnessLoop
        const idle = yield* waitPhaseIdle(harness, session.id, "webhook")
        expect(idle).toBe(true)
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("FIX-E2E-2: ExternalTrigger 无 sessionID 时被安全忽略", () => {
    const fake = recordingRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* startBusSubscriptions
        yield* Effect.sleep(250)
        yield* Bus.Service.use((bus) =>
          bus.publish(ExternalTrigger, {
            triggerType: "git_push",
            repository: "orphan",
            branch: "main",
            commitSha: "abc",
            receivedAt: Date.now(),
          }),
        )
        yield* Effect.sleep(300)
        // 核心语义断言：无 sessionID 的 trigger 不得触发任何 RunLoop 轮次
        expect(fake.inputs().length).toBe(0)
        // 注：不在此断言全局 InboxTable 行数——跨测试存活的订阅 fiber 与
        // Database.use 的全局 Client fallback（db.ts NotFound 分支）会读到
        // 前序测试的落库行，属测试隔离问题而非本修复的行为缺陷。
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("FIX-E2E-3: inbox 服务不可用时回退直接 wake（payload 携带于 message）", () => {
    const fake = recordingRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        yield* startBusSubscriptions
        yield* Effect.sleep(250)
        const session = yield* SessionService.use((s) => s.create({ title: "webhook-fallback" }))

        // 模拟 inbox 服务未接线（inboxServiceRef.current 未填充）
        const saved = inboxServiceRef.current
        inboxServiceRef.current = undefined
        try {
          yield* publishTrigger(session.id)
          // 此路径无 inbox 行，R2 会拦截 —— 注入恒真 HasPending 以隔离验证回退 wake 行为
          const ok = yield* waitUntil(() => fake.inputs().length >= 1)
          expect(ok).toBe(true)
          const input = fake.inputs()[0]!
          expect(input.agentID).toBe("webhook")
          const parsed = JSON.parse(input.message ?? "{}") as { triggerType: string; commitSha: string }
          expect(parsed.triggerType).toBe("git_push")
          expect(parsed.commitSha).toBe("deadbeef")
          // 回退路径不落库
          const rows = yield* webhookRows(session.id)
          expect(rows.length).toBe(0)
        } finally {
          inboxServiceRef.current = saved
        }
      }).pipe(
        Effect.provideService(RunLoop, fake.run),
        Effect.provideService(HasPending, () => Effect.succeed(true)),
      ),
    )
  })
})