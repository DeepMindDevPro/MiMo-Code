/**
 * GLM-5.2 自适应 Reasoning Effort 推断器
 *
 * 核心设计理念: 从"精确控制"转向"智能委托"
 * - 优先使用 adaptive 模式，让模型自己决定思考深度
 * - 简化静态分析，仅用于设置初始 effort 级别
 *
 * @fileoverview 基于简化的输入特征分析推断合适的 effort 级别
 *
 */

/**
 * Effort 级别与 adaptive effort 参数的映射
 */
export type EffortLevel = "low" | "medium" | "high" | "max"

export const EFFORT_BUDGET: Record<EffortLevel, number> = {
  low: 4000,
  medium: 8000,
  high: 16000,
  max: 32000,
}

/**
 * GLM-5.2 API 仅支持 "high" 和 "max" 两个 effort 值
 * (reasoning_options: [{type: "effort", values: ["high", "max"]}])
 * 将推断出的 "low"/"medium" 上调为 "high"
 */
export function clampEffortToGLM52(effort: EffortLevel): EffortLevel {
  if (effort === "low" || effort === "medium") return "high"
  return effort
}

/**
 * GLM-5.3 API 支持 "low"、"high"、"max" 三个 effort 值
 * (5.3 新增 low 档，但仍不支持 "medium")
 * - low/high/max 原样保留 (low 档利用 5.3 的 token 效率优势)
 * - medium 上调为 high
 * - 非法值兜底为 max (5.3 默认档，安全)
 * 接受 string 而非 EffortLevel，以便直接处理环境变量传入的任意值
 */
export function clampEffortToGLM53(effort: string): EffortLevel {
  // 归一化: 环境变量可能传入 "LOW"/" High "(带空格/大写), 字面量匹配前先
  // trim + toLowerCase, 否则会静默落入 max 兜底 — 违背用户显式降档意图
  const e = effort ? effort.trim().toLowerCase() : ""
  if (e === "low" || e === "high" || e === "max") return e
  if (e === "medium") return "high"
  return "max"
}

/**
 * 判断模型是否为 GLM-5.3（按模型 ID 宽松匹配）
 */
export function isGLM53Model(modelId: string | undefined): boolean {
  if (!modelId) return false
  return modelId.toLowerCase().includes("glm-5.3")
}

/**
 * 特殊任务检测关键词
 * 用于识别需要高强度思考的场景 (max)
 */
const MAX_COMPLEXITY_PATTERNS = [
  // 架构与设计
  /架构|设计模式|重构|迁移|改造|全链路|多模块|跨文件/,
  /architecture|design\.pattern|refactor|migration|full.*chain/,

  // 深度分析 (整体)
  /深度分析|链路追踪|对比分析|综合评估|追踪/,
  /deep.*analy|trace|compare|comprehensive/,

  // 复杂调试
  /排查|诊断|定位.*问题|复杂.*bug|性能.*瓶颈/,
  /debug|diagnose|troubleshoot|bottleneck/,

  // 多文件协调
  /多个文件|批量.*修改|统一.*修改/,
  /multiple.*files|batch.*change/,
]

/**
 * 中高复杂度关键词 (high)
 * 比 max 少一些，但比 medium 多
 */
const HIGH_COMPLEXITY_PATTERNS = [
  // 性能分析 (不含"架构")
  /性能分析|瓶颈分析|优化方案/,
  /performance.*anal|optimize/,

  // 单文件分析
  /分析.*函数|分析.*代码|分析.*逻辑/,
  /analyze.*function|analyze.*code/,

  // 追踪
  /追踪|trace/,
]

/**
 * 简单任务关键词 (low)
 */
const LOW_COMPLEXITY_PATTERNS = [
  // 中文简单查询
  /是什么|叫什么|哪个|多少|有没有|帮我看看|列出|等于几/,
  
  // 英文简单查询
  /what.*is|what.*name|which.*is|how.*many|is.*there|list|equals?/,

  // 确认类
  /对吗|正确吗|可以么|是这样吗|对不对/,
  /is.*right|correct|okay|that.*right|is.*this/,

  // 简单计算
  /^\d+[+\-*/]\d+[=?]?$/,
]

/**
 * 极简单任务模式 (极短输入)
 */
const TRIVIAL_PATTERNS = [
  /^[^a-zA-Z\u4e00-\u9fff]?[a-zA-Z]{1,10}[?？]?$/, // 纯英文短问句
  /^[^\u4e00-\u9fff]*[\u4e00-\u9fff]{1,5}[吗么嘛?？]?$/, // 短中文问句
  /^(是|对|好|ok|yes|no)[.。]?$/i, // 简单确认
  /^\d+[+\-*/=]\d+$/, // 简单数学
]

