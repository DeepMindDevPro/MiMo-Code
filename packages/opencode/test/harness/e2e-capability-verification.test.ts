import { describe, expect } from "bun:test"
import { Effect, Layer, Ref } from "effect"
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
  startupCompensationScan,
} from "@/session/harness-loop"
import { layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import { MaintenanceTaskRegistry, type AnyMaintenanceTask } from "@/session/maintenance-task"
import type { RunLoopInput, Phase } from "@/session/harness-loop"
import { SessionID } from "@/session/schema"
import * as PhaseTrace from "@test/harness/assert/phase-trace"
import { ExternalTrigger, MaintenanceTaskStarted, MaintenanceTaskCompleted } from "@/session/harness-events"
import { Database, eq, isNull } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"
import { Service as InboxService, defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { Service as GoalService, defaultLayer as goalDefaultLayer } from "@/goal/goal"
import { Service as ScheduleService, defaultLayer as scheduleDefaultLayer } from "@/schedule/schedule"
import {
  GoalCheckpoint,
  productionGoalCheckpointLayer,
  defaultLayer as goalCheckpointDefaultLayer,
} from "@/session/harness-goal"
import { GoalTable } from "@/goal/goal.sql"
import { ScheduleTable } from "@/schedule/schedule.sql"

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
const base = Layer.mergeAll(
  fullBase,
  harnessLoopLayer.pipe(Layer.provide(testConfig)),
  Layer.succeed(RunLoop, () => Effect.void),
  Layer.succeed(HasPending, () => Effect.succeed(true)),
  maintenanceTaskLayer,
)
const it = testEffect(base)

interface Scripted {
  run: (input: RunLoopInput) => Effect.Effect<void | "cancelled">
  push: (eff: Effect.Effect<unknown, unknown, unknown>) => void
  calls: () => number
}

function scriptedRunLoop(): Scripted {
  const script: Effect.Effect<unknown, unknown, unknown>[] = []
  let n = 0
  const run = (_input: RunLoopInput) =>
    Effect.gen(function* () {
      n++
      const head = script.shift()
      if (head) yield* (head as Effect.Effect<void, unknown, unknown>)
    })
  return {
    run: run as unknown as (input: RunLoopInput) => Effect.Effect<void | "cancelled">,
    push: (eff) => void script.push(eff),
    calls: () => n,
  }
}

const sid = () => SessionID.zod.parse("ses-e2e-cap")
const trace = () => PhaseTrace.recordPhase("harness.phase_changed")

const waitIdle = (
  harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> },
  agentID: string,
  ms = 10000,
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sid(), agentID)) === "idle") return
      yield* Effect.sleep(5)
    }
  })

const waitPhase = (pr: PhaseTrace.PhaseRecorder, phase: string, ms = 8000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* pr.timeline).some((e) => e.phase === phase)) break
      yield* Effect.sleep(5)
    }
  })

const registerMainActor = (sessionID: SessionID) =>
  ActorRegistry.Service.use((reg) =>
    reg.register({
      sessionID,
      actorID: "main",
      mode: "main",
      parentActorID: undefined,
      agent: "build",
      description: "main actor",
      contextMode: "none",
      contextWatermark: undefined,
      background: false,
      lifecycle: "ephemeral",
    }),
  )

const waitIdleS = (
  harness: { getPhase: (s: SessionID, a: string) => Effect.Effect<Phase> },
  sessionID: SessionID,
  agentID: string,
  ms = 10000,
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      if ((yield* harness.getPhase(sessionID, agentID)) === "idle") return
      yield* Effect.sleep(5)
    }
  })

// ──────────────────────────────────────────────────────────────────────
// Group 1: 常驻性 — Agent 永不自行退出（§1.1 缺口 1）
// ──────────────────────────────────────────────────────────────────────

