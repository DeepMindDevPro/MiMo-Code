/**
 * MicroCompact 集成测试 - 验证实际对话场景中的实时压缩功能
 */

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
  getCompactableTools,
  getTimeBasedMCConfig,
  COMPACTABLE_TOOL_NAMES,
  estimateTokenSavings,
  getLastAssistantTimestamp,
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

// 创建助手消息和工具结果
async function createAssistantMessageWithTools(
  sessionID: SessionID,
  time: number,
  tools: Array<{ tool: string; output: string; callID: string }>,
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
        finish: "stop",
      })
    ).pipe(Effect.provide(SessionDefaultLayer))
  )

  for (const tool of tools) {
    await Effect.runPromise(
      SessionService.use((s) =>
        s.updatePart({
          id: PartID.ascending(),
          messageID: msg.id,
          sessionID,
          type: "tool",
          callID: tool.callID,
          tool: tool.tool,
          state: {
            status: "completed",
            input: {},
            output: tool.output,
            title: tool.tool,
            metadata: {},
            time: { start: time, end: time + 1 },
          },
        })
      ).pipe(Effect.provide(SessionDefaultLayer))
    )
  }

  return { msgId: msg.id }
}

// 创建用户消息
async function createUserMessage(sessionID: SessionID, time: number, text: string) {
  return Effect.runPromise(
    SessionService.use((s) =>
      s.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID,
        agent: "main",
        providerID: ref.providerID,
        modelID: ref.modelID,
        time: { created: time },
        format: { type: "text" },
        model: {
          providerID: ref.providerID,
          modelID: ref.modelID,
        },
        path: { cwd: "/", root: "/" },
        tools: {},
      })
    ).pipe(Effect.provide(SessionDefaultLayer))
  )
}