/**
 * 估算输入的 token 数量
 * 中英文混合的粗略估算
 * 
 * 原理:
 * - 中文按字符计 (每个汉字 ~= 1 token，GPT 系列约为 0.25 token/汉字，这里保守估算)
 * - 英文按单词计 (空格分隔)
 * - 标点符号等按字符计
 */
export function estimateTokens(text: string): number {
  const chineseChars = (text.match(/[\u4e00-\u9fff]/g) || []).length
  const englishWords = text.split(/\s+/).filter(Boolean).length
  const otherChars = Math.max(0, text.length - chineseChars - englishWords * 2)
  // 调整: 中文每个字符算 1 token，英文每个词算 1 token
  return Math.ceil(chineseChars + englishWords + otherChars / 4)
}

/**
 * 从 messages 数组中提取最后一个用户消息
 */
export function extractLastUserMessage(
  messages: Array<{ role: string; content: string | Array<any> }>
): string {
  // 从后往前找最后一个 user 消息
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        return msg.content
      }
      // 处理 content 是数组的情况 (如 image content)
      if (Array.isArray(msg.content)) {
        const textContent = msg.content
          .filter((part: any) => part.type === "text")
          .map((part: any) => part.text)
          .join("\n")
        if (textContent) return textContent
      }
    }
  }
  return ""
}

/**
 * 推断任务复杂度并返回推荐的 effort 级别
 *
 * @param input - 用户输入文本
 * @returns 推荐的 effort 级别
 */
export function inferEffortLevel(input: string): EffortLevel {
  const normalizedInput = input.trim()

  // 0. 极简单任务检测 (优先)
  for (const pattern of TRIVIAL_PATTERNS) {
    if (pattern.test(normalizedInput)) {
      return "low"
    }
  }

  // 1. max 复杂度检测 (高优先级)
  for (const pattern of MAX_COMPLEXITY_PATTERNS) {
    if (pattern.test(normalizedInput)) {
      return "max"
    }
  }

  // 2. high 复杂度检测
  for (const pattern of HIGH_COMPLEXITY_PATTERNS) {
    if (pattern.test(normalizedInput)) {
      return "high"
    }
  }

  // 3. low 复杂度检测
  for (const pattern of LOW_COMPLEXITY_PATTERNS) {
    if (pattern.test(normalizedInput)) {
      return "low"
    }
  }

  // 4. 基于 token 数量推断
  const tokenCount = estimateTokens(normalizedInput)

  if (tokenCount < 20) {
    return "low"
  }
  if (tokenCount < 50) {
    return "medium"
  }
  if (tokenCount < 150) {
    return "high"
  }
  return "max"
}

/**
 * 判断是否为极简单任务
 */
export function isTrivialTask(input: string): boolean {
  const cleanInput = input.trim()

  for (const pattern of TRIVIAL_PATTERNS) {
    if (pattern.test(cleanInput)) {
      return true
    }
  }

  // 如果是简单查询模式且 token 很少
  if (estimateTokens(cleanInput) < 15) {
    for (const pattern of LOW_COMPLEXITY_PATTERNS) {
      if (pattern.test(cleanInput)) {
        return true
      }
    }
  }

  return false
}

/**
 * 根据 messages 推断 effort 级别
 * 主要依据最后一个用户消息
 */
export function inferEffortFromMessages(
  messages: Array<{ role: string; content: string | Array<any> }>
): EffortLevel {
  if (!messages || !Array.isArray(messages)) return "high"
  const lastUserMessage = extractLastUserMessage(messages)
  const effort = inferEffortLevel(lastUserMessage)
  return clampEffortToGLM52(effort)
}

/**
 * 根据 messages 推断 effort 级别 (未 clamp 的原始值)
 * 调用方需根据目标模型自行 clamp (GLM-5.2 / GLM-5.3)
 */
export function inferEffortFromMessagesRaw(
  messages: Array<{ role: string; content: string | Array<any> }>
): EffortLevel {
  if (!messages || !Array.isArray(messages)) return "high"
  const lastUserMessage = extractLastUserMessage(messages)
  return inferEffortLevel(lastUserMessage)
}

/**
 * 续接模式: 多轮任务中的简短确认/推进指令。
 * 这些输入本身极短 (会被 TRIVIAL/token 阈值判为 low), 但语义上是
 * 长程任务的延续, 必须保持较高思考档位。
 */