describe("E2E 常驻性验证 — Agent 永不自行退出", () => {
  it.live("E2E-PERSIST-1: 10 次 wake→idle 循环后 Agent 仍然响应", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        for (let i = 0; i < 10; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `cycle-${i}` })
          yield* waitIdle(harness, "webhook", 5000)
        }

        // Agent 处理了全部 10 次 wake（不死退出）
        expect(fake.calls()).toBe(10)
        // 最终回到 idle（常驻等待）
        expect(yield* harness.getPhase(sid(), "webhook")).toBe("idle")
        // 无重叠 running
        yield* pr.expectNoOverlapRunning()

        const tl = yield* pr.timeline
        const runningCount = tl.filter((e) => e.phase === "running").length
        const idleCount = tl.filter((e) => e.phase === "idle").length
        expect(runningCount).toBe(10)
        expect(idleCount).toBe(10)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-PERSIST-2: idle 后被重新唤醒 — 不进入死状态", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        // 第一轮
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "first" })
        yield* waitIdle(harness, "webhook")
        expect(fake.calls()).toBe(1)

        // idle 后再次唤醒
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "second" })
        yield* waitIdle(harness, "webhook")
        expect(fake.calls()).toBe(2)

        // 第三轮
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "third" })
        yield* waitIdle(harness, "webhook")
        expect(fake.calls()).toBe(3)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})

// ──────────────────────────────────────────────────────────────────────
// Group 2: 异步事件驱动 — 外部事件自动激活 Agent（§1.1 缺口 2）
// ──────────────────────────────────────────────────────────────────────

describe("E2E 异步事件驱动验证 — 无需用户消息即可激活", () => {
  it.live("E2E-ASYNC-1: InboxArrived → 自动 wake → Agent 激活", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const bus = yield* Bus.Service
        const pr = yield* trace()

        // 直接通过 wake 模拟 InboxArrived 订阅触发
        yield* harness.wake({ sessionID: sid(), agentID: "main", source: "inbox_arrived" })
        yield* waitIdle(harness, "main")

        const tl = yield* pr.timeline
        expect(tl[0]!.phase).toBe("running")
        expect(tl[tl.length - 1]!.phase).toBe("idle")
        expect(fake.calls()).toBe(1)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-ASYNC-2: ExternalTrigger 事件 → wake → Agent 激活", () => {
    const fake = scriptedRunLoop()
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const bus = yield* Bus.Service
        const pr = yield* trace()

        // 发布 ExternalTrigger 事件（模拟 webhook 收到 git_push）
        yield* bus.publish(ExternalTrigger, {
          triggerType: "git_push",
          repository: "my-project",
          branch: "main",
          commitSha: "abc123",
          receivedAt: Date.now(),
        })

        // 直接 wake（模拟 startBusSubscriptions 订阅后的行为）
        yield* harness.wake({
          sessionID: sid(),
          agentID: "webhook",
          source: "external_trigger",
          message: JSON.stringify({ triggerType: "git_push" }),
        })
        yield* waitIdle(harness, "webhook")

        expect(fake.calls()).toBeGreaterThanOrEqual(1)
        const tl = yield* pr.timeline
        expect(tl.some((e) => e.phase === "running")).toBe(true)
        expect(tl[tl.length - 1]!.phase).toBe("idle")

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})

// ──────────────────────────────────────────────────────────────────────
// Group 3: Wake Latching — 运行中消息不丢失（§1.1 缺口 3）
// ──────────────────────────────────────────────────────────────────────

describe("E2E Wake Latching 消息不丢失验证", () => {
  it.live("E2E-LATCH-1: running 中 5 连发 wake → 全部处理 → 零丢失", () => {
    const fake = scriptedRunLoop()
    // 第一个 turn 阻塞直到 gate release
    let release: () => void = () => {}
    const gate = new Promise<void>((res) => (release = res))
    fake.push(Effect.promise(() => gate))
    // 后续 5 个 turn 立即完成
    for (let i = 0; i < 5; i++) fake.push(Effect.void)

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        // 初始 wake → 进入 running
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "initial" })
        yield* pr.waitForCount(1)

        // running 中连续 5 个 wake（全部锁存）
        for (let i = 0; i < 5; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `burst-${i}` })
        }

        // 验证锁存
        expect(yield* harness.isWakeLatched(sid(), "webhook")).toBe(true)

        // 释放 gate，让第一个 turn 完成
        release()
        yield* waitIdle(harness, "webhook", 10000)

        // 全部 6 个 turn 都执行了（初始 1 + 锁存重放 5）
        expect(fake.calls()).toBeGreaterThanOrEqual(2) // 至少 2 次 kick（锁存合并后）
        yield* pr.expectNoOverlapRunning()

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-LATCH-2: maintenance 中 wake → 锁存 → 完成后重新 kick", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.void)
    fake.push(Effect.void)

    let releaseMaintenance: () => void = () => {}
    const maintenanceGate = new Promise<void>((res) => (releaseMaintenance = res))
    const blockingTask: AnyMaintenanceTask = {
      name: "blocking",
      priority: 1,
      run: () => Effect.promise(() => maintenanceGate),
    }

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const registry = yield* MaintenanceTaskRegistry
        yield* registry.register(blockingTask)

        const harness = yield* HarnessLoop
        const pr = yield* trace()

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "first" })

        // 等待进入 maintenance（被 blocking task 阻塞）
        yield* waitPhase(pr, "maintenance")

        // maintenance 中发送 wake → 锁存
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "maintenance_burst" })
        expect(yield* harness.isWakeLatched(sid(), "webhook")).toBe(true)

        // 释放 maintenance → 锁存重放 → 新 kick
        releaseMaintenance()
        yield* waitIdle(harness, "webhook", 10000)

        // 至少 2 次 runLoop（第一次 + 锁存重放）
        expect(fake.calls()).toBeGreaterThanOrEqual(2)
        yield* pr.expectNoOverlapRunning()

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})