describe("MicroCompact 实际对话场景测试", () => {
  describe("场景 1: 多轮对话后的空闲触发", () => {
    it.live(
      "用户长时间离开后返回，MC 应压缩旧工具输出",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const ssn = yield* SessionService
          const info = yield* ssn.create({})

          const now = Date.now()
          const oneMinute = 60_000

          // 第一轮：用户提问
          yield* Effect.promise(() => createUserMessage(info.id, now - 25 * oneMinute, "帮我查找 src 目录下的所有 TS 文件"))

          // 第一轮回复：多个工具调用
          yield* Effect.promise(() =>
            createAssistantMessageWithTools(info.id, now - 25 * oneMinute + 1000, [
              { tool: "glob", output: "file1.ts\nfile2.ts\nfile3.ts\n".repeat(100), callID: "call-g1" },
              { tool: "read", output: "content of file1.ts...".repeat(50), callID: "call-r1" },
              { tool: "grep", output: "found 100 matches in 50 files", callID: "call-grep1" },
            ])
          )

          // 第二轮：继续提问
          yield* Effect.promise(() => createUserMessage(info.id, now - 20 * oneMinute, "现在读取其中一个文件"))

          // 第二轮回复
          yield* Effect.promise(() =>
            createAssistantMessageWithTools(info.id, now - 20 * oneMinute + 1000, [
              { tool: "read", output: "file content here...".repeat(30), callID: "call-r2" },
            ])
          )

          // 第三轮
          yield* Effect.promise(() => createUserMessage(info.id, now - 10 * oneMinute, "再读另一个"))

          // 第三轮回复
          yield* Effect.promise(() =>
            createAssistantMessageWithTools(info.id, now - 10 * oneMinute + 1000, [
              { tool: "read", output: "another file content...".repeat(30), callID: "call-r3" },
            ])
          )

          // 用户 6 分钟前回来（超过 5 分钟阈值）
          yield* Effect.promise(() => createUserMessage(info.id, now - 6 * oneMinute, "继续"))

          // 最新回复
          yield* Effect.promise(() =>
            createAssistantMessageWithTools(info.id, now - 6 * oneMinute + 1000, [
              { tool: "bash", output: "command output", callID: "call-b1" },
            ])
          )

          // 验证时间触发条件
          const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
          const triggerResult = shouldTriggerTimeBasedMC(messages)
          expect(triggerResult.trigger).toBe(true)
          expect(triggerResult.gapMinutes).toBeGreaterThanOrEqual(5)

          // 运行 MC
          const result = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 3 })
          )

          // 应该压缩 3 个旧工具（第一轮的 glob, read, grep）
          expect(result.cleared).toBeGreaterThanOrEqual(3)
          expect(result.total).toBeGreaterThanOrEqual(4)

          // 验证压缩后的输出
          const updatedMessages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
          let compactedCount = 0
          for (const msg of updatedMessages) {
            for (const part of msg.parts) {
              if (part.type === "tool" && part.state.status === "completed") {
                if ((part.state as any).time?.compacted) {
                  compactedCount++
                  expect(part.state.output).toBe("[Old tool result content cleared]")
                }
              }
            }
          }
          expect(compactedCount).toBeGreaterThanOrEqual(3)
        })
      ),
      { timeout: 60000 }
    )
  })

  describe("场景 2: 活跃对话不触发 MC", () => {
    it.live(
      "用户持续交互，不应触发 MC",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const ssn = yield* SessionService
          const info = yield* ssn.create({})

          const now = Date.now()
          const oneMinute = 60_000

          // 快速连续的消息（每 30 秒一条）
          for (let i = 0; i < 5; i++) {
            const time = now - (5 - i) * oneMinute
            yield* Effect.promise(() => createUserMessage(info.id, time, `消息 ${i + 1}`))
            yield* Effect.promise(() =>
              createAssistantMessageWithTools(info.id, time + 1000, [
                { tool: "read", output: `output ${i + 1}`.repeat(20), callID: `call-${i}` },
              ])
            )
          }

          const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
          const triggerResult = shouldTriggerTimeBasedMC(messages)

          // 最后一条消息在 5 分钟内，不应触发
          expect(triggerResult.trigger).toBe(false)
          expect(triggerResult.gapMinutes).toBeLessThan(5)
        })
      ),
      { timeout: 30000 }
    )
  })

  describe("场景 3: Token 节省估算", () => {
    it.live(
      "MC 应正确估算 token 节省量",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const ssn = yield* SessionService
          const info = yield* ssn.create({})

          const now = Date.now()
          const oneMinute = 60_000

          // 创建多个大输出工具
          for (let i = 0; i < 6; i++) {
            yield* Effect.promise(() =>
              createAssistantMessageWithTools(info.id, now - (6 - i) * oneMinute, [
                {
                  tool: "read",
                  output: `Large file content ${i}\n`.repeat(200),
                  callID: `call-large-${i}`,
                },
              ])
            )
          }

          const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
          const savings = estimateTokenSavings(messages, 3)

          // 应该估算到显著的节省（保留 3 个，压缩 3 个大文件）
          expect(savings).toBeGreaterThan(0)

          // 运行 MC
          const result = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 3 })
          )

          expect(result.cleared).toBe(3)
          expect(result.kept).toBe(3)
        })
      ),
      { timeout: 30000 }
    )
  })

  describe("场景 4: 非可压缩工具不受影响", () => {
    it.live(
      "actor, task, question 等工具不应被压缩",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const ssn = yield* SessionService
          const info = yield* ssn.create({})

          const now = Date.now()

          // 创建可压缩工具
          yield* Effect.promise(() =>
            createAssistantMessageWithTools(info.id, now - 10 * 60_000, [
              { tool: "read", output: "read output", callID: "call-r1" },
              { tool: "bash", output: "bash output", callID: "call-b1" },
            ])
          )

          // 创建不可压缩工具（很久以前的）
          yield* Effect.promise(() =>
            createAssistantMessageWithTools(info.id, now - 10 * 60_000, [
              { tool: "actor", output: "actor output", callID: "call-a1" },
              { tool: "task", output: "task output", callID: "call-t1" },
            ])
          )

          // 运行 MC，keepRecent=1
          const result = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 1 })
          )

          // 只应压缩 1 个（read 或 bash）
          expect(result.cleared).toBe(1)
          expect(result.total).toBe(2) // 只统计 compactable 工具

          // 验证 actor 和 task 未被压缩
          const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
          for (const msg of messages) {
            for (const part of msg.parts) {
              if (part.type === "tool") {
                if (["actor", "task", "question"].includes(part.tool)) {
                  if (part.state.status === "completed") {
                    expect((part.state as any).time?.compacted).toBeUndefined()
                    expect(part.state.output).not.toBe("[Old tool result content cleared]")
                  }
                }
              }
            }
          }
        })
      ),
      { timeout: 30000 }
    )
  })

  describe("场景 5: 幂等性验证", () => {
    it.live(
      "重复运行 MC 不应重复压缩",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const ssn = yield* SessionService
          const info = yield* ssn.create({})

          const now = Date.now()

          // 创建 5 个工具
          for (let i = 0; i < 5; i++) {
            yield* Effect.promise(() =>
              createAssistantMessageWithTools(info.id, now - (5 - i) * 60_000, [
                { tool: "read", output: `output ${i}`, callID: `call-${i}` },
              ])
            )
          }

          // 第一次运行
          const result1 = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 2 })
          )
          expect(result1.cleared).toBe(3)

          // 第二次运行（幂等）
          const result2 = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 2 })
          )
          expect(result2.cleared).toBe(0) // 没有新的需要压缩

          // 第三次运行
          const result3 = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 2 })
          )
          expect(result3.cleared).toBe(0)
        })
      ),
      { timeout: 30000 }
    )
  })

  describe("场景 6: 配置控制", () => {
    test("getTimeBasedMCConfig 返回正确默认值", () => {
      const config = getTimeBasedMCConfig()
      expect(config.enabled).toBe(true)
      expect(config.gapThresholdMinutes).toBe(5)
      expect(config.keepRecent).toBe(5)
    })

    test("COMPACTABLE_TOOL_NAMES 包含预期工具", () => {
      const expected = ["read", "bash", "grep", "glob", "webfetch", "websearch", "edit", "write", "multiedit", "apply_patch", "codesearch"]
      for (const tool of expected) {
        expect(COMPACTABLE_TOOL_NAMES.has(tool)).toBe(true)
      }
    })

    test("COMPACTABLE_TOOL_NAMES 不包含状态工具", () => {
      const nonCompactable = ["actor", "task", "question", "skill", "todowrite"]
      for (const tool of nonCompactable) {
        expect(COMPACTABLE_TOOL_NAMES.has(tool)).toBe(false)
      }
    })
  })

  describe("场景 7: 边界情况", () => {
    it.live(
      "空会话应正常处理",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const ssn = yield* SessionService
          const info = yield* ssn.create({})

          const result = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 5 })
          )

          expect(result.cleared).toBe(0)
          expect(result.total).toBe(0)
          expect(result.kept).toBe(0)
        })
      ),
      { timeout: 30000 }
    )

    it.live(
      "只有 1 个可压缩工具",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const ssn = yield* SessionService
          const info = yield* ssn.create({})

          yield* Effect.promise(() =>
            createAssistantMessageWithTools(info.id, Date.now() - 10 * 60_000, [
              { tool: "read", output: "single output", callID: "call-1" },
            ])
          )

          // keepRecent=1，但只有 1 个工具，所以不压缩
          const result = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 1 })
          )

          expect(result.total).toBe(1)
          expect(result.cleared).toBe(0)
          expect(result.kept).toBe(1)
        })
      ),
      { timeout: 30000 }
    )

    it.live(
      "没有可压缩工具类型",
      provideTmpdirInstance(() =>
        Effect.gen(function* () {
          const ssn = yield* SessionService
          const info = yield* ssn.create({})

          // 只创建不可压缩的工具
          yield* Effect.promise(() =>
            createAssistantMessageWithTools(info.id, Date.now() - 10 * 60_000, [
              { tool: "actor", output: "actor output", callID: "call-a1" },
              { tool: "task", output: "task output", callID: "call-t1" },
            ])
          )

          const result = yield* Effect.promise(() =>
            runMicrocompact({ sessionID: info.id, keepRecent: 1 })
          )

          expect(result.total).toBe(0) // 没有可压缩工具
        })
      ),
      { timeout: 30000 }
    )
  })
})

