import { describe, expect, test } from "bun:test"
import type { SessionID } from "../../src/session/schema"
import type {
  SpawnEvent,
  CoordinationMetrics,
  CoordinationViolation,
} from "../../src/actor/coordinator-validator"

const MIN_PARALLEL_SPAWNS = 2
const PARALLEL_SPAWN_THRESHOLD_MS = 30_000

function detectSpawnPattern(spawns: SpawnEvent[]): { parallel: boolean; serialCount: number; parallelCount: number } {
  if (spawns.length < MIN_PARALLEL_SPAWNS) {
    return { parallel: false, serialCount: spawns.length, parallelCount: 0 }
  }

  const sorted = [...spawns].sort((a, b) => a.timestamp - b.timestamp)
  const intervals: number[] = []

  for (let i = 1; i < sorted.length; i++) {
    intervals.push(sorted[i].timestamp - sorted[i - 1].timestamp)
  }

  const avgInterval = intervals.reduce((a, b) => a + b, 0) / intervals.length

  if (avgInterval <= PARALLEL_SPAWN_THRESHOLD_MS) {
    return { parallel: true, serialCount: 0, parallelCount: spawns.length }
  }

  let parallelBursts = 0
  let serialCount = 0

  for (let i = 0; i < intervals.length; i++) {
    if (intervals[i] <= PARALLEL_SPAWN_THRESHOLD_MS) {
      parallelBursts++
    } else {
      serialCount++
    }
  }

  return {
    parallel: parallelBursts >= MIN_PARALLEL_SPAWNS,
    serialCount: serialCount + 1,
    parallelCount: spawns.length - serialCount,
  }
}

function calculateQualityScore(metrics: CoordinationMetrics): number {
  let score = 100

  if (metrics.parallelSpawns > 0 && metrics.serialSpawns === 0) {
    score = 100
  } else if (metrics.parallelSpawns > 0 && metrics.serialSpawns > 0) {
    score = 70
  } else if (metrics.serialSpawns > 0) {
    score = 50
  }

  score -= metrics.violations.filter((v) => v.severity === "error").length * 20
  score -= metrics.violations.filter((v) => v.severity === "warning").length * 10

  score = Math.max(0, Math.min(100, score))
  return score
}

interface MockCoordination {
  hasReplanned: boolean
  hasSynthesized: boolean
  statusChecks: number
  spawns: SpawnEvent[]
}

function generateViolations(
  coordination: MockCoordination,
  pattern: ReturnType<typeof detectSpawnPattern>,
): CoordinationViolation[] {
  const violations: CoordinationViolation[] = []

  if (coordination.hasReplanned && coordination.spawns.length === 0) {
    violations.push({
      type: "no_spawn_after_replan",
      message: "Coordinator replanned but did not spawn any subagents",
      timestamp: Date.now(),
      severity: "warning",
      suggestedFix: "Ensure the coordinator actually spawns subagents after creating a plan",
    })
  }

  if (coordination.spawns.length >= MIN_PARALLEL_SPAWNS && !pattern.parallel && coordination.hasReplanned) {
    violations.push({
      type: "serial_instead_of_parallel",
      message: `Detected serial execution (${pattern.serialCount} sequential spawns) instead of parallel (${pattern.parallelCount} parallel)`,
      timestamp: Date.now(),
      severity: "error",
      suggestedFix: "Use spawn with multiple parallel agents instead of sequentially calling run",
    })
  }

  if (coordination.spawns.length > 1 && !coordination.hasSynthesized) {
    violations.push({
      type: "synthesize_missing",
      message: "Multiple subagents spawned but synthesize was never called",
      timestamp: Date.now(),
      severity: "warning",
      suggestedFix: "Call synthesize to aggregate results from all subagents",
    })
  }

  if (coordination.spawns.length > 2 && coordination.statusChecks === 0) {
    violations.push({
      type: "status_not_checked",
      message: "Multiple subagents spawned but status was never checked",
      timestamp: Date.now(),
      severity: "warning",
      suggestedFix: "Use status/wait to track subagent progress and handle failures",
    })
  }

  return violations
}