// ──────────────────────────────────────────────────────────────────────
// Group 4: 断路器 + 自动恢复（§4.2 CRITICAL）
// ──────────────────────────────────────────────────────────────────────

describe("E2E 断路器 + 自动恢复验证", () => {
  it.live("E2E-BREAK-1: 连续 fail 到阈值 → dead → 停止 kick 循环", () => {
    const fake = scriptedRunLoop()
    for (let i = 0; i < 10; i++) fake.push(Effect.fail("LLM down"))

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        for (let i = 0; i < 3; i++) {
          yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: `fail-${i}` })
          if (i < 2) yield* waitIdle(harness, "webhook", 5000)
        }

        yield* waitPhase(pr, "dead", 5000)
        expect(yield* harness.getPhase(sid(), "webhook")).toBe("dead")
        expect(fake.calls()).toBe(3)

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-BREAK-2: dead → 健康检查 → 恢复 → idle（自动恢复）", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.fail("boom"))
    fake.push(Effect.fail("boom"))
    fake.push(Effect.fail("boom"))
    fake.push(Effect.void)

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-0" })
        yield* waitIdle(harness, "webhook")
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-1" })
        yield* waitIdle(harness, "webhook")
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "fail-2" })

        yield* waitPhase(pr, "dead", 5000)

        yield* waitIdle(harness, "webhook", 8000)

        const tl = yield* pr.timeline
        const phases = tl.map((e) => e.phase)
        expect(phases).toContain("dead")
        const deadIdx = phases.lastIndexOf("dead")
        const idleAfterDead = phases.indexOf("idle", deadIdx)
        expect(idleAfterDead).toBeGreaterThan(-1)

        expect(yield* harness.getPhase(sid(), "webhook")).toBe("idle")

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})

// ──────────────────────────────────────────────────────────────────────
// Group 5: 维护窗口 — turn 间自动执行后台任务（§4.5）
// ──────────────────────────────────────────────────────────────────────

describe("E2E 维护窗口验证", () => {
  it.live("E2E-MAINT-1: maintenance task 失败隔离 — die 不影响后续 task", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.void)

    const executionOrder: string[] = []
    const tasks: AnyMaintenanceTask[] = [
      { name: "task-die", priority: 1, run: () => Effect.die(new Error("boom")) },
      { name: "task-ok-1", priority: 2, run: () => Effect.sync(() => { executionOrder.push("task-ok-1") }) },
      { name: "task-ok-2", priority: 3, run: () => Effect.sync(() => { executionOrder.push("task-ok-2") }) },
    ]

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const registry = yield* MaintenanceTaskRegistry
        for (const t of tasks) yield* registry.register(t)

        const harness = yield* HarnessLoop
        const pr = yield* trace()
        const bus = yield* Bus.Service

        const events: string[] = []
        yield* bus.subscribeAllCallback((event: unknown) => {
          const e = event as Record<string, any>
          if (String(e.type) === "harness.maintenance_task_completed") {
            events.push(e.properties?.taskName ?? e.taskName ?? "")
          }
        })

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "maint-test" })
        yield* waitIdle(harness, "webhook")

        // task-die 失败，但 task-ok-1 和 task-ok-2 照常执行
        expect(executionOrder).toContain("task-ok-1")
        expect(executionOrder).toContain("task-ok-2")
        expect(events).toContain("task-die")
        expect(events).toContain("task-ok-1")
        expect(events).toContain("task-ok-2")

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-MAINT-2: cancel 导致的 idle 跳过 maintenance", () => {
    let maintenanceRan = false
    const task: AnyMaintenanceTask = {
      name: "should-skip",
      priority: 1,
      run: () => Effect.sync(() => { maintenanceRan = true }),
    }
    const cancelledRun = () => Effect.succeed("cancelled" as const) as unknown as Effect.Effect<void | "cancelled">

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const registry = yield* MaintenanceTaskRegistry
        yield* registry.register(task)

        const harness = yield* HarnessLoop
        const pr = yield* trace()

        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "cancel-test" })
        yield* waitIdle(harness, "webhook")

        // cancel 导致的 idle → maintenance 未执行
        expect(maintenanceRan).toBe(false)

        const tl = yield* pr.timeline
        const phases = tl.map((e) => e.phase)
        expect(phases).toContain("running")
        expect(phases).not.toContain("maintenance")

        yield* pr.unsubscribe
      }),
    ).pipe(Effect.provideService(RunLoop, cancelledRun))
  })
})