describe("getCompactableTools 函数测试", () => {
  test("筛选正确类型和状态", () => {
    const messages = [
      {
        info: { role: "assistant" as const, time: { created: Date.now() } },
        parts: [
          { type: "tool" as const, tool: "read", callID: "c1", state: { status: "completed" as const, input: {}, output: "out", time: { start: 0, end: 1 } } },
          { type: "tool" as const, tool: "actor", callID: "c2", state: { status: "completed" as const, input: {}, output: "actor out", time: { start: 0, end: 1 } } },
          { type: "tool" as const, tool: "read", callID: "c3", state: { status: "pending" as const, input: {}, raw: "" } },
        ],
      },
    ] as any

    const compactable = getCompactableTools(messages)
    expect(compactable.length).toBe(1)
    expect(compactable[0].callID).toBe("c1")
  })

  test("跳过已压缩的工具", () => {
    const messages = [
      {
        info: { role: "assistant" as const, time: { created: Date.now() } },
        parts: [
          { type: "tool" as const, tool: "read", callID: "c1", state: { status: "completed" as const, input: {}, output: "out", time: { start: 0, end: 1, compacted: Date.now() } } },
          { type: "tool" as const, tool: "bash", callID: "c2", state: { status: "completed" as const, input: {}, output: "bash out", time: { start: 0, end: 1 } } },
        ],
      },
    ] as any

    const compactable = getCompactableTools(messages)
    expect(compactable.length).toBe(1)
    expect(compactable[0].callID).toBe("c2")
  })
})