describe("Spawn pattern detection", () => {
  test("detects parallel spawns when intervals are within threshold", () => {
    const baseTime = 1000
    const spawns: SpawnEvent[] = [
      { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "", timestamp: baseTime, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "", timestamp: baseTime + 100, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a3", agent: "explore", description: "", timestamp: baseTime + 200, parentActorID: "c1" },
    ]

    const pattern = detectSpawnPattern(spawns)
    expect(pattern.parallel).toBe(true)
    expect(pattern.parallelCount).toBe(3)
    expect(pattern.serialCount).toBe(0)
  })

  test("detects serial spawns when intervals exceed threshold", () => {
    const baseTime = 1000
    const spawns: SpawnEvent[] = [
      { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "", timestamp: baseTime, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "", timestamp: baseTime + 60_000, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a3", agent: "explore", description: "", timestamp: baseTime + 120_000, parentActorID: "c1" },
    ]

    const pattern = detectSpawnPattern(spawns)
    expect(pattern.parallel).toBe(false)
    expect(pattern.parallelCount).toBeLessThan(spawns.length)
  })

  test("handles single spawn as non-parallel", () => {
    const spawns: SpawnEvent[] = [
      { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
    ]

    const pattern = detectSpawnPattern(spawns)
    expect(pattern.parallel).toBe(false)
    expect(pattern.serialCount).toBe(1)
    expect(pattern.parallelCount).toBe(0)
  })

  test("handles mixed parallel and serial spawns", () => {
    const baseTime = 1000
    const spawns: SpawnEvent[] = [
      { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "", timestamp: baseTime, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "", timestamp: baseTime + 100, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a3", agent: "explore", description: "", timestamp: baseTime + 60_000, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a4", agent: "explore", description: "", timestamp: baseTime + 60_100, parentActorID: "c1" },
    ]

    const pattern = detectSpawnPattern(spawns)
    expect(pattern.parallel).toBe(true)
    expect(pattern.parallelCount).toBe(4)
  })
})

describe("Quality score calculation", () => {
  function createMetrics(parallelSpawns: number, serialSpawns: number, violations: CoordinationViolation[]): CoordinationMetrics {
    return {
      sessionID: "s1" as SessionID,
      coordinatorActorID: "c1",
      spawnCount: parallelSpawns + serialSpawns,
      parallelSpawns,
      serialSpawns,
      averageSpawnIntervalMs: 0,
      violations,
      qualityScore: 0,
      startedAt: Date.now(),
      isParallel: parallelSpawns > 0 && serialSpawns === 0,
      wasReplanned: false,
    }
  }

  test("calculates 100 score for pure parallel execution", () => {
    const metrics = createMetrics(3, 0, [])
    expect(calculateQualityScore(metrics)).toBe(100)
  })

  test("calculates 70 score for mixed parallel and serial", () => {
    const metrics = createMetrics(2, 1, [])
    expect(calculateQualityScore(metrics)).toBe(70)
  })

  test("calculates 50 score for pure serial execution", () => {
    const metrics = createMetrics(0, 3, [])
    expect(calculateQualityScore(metrics)).toBe(50)
  })

  test("deducts 20 points per error violation", () => {
    const metrics = createMetrics(0, 3, [
      { type: "serial_instead_of_parallel", message: "", timestamp: 0, severity: "error" },
    ])
    expect(calculateQualityScore(metrics)).toBe(30)
  })

  test("deducts 10 points per warning violation", () => {
    const metrics = createMetrics(0, 3, [
      { type: "synthesize_missing", message: "", timestamp: 0, severity: "warning" },
    ])
    expect(calculateQualityScore(metrics)).toBe(40)
  })

  test("score is bounded between 0 and 100", () => {
    const metrics = createMetrics(0, 3, [
      { type: "serial_instead_of_parallel", message: "", timestamp: 0, severity: "error" },
      { type: "serial_instead_of_parallel", message: "", timestamp: 0, severity: "error" },
      { type: "serial_instead_of_parallel", message: "", timestamp: 0, severity: "error" },
      { type: "serial_instead_of_parallel", message: "", timestamp: 0, severity: "error" },
      { type: "serial_instead_of_parallel", message: "", timestamp: 0, severity: "error" },
      { type: "serial_instead_of_parallel", message: "", timestamp: 0, severity: "error" },
    ])
    expect(calculateQualityScore(metrics)).toBe(0)
  })
})

describe("Violation generation", () => {
  test("generates no_spawn_after_replan violation", () => {
    const coordination: MockCoordination = {
      hasReplanned: true,
      hasSynthesized: false,
      statusChecks: 0,
      spawns: [],
    }

    const violations = generateViolations(coordination, { parallel: false, serialCount: 0, parallelCount: 0 })
    const violation = violations.find((v) => v.type === "no_spawn_after_replan")
    expect(violation).toBeDefined()
    expect(violation!.severity).toBe("warning")
  })

  test("generates serial_instead_of_parallel violation", () => {
    const coordination: MockCoordination = {
      hasReplanned: true,
      hasSynthesized: false,
      statusChecks: 0,
      spawns: [
        { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
        { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
      ],
    }

    const violations = generateViolations(coordination, { parallel: false, serialCount: 2, parallelCount: 0 })
    const violation = violations.find((v) => v.type === "serial_instead_of_parallel")
    expect(violation).toBeDefined()
    expect(violation!.severity).toBe("error")
  })

  test("generates synthesize_missing violation", () => {
    const coordination: MockCoordination = {
      hasReplanned: false,
      hasSynthesized: false,
      statusChecks: 1,
      spawns: [
        { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
        { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
      ],
    }

    const violations = generateViolations(coordination, { parallel: true, serialCount: 0, parallelCount: 2 })
    const violation = violations.find((v) => v.type === "synthesize_missing")
    expect(violation).toBeDefined()
    expect(violation!.severity).toBe("warning")
  })

  test("generates status_not_checked violation", () => {
    const coordination: MockCoordination = {
      hasReplanned: false,
      hasSynthesized: true,
      statusChecks: 0,
      spawns: [
        { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
        { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
        { sessionID: "s1" as SessionID, actorID: "a3", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
      ],
    }

    const violations = generateViolations(coordination, { parallel: true, serialCount: 0, parallelCount: 3 })
    const violation = violations.find((v) => v.type === "status_not_checked")
    expect(violation).toBeDefined()
    expect(violation!.severity).toBe("warning")
  })

  test("does not generate violations for proper coordination", () => {
    const coordination: MockCoordination = {
      hasReplanned: true,
      hasSynthesized: true,
      statusChecks: 1,
      spawns: [
        { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
        { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "", timestamp: 1000, parentActorID: "c1" },
      ],
    }

    const violations = generateViolations(coordination, { parallel: true, serialCount: 0, parallelCount: 2 })
    expect(violations.length).toBe(0)
  })
})

describe("Integration scenarios", () => {
  test("ideal coordinator pattern", () => {
    const baseTime = 1000
    const spawns: SpawnEvent[] = [
      { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "Module A", timestamp: baseTime, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "Module B", timestamp: baseTime + 50, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a3", agent: "explore", description: "Module C", timestamp: baseTime + 100, parentActorID: "c1" },
    ]

    const pattern = detectSpawnPattern(spawns)
    const coordination: MockCoordination = {
      hasReplanned: true,
      hasSynthesized: true,
      statusChecks: 2,
      spawns,
    }
    const violations = generateViolations(coordination, pattern)
    const metrics = createMetricsFromPattern(pattern, violations)
    const qualityScore = calculateQualityScore(metrics)

    expect(pattern.parallel).toBe(true)
    expect(violations.length).toBe(0)
    expect(qualityScore).toBe(100)
  })

  test("suboptimal coordinator pattern (serial execution)", () => {
    const baseTime = 1000
    const spawns: SpawnEvent[] = [
      { sessionID: "s1" as SessionID, actorID: "a1", agent: "explore", description: "Task 1", timestamp: baseTime, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a2", agent: "explore", description: "Task 2", timestamp: baseTime + 60_000, parentActorID: "c1" },
      { sessionID: "s1" as SessionID, actorID: "a3", agent: "explore", description: "Task 3", timestamp: baseTime + 120_000, parentActorID: "c1" },
    ]

    const pattern = detectSpawnPattern(spawns)
    const coordination: MockCoordination = {
      hasReplanned: true,
      hasSynthesized: false,
      statusChecks: 0,
      spawns,
    }
    const violations = generateViolations(coordination, pattern)
    const metrics = createMetricsFromPattern(pattern, violations)
    const qualityScore = calculateQualityScore(metrics)

    expect(pattern.parallel).toBe(false)
    expect(violations.some((v) => v.type === "serial_instead_of_parallel")).toBe(true)
    expect(qualityScore).toBeLessThan(50)
  })

  function createMetricsFromPattern(
    pattern: ReturnType<typeof detectSpawnPattern>,
    violations: CoordinationViolation[],
  ): CoordinationMetrics {
    return {
      sessionID: "s1" as SessionID,
      coordinatorActorID: "c1",
      spawnCount: pattern.parallelCount + pattern.serialCount,
      parallelSpawns: pattern.parallelCount,
      serialSpawns: pattern.serialCount,
      averageSpawnIntervalMs: 0,
      violations,
      qualityScore: 0,
      startedAt: Date.now(),
      isParallel: pattern.parallel,
      wasReplanned: true,
    }
  }
})
