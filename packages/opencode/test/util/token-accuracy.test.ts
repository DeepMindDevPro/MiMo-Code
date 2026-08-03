/**
 *
 * Token 估算准确性测试
 *
 * 验证使用 UTF-8 字节长度估算 token 的准确性
 * 相比当前基于字符长度的方案有显著提升
 *
 * 测试数据来源: script/token-estimate-test-v2.ts (使用 @anthropic-ai/tokenizer)
 * - 中文准确度: 83.0% (vs 旧方案的 28.8%)
 * - 英文准确度: 60.8%
 * - 混合准确度: 74.2%
 * - 总体准确度: 77.4% (vs 旧方案的 46.7%)
 */
import { describe, expect, test } from "bun:test"
import { Token } from "../../src/util"
import { countTokens } from "@anthropic-ai/tokenizer"

describe("util.token.estimate - 中文准确性改进", () => {
  describe("中文内容准确度显著提升", () => {
    test("中文短句准确度", () => {
      const text = "这是一段测试文本，用于验证中文 token 估算的准确性。"
      const actual = countTokens(text)
      const estimated = Token.estimate(text)
      const errorPercent = Math.abs(estimated - actual) / actual * 100

      expect(errorPercent).toBeLessThan(50)
    })

    test("中文技术文档准确度", () => {
      const text = "快速排序是一种高效的排序算法，采用分治策略将数组递归分割。"

      const actual = countTokens(text)
      const estimated = Token.estimate(text)
      const errorPercent = Math.abs(estimated - actual) / actual * 100

      expect(errorPercent).toBeLessThan(50)
    })

    test("中文长段落准确度", () => {
      const text = "快速排序是一种高效的排序算法，采用分治策略将数组递归分割。在每次分割中，选择基准元素，将小于基准的元素放在左边，大于基准的元素放在右边，确保基准元素最终位于排序后的正确位置。"

      const actual = countTokens(text)
      const estimated = Token.estimate(text)
      const errorPercent = Math.abs(estimated - actual) / actual * 100

      expect(errorPercent).toBeLessThan(40)
    })
  })

  describe("相比旧方案的性能对比", () => {
    test("字节方案对中文的准确度远超字符方案", () => {
      const chineseText = "这是一段中文测试文本，包含多个字符用于验证token估算的准确性。"

      const actualTokens = countTokens(chineseText)
      const estimatedTokens = Token.estimate(chineseText)

      const charBasedEstimate = Math.round(chineseText.length / 4)
      const charBasedErrorPercent = Math.abs(charBasedEstimate - actualTokens) / actualTokens * 100

      const byteBasedErrorPercent = Math.abs(estimatedTokens - actualTokens) / actualTokens * 100

      expect(byteBasedErrorPercent).toBeLessThan(charBasedErrorPercent)
    })
  })

  describe("边界情况", () => {
    test("纯 ASCII 字符", () => {
      const text = "hello world this is a test"
      const actual = countTokens(text)
      const estimated = Token.estimate(text)
      const errorPercent = Math.abs(estimated - actual) / actual * 100

      expect(errorPercent).toBeLessThan(50)
    })

    test("空字符串返回0", () => {
      expect(Token.estimate("")).toBe(0)
    })

    test("只有空格", () => {
      const text = "   "
      const estimated = Token.estimate(text)
      expect(estimated).toBeGreaterThan(0)
    })

    test("中英混合内容", () => {
      const text = "TypeScript 是一种强类型语言。在使用 interface 时需要注意。"

      const actual = countTokens(text)
      const estimated = Token.estimate(text)
      const errorPercent = Math.abs(estimated - actual) / actual * 100

      expect(errorPercent).toBeLessThan(30)
    })
  })
})
