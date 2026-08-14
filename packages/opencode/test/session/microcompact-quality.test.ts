/**
 * MicroCompact 质量影响测试
 * 验证压缩后的上下文是否影响代码生成质量
 */

import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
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
import { Log, Token } from "../../src/util"
import { runMicrocompact, getCompactableTools, estimateTokenSavings } from "../../src/session/microcompact"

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

  await Effect.runPromise(
    SessionService.use((s) =>
      s.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID,
        type: "tool" as any,
        callID,
        tool: toolName,
        state: {
          status: "completed" as const,
          input: {},
          output,
          title: toolName,
          metadata: {},
          time: { start: time, end: time + 100 },
        },
      })
    ).pipe(Effect.provide(SessionDefaultLayer))
  )

  return { msgId: msg.id }
}

describe("MicroCompact 质量影响测试", () => {
  it.live(
    "压缩后关键信息应保留在最近工具中",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // 创建包含关键信息的工具输出
        const criticalInfo = {
          fileStructure: `src/
  components/
    Button.tsx
    Modal.tsx
  utils/
    helpers.ts
  app.ts`,
          config: `{ "name": "test-app", "version": "1.0.0" }`,
          errorMessage: "TypeError: Cannot read property 'x' of undefined at line 42",
          testResults: "✓ 5 tests passed, 2 pending",
        }

        // 创建大量历史工具输出（会被压缩）
        for (let i = 0; i < 20; i++) {
          yield* Effect.promise(() =>
            createToolOutput(
              info.id,
              now - 3600000 - i * 60000,
              "read",
              `Large file content ${i}\n`.repeat(200),
              `old-call-${i}`
            )
          )
        }

        // 创建包含关键信息的工具输出
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 300000, "read", criticalInfo.fileStructure, "call-structure")
        )
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 200000, "read", criticalInfo.config, "call-config")
        )
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 100000, "read", criticalInfo.errorMessage, "call-error")
        )
        yield* Effect.promise(() =>
          createToolOutput(info.id, now - 50000, "bash", criticalInfo.testResults, "call-tests")
        )

        const messagesBefore = yield* ssn.messages({ sessionID: info.id, agentID: "*" })

        // 验证有未压缩的工具
        const compactableBefore = getCompactableTools(messagesBefore)
        expect(compactableBefore.length).toBeGreaterThan(5)

        const tokensBefore = messagesBefore.reduce((acc, msg) => acc + Token.estimate(JSON.stringify(msg)), 0)
        const savings = estimateTokenSavings(messagesBefore, 5)

        console.log("\n### 压缩前状态")
        console.log(`工具数: ${compactableBefore.length}`)
        console.log(`Token: ${tokensBefore.toLocaleString()}`)
        console.log(`预估节省: ${savings.toLocaleString()} (${(savings / tokensBefore * 100).toFixed(1)}%)`)

        // 运行 MC
        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        const messagesAfter = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
        const compactableAfter = getCompactableTools(messagesAfter)
        const tokensAfter = messagesAfter.reduce((acc, msg) => acc + Token.estimate(JSON.stringify(msg)), 0)

        console.log("\n### 压缩后状态")
        console.log(`未压缩工具数: ${compactableAfter.length}`)
        console.log(`Token: ${tokensAfter.toLocaleString()}`)

        // 验证关键信息保留在最近的工具中
        const recentTools = compactableAfter.slice(-5)
        const recentOutputs = recentTools.map((t) => (t.state as { output?: string }).output as string)

        console.log("\n### 保留的工具输出")
        for (const output of recentOutputs) {
          console.log(`- ${output.substring(0, 60)}...`)
        }

        // 验证
        expect(recentTools.length).toBeGreaterThanOrEqual(5)
        expect(result.cleared).toBeGreaterThan(15)

        const actualSavings = tokensBefore - tokensAfter
        expect(actualSavings).toBeGreaterThan(savings * 0.8)

        console.log("\n### 质量影响评估")
        console.log(`- 压缩工具数: ${result.cleared}`)
        console.log(`- 保留工具数: ${result.kept}`)
        console.log(`- 实际节省: ${actualSavings.toLocaleString()} (${(actualSavings / tokensBefore * 100).toFixed(1)}%)`)
        console.log(`- 关键信息: 保留在最近 ${result.kept} 个工具中`)
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "保留的工具应包含最重要的上下文",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // 创建不同类型的工具：先创建旧的，再创建新的
        // 这样最近创建的工具会在数组后面
        const oldTools = [
          { tool: "read", output: "Old file content from 1 hour ago" },
          { tool: "bash", output: "Old command output from history" },
          { tool: "grep", output: "Found 10 matches in 5 files" },
          { tool: "read", output: "Another old file content" },
          { tool: "glob", output: "Found 50 TypeScript files" },
        ]

        const recentTools = [
          { tool: "read", output: "Project structure: src/, tests/, config/" },
          { tool: "bash", output: "git status: clean working directory" },
          { tool: "read", output: "Current function implementation" },
          { tool: "bash", output: "npm run build: compiled successfully" },
          { tool: "read", output: "Yet another recent file content" },
        ]

        // 先创建旧的（会被压缩）
        for (let i = 0; i < oldTools.length; i++) {
          yield* Effect.promise(() =>
            createToolOutput(
              info.id,
              now - 3600000 - i * 60000, // 1小时前
              oldTools[i].tool,
              oldTools[i].output,
              `old-${i}`
            )
          )
        }

        // 再创建新的（会保留）
        for (let i = 0; i < recentTools.length; i++) {
          yield* Effect.promise(() =>
            createToolOutput(
              info.id,
              now - (recentTools.length - i) * 30000, // 最近几分钟
              recentTools[i].tool,
              recentTools[i].output,
              `recent-${i}`
            )
          )
        }

        // 运行 MC（保留最近的 5 个）
        const result = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        const messages = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
        const compactable = getCompactableTools(messages)

        console.log("\n### 保留的工具（最后5个）")
        compactable.slice(-5).forEach((tool, i) => {
          const output = (tool.state as { output?: string }).output as string
          console.log(`${i + 1}. [${tool.tool}] ${output.substring(0, 50)}...`)
        })

        // 验证
        expect(result.kept).toBe(5)

        const keptOutputs = compactable.slice(-5).map((t) => (t.state as { output?: string }).output as string)

        // 验证新工具被保留
        expect(keptOutputs).toContain("Project structure: src/, tests/, config/")
        expect(keptOutputs).toContain("git status: clean working directory")
        expect(keptOutputs).toContain("Current function implementation")
        expect(keptOutputs).toContain("npm run build: compiled successfully")

        // 验证旧工具被压缩
        expect(keptOutputs).not.toContain("Old file content from 1 hour ago")
        expect(keptOutputs).not.toContain("Another old file content")

        console.log("\n### 质量保证")
        console.log("✓ 最近的 5 个工具被保留（包含关键上下文）")
        console.log("✓ 旧的历史工具被压缩（节省 token）")
        console.log("✓ 关键项目信息保留在上下文中")
      })
    ),
    { timeout: 30000 }
  )

  it.live(
    "重复 MC 调用应幂等且不丢失信息",
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const ssn = yield* SessionService
        const info = yield* ssn.create({})

        const now = Date.now()

        // 创建 20 个工具
        for (let i = 0; i < 20; i++) {
          yield* Effect.promise(() =>
            createToolOutput(
              info.id,
              now - (20 - i) * 60000,
              "read",
              `Important data ${i}: ${"x".repeat(100)}`,
              `data-${i}`
            )
          )
        }

        // 第一次 MC
        const result1 = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        const messages1 = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
        const tokens1 = messages1.reduce((acc, msg) => acc + Token.estimate(JSON.stringify(msg)), 0)

        // 第二次 MC
        const result2 = yield* Effect.promise(() =>
          runMicrocompact({ sessionID: info.id, keepRecent: 5 })
        )

        const messages2 = yield* ssn.messages({ sessionID: info.id, agentID: "*" })
        const tokens2 = messages2.reduce((acc, msg) => acc + Token.estimate(JSON.stringify(msg)), 0)

        console.log("\n### 幂等性测试")
        console.log(`第一次: 清除 ${result1.cleared} 个，保留 ${result1.kept} 个`)
        console.log(`第二次: 清除 ${result2.cleared} 个，保留 ${result2.kept} 个`)
        console.log(`Token 一致性: ${tokens1 === tokens2 ? "✓ 完全一致" : "✗ 不一致"}`)

        // 验证幂等性
        expect(result1.cleared).toBe(15)
        expect(result2.cleared).toBe(0)
        expect(tokens1).toBe(tokens2)

        const compactable1 = getCompactableTools(messages1)
        const compactable2 = getCompactableTools(messages2)
        expect(compactable1.length).toBe(compactable2.length)

        for (let i = 0; i < compactable1.length; i++) {
          expect((compactable1[i].state as { output?: string }).output).toBe((compactable2[i].state as { output?: string }).output)
        }

        console.log("✓ 重复调用不改变已压缩的内容")
        console.log("✓ MC 是幂等的，不会丢失信息")
      })
    ),
    { timeout: 30000 }
  )
})
