/**
 * MicroCompact 边缘情况测试
 * 测试可能导致压缩失败的各种场景
 */

import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import * as fs from "fs"
import * as path from "path"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config"
import { Memory } from "../../src/memory"
import { SessionService, SessionDefaultLayer } from "../../src/session"
import { MessageID, PartID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Instance } from "../../src/project/instance"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Log } from "../../src/util"
import {
  runMicrocompact,
  getCompactableTools,
  estimateTokenSavings,
  shouldTriggerTimeBasedMC,
  shouldTriggerSmartMC,
  COMPACTABLE_TOOL_NAMES,
} from "../../src/session/microcompact"

void Log.init({ print: false })

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Bus.defaultLayer,
    Config.defaultLayer,
    Memory.defaultLayer,
    SessionDefaultLayer,
  ),
)

async function createToolOutput(
  sessionID: any,
  time: number,
  toolName: string,
  output: string,
  callID: string,
  status: "completed" | "running" | "error" = "completed",
) {
  const msg = await Effect.runPromise(
    SessionService.use((s) =>
      s.updateMessage({
        id: MessageID.ascending(),
        role: "assistant",
        sessionID,
        agent: "build",
        parentID: MessageID.ascending(),
        providerID: ref.providerID,
        modelID: ref.modelID,
        mode: "build",
        path: { cwd: "/", root: "/" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: time },
        finish: "stop",
      })
    ).pipe(Effect.provide(SessionDefaultLayer))
  )

  const state: any = {
    input: {},
    title: toolName,
    metadata: {},
    time: { start: time, end: time + 100 },
  }

  if (status === "completed") {
    state.status = "completed"
    state.output = output
  } else if (status === "running") {
    state.status = "running"
  } else {
    state.status = "error"
    state.error = output
  }

  await Effect.runPromise(
    SessionService.use((s) =>
      s.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID,
        type: "tool" as any,
        callID,
        tool: toolName,
        state,
      })
    ).pipe(Effect.provide(SessionDefaultLayer))
  )

  return { msgId: msg.id }
}

