import { describe, expect, it } from "bun:test"
import { DEFAULT_TIMEOUT_MS } from "../../src/session/processor-executor"
import type { ParallelConfig } from "../../src/session/processor"

function getParallelConfig(config: {
  experimental?: {
    parallelToolExecution?: {
      enabled?: boolean
      maxConcurrency?: number
      timeoutMs?: number
      analyzeDependencies?: boolean
    }
  }
}): ParallelConfig {
  return {
    enabled: config.experimental?.parallelToolExecution?.enabled ?? false,
    maxConcurrency: config.experimental?.parallelToolExecution?.maxConcurrency ?? 3,
    timeoutMs: config.experimental?.parallelToolExecution?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    analyzeDependencies: config.experimental?.parallelToolExecution?.analyzeDependencies ?? true,
  }
}

describe("parallel execution config", () => {
  it("uses default values when config not provided", () => {
    const config = {}
    const parallelConfig = getParallelConfig(config)

    expect(parallelConfig.enabled).toBe(false)
    expect(parallelConfig.maxConcurrency).toBe(3)
    expect(parallelConfig.timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
    expect(parallelConfig.analyzeDependencies).toBe(true)
  })

  it("uses default values when experimental config is empty", () => {
    const config = { experimental: {} }
    const parallelConfig = getParallelConfig(config)

    expect(parallelConfig.enabled).toBe(false)
    expect(parallelConfig.maxConcurrency).toBe(3)
    expect(parallelConfig.timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
    expect(parallelConfig.analyzeDependencies).toBe(true)
  })

  it("respects custom config values", () => {
    const config = {
      experimental: {
        parallelToolExecution: {
          enabled: true,
          maxConcurrency: 5,
          timeoutMs: 60_000,
          analyzeDependencies: false,
        },
      },
    }
    const parallelConfig = getParallelConfig(config)

    expect(parallelConfig.enabled).toBe(true)
    expect(parallelConfig.maxConcurrency).toBe(5)
    expect(parallelConfig.timeoutMs).toBe(60_000)
    expect(parallelConfig.analyzeDependencies).toBe(false)
  })

  it("respects partial custom config values", () => {
    const config = {
      experimental: {
        parallelToolExecution: {
          enabled: true,
        },
      },
    }
    const parallelConfig = getParallelConfig(config)

    expect(parallelConfig.enabled).toBe(true)
    expect(parallelConfig.maxConcurrency).toBe(3)
    expect(parallelConfig.timeoutMs).toBe(DEFAULT_TIMEOUT_MS)
    expect(parallelConfig.analyzeDependencies).toBe(true)
  })

  it("handles explicit false values correctly", () => {
    const config = {
      experimental: {
        parallelToolExecution: {
          enabled: false,
          analyzeDependencies: false,
        },
      },
    }
    const parallelConfig = getParallelConfig(config)

    expect(parallelConfig.enabled).toBe(false)
    expect(parallelConfig.analyzeDependencies).toBe(false)
  })
})