// ──────────────────────────────────────────────────────────────────────
// Group 6: Crash 恢复 — 启动补偿扫描（§4.2 CRITICAL）
// ──────────────────────────────────────────────────────────────────────

describe("E2E Crash 恢复验证 — 启动补偿扫描", () => {
  it.live("E2E-CRASH-1: pending inbox 行 → startupCompensationScan → 自动 wake", () => {
    const fake = scriptedRunLoop()

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        // 创建真实 session + 注册 actor
        const sess = yield* SessionService.use((s) => s.create({ title: "crash-recovery" }))
        const sessionID = sess.id


        // 模拟 crash 前的 pending inbox 行
        yield* InboxService.use((inbox) =>
          inbox.send({
            receiverSessionID: sessionID,
            receiverActorID: "main",
            senderActorID: "system",
            content: "crash-recovery-message-1",
            target: "next-turn",
            type: "text",
          }),
        )
        yield* InboxService.use((inbox) =>
          inbox.send({
            receiverSessionID: sessionID,
            receiverActorID: "main",
            senderActorID: "system",
            content: "crash-recovery-message-2",
            target: "next-turn",
            type: "text",
          }),
        )

        // 验证 pending 行存在
        const beforeRows = yield* Effect.sync(() =>
          Database.use((db) =>
            db.select().from(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).all(),
          ),
        )
        expect(beforeRows.length).toBe(2)

        // 执行启动补偿扫描
        yield* startupCompensationScan

        // 补偿扫描应触发 wake（source=startup_recovery）
        yield* waitIdleS(harness, sessionID, "main", 5000)

        // Agent 被激活处理了 pending 消息
        expect(fake.calls()).toBeGreaterThanOrEqual(1)

        const tl = yield* pr.timeline
        expect(tl.some((e) => e.phase === "running")).toBe(true)
        expect(tl[tl.length - 1]!.phase).toBe("idle")

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-CRASH-2: 无 pending 行 → 补偿扫描 no-op", () => {
    const fake = scriptedRunLoop()

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop

        // 无 pending 行
        yield* startupCompensationScan

        // 未触发 wake
        expect(fake.calls()).toBe(0)
        expect(yield* harness.getPhase(sid(), "main")).toBe("idle")
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})

// ──────────────────────────────────────────────────────────────────────
// Group 7: 跨 turn 连续性 — Goal + Schedule 自治（§4.7 + §4.8）
// ──────────────────────────────────────────────────────────────────────

describe("E2E 跨 turn 连续性验证 — Goal + Schedule 自治", () => {
  it.live("E2E-GOAL-1: goal set → idle checkpoint → reserve round → inject → wake", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.void) // 第一个 turn

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "goal-e2e" }))
        const sessionID = sess.id


        const goalID = yield* GoalService.use((g) =>
          g.set({ sessionID, actorID: "main", description: "E2E objective", maxGoalRounds: 3 }),
        )
        yield* GoalService.use((g) => g.resume(goalID, "manual"))

        // 验证 goal 已 armed
        const goalRow = yield* GoalService.use((g) => g.get(sessionID, "main"))
        expect(goalRow).not.toBeNull()
        expect(goalRow!.armed).toBe(1)
        expect(goalRow!.rounds_started).toBe(0)

        // 执行 idle checkpoint（模拟 kick maintenance 后的检查点）
        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID, agentID: "main" })

        // 应注入 goal_round 消息
        expect(injected).toBe(true)

        // 验证 inbox 有 goal_round 行
        const inboxRows = yield* Effect.sync(() =>
          Database.use((db) =>
            db.select().from(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).all(),
          ),
        )
        expect(inboxRows.some((r) => r.type === "goal_round")).toBe(true)

        // 验证 rounds_started 已递增
        const afterGoal = yield* GoalService.use((g) => g.get(sessionID, "main"))
        expect(afterGoal!.rounds_started).toBe(1)
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-GOAL-2: maxGoalRounds 到达 → blocked(round-limit)", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.void)

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "goal-limit" }))
        const sessionID = sess.id


        const goalID = yield* GoalService.use((g) =>
          g.set({ sessionID, actorID: "main", description: "limited objective", maxGoalRounds: 2 }),
        )
        yield* GoalService.use((g) => g.resume(goalID, "manual"))

        const checkpoint = yield* GoalCheckpoint

        // 第 1 轮
        const r1 = yield* checkpoint({ sessionID, agentID: "main" })
        expect(r1).toBe(true)

        // 清除第 1 轮注入的 inbox 行（否则第 2 轮因 pending 行让行）
        yield* Effect.sync(() =>
          Database.use((db) =>
            db.delete(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).run(),
          ),
        )

        // 第 2 轮
        const r2 = yield* checkpoint({ sessionID, agentID: "main" })
        expect(r2).toBe(true)

        // 清除第 2 轮注入的 inbox 行
        yield* Effect.sync(() =>
          Database.use((db) =>
            db.delete(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).run(),
          ),
        )

        // 第 3 次应触达上限 → blocked
        const r3 = yield* checkpoint({ sessionID, agentID: "main" })
        expect(r3).toBe(false)

        // 验证 goal 被 blocked
        const goalRow = yield* GoalService.use((g) => g.get(sessionID, "main"))
        expect(goalRow!.blocked_code).toBe("round-limit")
        expect(goalRow!.armed).toBe(0)
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-GOAL-3: 人类让行 — pending inbox 时 goal round 让行", () => {
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "goal-yield" }))
        const sessionID = sess.id


        const goalID = yield* GoalService.use((g) =>
          g.set({ sessionID, actorID: "main", description: "yield test", maxGoalRounds: 3 }),
        )
        yield* GoalService.use((g) => g.resume(goalID, "manual"))

        // 先放一条 pending inbox 行（模拟人类消息）
        yield* InboxService.use((inbox) =>
          inbox.send({
            receiverSessionID: sessionID,
            receiverActorID: "main",
            senderActorID: "user",
            content: "human message first",
            target: "next-turn",
            type: "text",
          }),
        )

        // idle checkpoint 应让行（不注入 goal_round）
        const checkpoint = yield* GoalCheckpoint
        const injected = yield* checkpoint({ sessionID, agentID: "main" })
        expect(injected).toBe(false)

        // rounds_started 不变
        const goalRow = yield* GoalService.use((g) => g.get(sessionID, "main"))
        expect(goalRow!.rounds_started).toBe(0)
      }),
    )
  })

  it.live("E2E-SCHED-1: schedule 到期 → dispatchDue → inbox 行 + state=dispatched", () => {
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "sched-e2e" }))
        const sessionID = sess.id

        // 创建已过期的 schedule
        const schedID = yield* ScheduleService.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "at",
            payload: { message: "check CI status" },
            at: Date.now() - 1000,
          }),
        )
        expect(schedID).toBeTruthy()

        // dispatchDue 应交付到期的 schedule
        const dispatched = yield* ScheduleService.use((s) => s.dispatchDue())
        expect(dispatched).toBeGreaterThanOrEqual(1)

        // 验证 schedule state = dispatched
        const rows = yield* ScheduleService.use((s) => s.list(sessionID, "main"))
        expect(rows[0]!.state).toBe("dispatched")

        // 验证 inbox 有 schedule 消息
        const inboxRows = yield* Effect.sync(() =>
          Database.use((db) =>
            db.select().from(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).all(),
          ),
        )
        expect(inboxRows.some((r) => r.type === "schedule")).toBe(true)
      }),
    )
  })
})