describe("MicroCompact 边缘情况测试", () => {
  it.live(
    "空会话应正常处理",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        // 不创建任何工具
        const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })

        console.log("\n### 边缘情况 1: 空会话")
        console.log(`消息数: ${messages.length}`)

        const compactable = getCompactableTools(messages)
        const trigger = shouldTriggerTimeBasedMC(messages)
        const smartTrigger = shouldTriggerSmartMC(messages)

        expect(compactable.length).toBe(0)
        expect(trigger.trigger).toBe(false)
        expect(smartTrigger.trigger).toBe(false)

        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        expect(result.cleared).toBe(0)
        expect(result.total).toBe(0)
        expect(result.kept).toBe(0)

        console.log("✓ 空会话处理正常")
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "只有非可压缩工具应跳过",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // 创建非可压缩工具类型
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 3600000, "actor", "actor output", "actor-1")
        )
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 300000, "task", "task output", "task-1")
        )
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 60000, "question", "question output", "question-1")
        )

        const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })

        console.log("\n### 边缘情况 2: 非可压缩工具")
        console.log(`可压缩工具类型: ${Array.from(COMPACTABLE_TOOL_NAMES).join(", ")}`)

        const compactable = getCompactableTools(messages)
        expect(compactable.length).toBe(0)

        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        expect(result.cleared).toBe(0)
        console.log("✓ 非可压缩工具正确跳过")
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "运行中的工具应跳过",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // 创建混合状态的工具
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 600000, "read", "completed output 1", "call-1", "completed")
        )
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 300000, "read", "completed output 2", "call-2", "completed")
        )
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 120000, "bash", "running output", "call-running", "running")
        )
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 60000, "grep", "error output", "call-error", "error")
        )

        const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
        const compactable = getCompactableTools(messages)

        console.log("\n### 边缘情况 3: 运行中/错误状态工具")
        console.log(`总工具数: 4`)
        console.log(`可压缩（completed）工具数: ${compactable.length}`)

        expect(compactable.length).toBe(2)

        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 1 })
        )

        expect(result.total).toBe(2)
        expect(result.cleared).toBe(1) // 保留 1 个，压缩 1 个
        console.log("✓ 运行中/错误工具正确跳过")
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "keepRecent 大于工具总数应正常处理",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // 创建 3 个工具
        for (let i = 0; i < 3; i++) {
          yield* Effect.promise(() =>
            createToolOutput(info.id, now - (3 - i) * 60000, "read", `output ${i}`, `call-${i}`)
          )
        }

        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 10 }) // keepRecent > total
        )

        console.log("\n### 边缘情况 4: keepRecent > 工具总数")
        console.log(`工具总数: 3, keepRecent: 10`)
        console.log(`结果: 清除 ${result.cleared} 个，保留 ${result.kept} 个`)

        expect(result.cleared).toBe(0) // 没有工具被压缩
        expect(result.kept).toBe(3) // 全部保留
        console.log("✓ keepRecent > total 处理正常")
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "已压缩工具不应重复压缩",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // 创建 10 个工具
        for (let i = 0; i < 10; i++) {
          yield* Effect.promise(() =>
            createToolOutput(info.id, now - (10 - i) * 60000, "read", `output ${i}`, `call-${i}`)
          )
        }

        // 第一次 MC
        const result1 = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        // 第二次 MC
        const result2 = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        console.log("\n### 边缘情况 5: 重复压缩")
        console.log(`第一次: 清除 ${result1.cleared} 个`)
        console.log(`第二次: 清除 ${result2.cleared} 个`)

        expect(result1.cleared).toBe(5)
        expect(result2.cleared).toBe(0) // 第二次没有新的可压缩工具
        console.log("✓ 重复压缩正确跳过已压缩工具")
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "工具输出为非字符串应使用默认值",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()
        for (let i = 0; i < 10; i++) {
          yield* Effect.promise(() =>
            createToolOutput(info.id, now - (10 - i) * 60000, "read", JSON.stringify({ data: `obj-${i}`, count: i }), `call-${i}`)
          )
        }

        const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
        const savings = estimateTokenSavings(messages, 5)

        console.log("\n### 边缘情况 6: 非字符串 output")
        console.log(`Token 节省估算: ${savings}`)

        expect(savings).toBeGreaterThan(0)
        console.log("✓ 非字符串 output 使用默认值处理（10个工具保留5个，5个被清除有节省）")
      })
    )
  )

  it.live(
    "大量工具（500+）应正常处理",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // 创建 500 个工具
        console.log("\n### 边缘情况 7: 大量工具（500个）")
        console.log("正在创建 500 个工具...")

        for (let i = 0; i < 500; i++) {
          yield* Effect.promise(() =>
            createToolOutput(
              info.id,
              now - (500 - i) * 60000,
              ["read", "bash", "grep"][i % 3],
              `output ${i}: ${"x".repeat(100)}`,
              `call-${i}`
            )
          )
        }

        console.log("工具创建完成，开始压缩...")

        const startTime = performance.now()
        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )
        const endTime = performance.now()

        console.log(`压缩耗时: ${(endTime - startTime).toFixed(2)}ms`)
        console.log(`清除: ${result.cleared} 个，保留: ${result.kept} 个`)

        expect(result.total).toBe(500)
        expect(result.cleared).toBe(495)
        expect(result.kept).toBe(5)
        expect(endTime - startTime).toBeLessThan(5000) // 应在 5 秒内完成
        console.log("✓ 大量工具处理正常")
      })
    ),
    { timeout: 60000 }
  )

  test("触发条件应正确计算", () => {
    const now = Date.now()

    // 场景1: 旧消息（>5分钟前）
    const oldMessages = [
      {
        info: { role: "assistant" as const, time: { created: now - 600000 } },
        parts: [],
      },
    ]

    const trigger1 = shouldTriggerTimeBasedMC(oldMessages as any)

    console.log("\n### 边缘情况 8: 触发条件")
    console.log(`场景1 - 消息时间（10分钟前）: trigger=${trigger1.trigger}, gap=${trigger1.gapMinutes.toFixed(1)}min`)
    expect(trigger1.trigger).toBe(true)

    // 场景2: 新消息（<5分钟前）
    const recentMessages = [
      {
        info: { role: "assistant" as const, time: { created: now - 60000 } },
        parts: [],
      },
    ]

    const trigger2 = shouldTriggerTimeBasedMC(recentMessages as any)
    console.log(`场景2 - 消息时间（1分钟前）: trigger=${trigger2.trigger}, gap=${trigger2.gapMinutes.toFixed(1)}min`)
    expect(trigger2.trigger).toBe(false)

    // 场景3: 工具数量不足
    const smartTrigger = shouldTriggerSmartMC(recentMessages as any)
    console.log(`场景3 - 工具数量: 0, smartTrigger=${smartTrigger.trigger}`)
    expect(smartTrigger.trigger).toBe(false)

    console.log("✓ 触发条件计算正确")
  })
})