const CONTINUATION_PATTERNS = [
  /^继续|^下一步|^接着|^go on$|^continue$|^next$/i,
]

/**
 * 任务动词模式: 子代理 (general/coordinator 等) 的首条指令往往很短
 * (如 "修复 src/foo.ts 中的 bug", <20 token), 会被误判为 low。
 * 含任务动词的输入无论长短都不应低于 high。
 */
const TASK_ACTION_PATTERNS = [
  /修复|实现|创建|修改|重构|排查|补齐|完善|编写|添加|删除|测试|部署/,
  /\b(fix|implement|create|modify|refactor|debug|write|add|update|build|migrate|delete|test|deploy)\b/i,
]

/**
 * 判断 messages 中是否已有 agentic 历史 (assistant 回复或 tool 结果)。
 * - 有历史说明当前轮是续接轮 (或 compaction 后的重建轮), 不允许降档到 low。
 * - 同时缓解 compaction/checkpoint 合成 user 摘要消息劫持推断的问题:
 *   存在工具调用历史时地板为 high, 摘要文本只会向上抬升不会向下误降。
 */
export function hasAgenticHistory(
  messages: Array<{ role: string; content: string | Array<any>; tool_calls?: unknown }>,
): boolean {
  return messages.some(
    (m) => m.role === "assistant" || m.role === "tool" || (m as any).tool_calls !== undefined,
  )
}

/**
 * GLM-5.3 请求级 effort 推断 (带降档防护)。
 *
 * 在 inferEffortFromMessagesRaw 之上增加三重地板, 仅当原始推断为
 * low/medium 时生效:
 *   1. agentic 历史 (assistant/tool 消息存在) -> high  [续接轮防护]
 *   2. 续接模式匹配 -> high                             ["继续"/"next" 等]
 *   3. 任务动词匹配 -> high                             [子代理短指令防护]
 * 全新会话的纯问答轮 (无历史、无任务动词) 仍可降档到 low,
 * 保留 5.3 low 档的 token 节省收益。
 *
 * 返回值可能为 medium, 调用方需经 clampEffortToGLM53 映射到 5.3 值域。
 */
export function inferEffortForGLM53Request(
  messages: Array<{ role: string; content: string | Array<any> }>,
): EffortLevel {
  if (!messages || !Array.isArray(messages)) return "high"
  const lastUserMessage = extractLastUserMessage(messages)
  const raw = inferEffortLevel(lastUserMessage)
  if (raw !== "low" && raw !== "medium") return raw
  if (hasAgenticHistory(messages)) return "high"
  const trimmed = lastUserMessage.trim()
  if (CONTINUATION_PATTERNS.some((p) => p.test(trimmed))) return "high"
  if (TASK_ACTION_PATTERNS.some((p) => p.test(trimmed))) return "high"
  return raw
}

/**
 * 构建 thinking 配置
 *
 * @param input - 用户输入文本
 * @returns thinking 配置对象
 */
export function buildThinkingConfig(input: string): {
  type: "adaptive" | "enabled"
  effort?: "low" | "medium" | "high" | "max"
} {
  // 极简单任务使用 low effort (GLM-5.2 仅支持 high/max，clamp 至 high)
  if (isTrivialTask(input)) {
    return {
      type: "adaptive",
      effort: clampEffortToGLM52("low"),
    }
  }

  const effortLevel = inferEffortLevel(input)

  // 使用 adaptive 模式，让模型自主调整
  return {
    type: "adaptive",
    effort: clampEffortToGLM52(effortLevel),
  }
}

/**
 * 从 messages 构建 thinking 配置
 */
export function buildThinkingConfigFromMessages(
  messages: Array<{ role: string; content: string | Array<any> }>
): {
  type: "adaptive" | "enabled"
  effort?: "low" | "medium" | "high" | "max"
} {
  const lastUserMessage = extractLastUserMessage(messages)
  return buildThinkingConfig(lastUserMessage)
}

/**
 * 获取调试信息 (用于日志)
 */
export function getEffortDebugInfo(input: string): {
  tokenEstimate: number
  effortLevel: EffortLevel
  isTrivial: boolean
  reasoning: string
} {
  const tokenEstimate = estimateTokens(input)
  const effortLevel = inferEffortLevel(input)
  const isTrivial = isTrivialTask(input)

  const reasoning = [
    `tokens: ${tokenEstimate}`,
    `effort: ${effortLevel}`,
    isTrivial ? "trivial" : "non-trivial",
  ].join(", ")

  return {
    tokenEstimate,
    effortLevel,
    isTrivial,
    reasoning,
  }
}