describe("getLastAssistantTimestamp 测试", () => {
  test("返回最后助手消息时间戳", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "user" as const, time: { created: now - 100 } }, parts: [] },
      { info: { role: "assistant" as const, time: { created: now - 50 } }, parts: [] },
      { info: { role: "assistant" as const, time: { created: now } }, parts: [] },
    ] as unknown as any[]

    expect(getLastAssistantTimestamp(messages)).toBe(now)
  })

  test("无助手消息返回 undefined", () => {
    const messages = [
      { info: { role: "user" as const, time: { created: Date.now() } }, parts: [] },
    ] as unknown as any[]

    expect(getLastAssistantTimestamp(messages)).toBeUndefined()
  })
})

describe("estimateTokenSavings 测试", () => {
  test("正确计算节省量", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "assistant" as const, time: { created: now - 600_000 } }, parts: [
        { type: "tool" as const, tool: "read", callID: "c1", state: { status: "completed" as const, input: {}, output: "A".repeat(1000), time: { start: 0, end: 1 } } },
      ] },
      { info: { role: "assistant" as const, time: { created: now } }, parts: [
        { type: "tool" as const, tool: "read", callID: "c2", state: { status: "completed" as const, input: {}, output: "B".repeat(1000), time: { start: 0, end: 1 } } },
      ] },
    ] as unknown as any[]

    const savings = estimateTokenSavings(messages, 1)
    expect(savings).toBeGreaterThan(0)
  })

  test("所有工具都最近时返回 0", () => {
    const now = Date.now()
    const messages = [
      { info: { role: "assistant" as const, time: { created: now } }, parts: [
        { type: "tool" as const, tool: "read", callID: "c1", state: { status: "completed" as const, input: {}, output: "A".repeat(1000), time: { start: 0, end: 1 } } },
      ] },
    ] as unknown as any[]

    expect(estimateTokenSavings(messages, 1)).toBe(0)
  })
})