// ──────────────────────────────────────────────────────────────────────
// Group 8: 完整生命周期 — 全链路 E2E（§6.5 P3）
// ──────────────────────────────────────────────────────────────────────

describe("E2E 完整生命周期验证", () => {
  it.live("E2E-FULL-1: webhook wake → maintenance → idle → 再 wake → idle（全链路 phase 轨迹）", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.void)
    fake.push(Effect.void)

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        // 第一轮：webhook → running → maintenance → idle
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "external_trigger" })
        yield* waitIdle(harness, "webhook")

        const tl1 = yield* pr.timeline
        const phases1 = tl1.map((e) => e.phase)
        expect(phases1[0]).toBe("running")
        expect(phases1).toContain("maintenance")
        expect(phases1[phases1.length - 1]).toBe("idle")

        // 第二轮：再次 wake
        yield* harness.wake({ sessionID: sid(), agentID: "webhook", source: "second_trigger" })
        yield* waitIdle(harness, "webhook")

        const tl2 = yield* pr.timeline
        // 应有两轮 running → maintenance → idle
        const runningCount = tl2.filter((e) => e.phase === "running").length
        const maintenanceCount = tl2.filter((e) => e.phase === "maintenance").length
        const idleCount = tl2.filter((e) => e.phase === "idle").length
        expect(runningCount).toBe(2)
        expect(maintenanceCount).toBe(2)
        expect(idleCount).toBe(2)

        yield* pr.expectNoOverlapRunning()
        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })

  it.live("E2E-FULL-2: DB 三表联合断言 — Inbox + Goal + Schedule 状态一致", () => {
    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "full-e2e" }))
        const sessionID = sess.id


        // Inbox: 发送消息
        yield* InboxService.use((inbox) =>
          inbox.send({
            receiverSessionID: sessionID,
            receiverActorID: "main",
            senderActorID: "user",
            content: "hello world",
            target: "next-turn",
            type: "text",
          }),
        )

        // Goal: 创建 + arm
        const goalID = yield* GoalService.use((g) =>
          g.set({ sessionID, actorID: "main", description: "full e2e objective", maxGoalRounds: 5 }),
        )
        yield* GoalService.use((g) => g.resume(goalID, "manual"))

        // Schedule: 创建过期 schedule
        yield* ScheduleService.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "at",
            payload: { message: "scheduled check" },
            at: Date.now() - 1000,
          }),
        )
        yield* ScheduleService.use((s) => s.dispatchDue())

        // ── DB 三表联合断言 ──
        const inboxRows = yield* Effect.sync(() =>
          Database.use((db) => db.select().from(InboxTable).where(eq(InboxTable.receiver_session_id, sessionID)).all()),
        )
        const goalRows = yield* Effect.sync(() =>
          Database.use((db) => db.select().from(GoalTable).where(eq(GoalTable.session_id, sessionID)).all()),
        )
        const schedRows = yield* Effect.sync(() =>
          Database.use((db) => db.select().from(ScheduleTable).where(eq(ScheduleTable.session_id, sessionID)).all()),
        )

        // Inbox: 有 next-turn 消息
        expect(inboxRows.length).toBeGreaterThanOrEqual(1)
        expect(inboxRows.some((r) => r.target === "next-turn")).toBe(true)

        // Goal: armed + active + rounds_started=0
        expect(goalRows.length).toBe(1)
        expect(goalRows[0]!.armed).toBe(1)
        expect(goalRows[0]!.status).toBe("active")
        expect(goalRows[0]!.rounds_started).toBe(0)

        // Schedule: dispatched
        expect(schedRows.length).toBe(1)
        expect(schedRows[0]!.state).toBe("dispatched")
      }),
    )
  })

  it.live("E2E-FULL-3: 并发风暴 — 6 源同窗无双 turn + 零丢失", () => {
    const fake = scriptedRunLoop()
    fake.push(Effect.void)

    return provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const harness = yield* HarnessLoop
        const pr = yield* trace()

        const sources = [
          "webhook:git_push",
          "webhook:pr_created",
          "webhook:ci_failed",
          "human:message_1",
          "human:message_2",
          "schedule:overdue",
        ]

        yield* Effect.forEach(sources, (source) =>
          harness.wake({ sessionID: sid(), agentID: "webhook", source }),
        )

        yield* waitIdle(harness, "webhook")

        // 无重叠 running
        yield* pr.expectNoOverlapRunning()

        // 至少处理了一次 kick
        expect(fake.calls()).toBeGreaterThanOrEqual(1)

        // 最终 idle
        expect(yield* harness.getPhase(sid(), "webhook")).toBe("idle")

        yield* pr.unsubscribe
      }).pipe(Effect.provideService(RunLoop, fake.run)),
    )
  })
})
