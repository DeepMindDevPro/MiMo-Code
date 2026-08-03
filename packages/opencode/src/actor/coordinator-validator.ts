import { Effect, Context, Layer } from "effect"
import { Bus } from "@/bus"
import { ActorRegistry } from "./registry"
import { ActorRegistered, CoordinatorReportGenerated } from "./events"
import type { SessionID } from "@/session/schema"
import { Log } from "@/util"
import { z } from "zod"

const COORDINATOR_AGENT_TYPE = "coordinator"

const log = Log.create({ service: "coordinator-validator" })

export interface SpawnEvent {
  sessionID: SessionID
  actorID: string
  agent: string
  description: string
  timestamp: number
  parentActorID?: string
}

export interface CoordinationMetrics {
  sessionID: SessionID
  coordinatorActorID: string
  spawnCount: number
  parallelSpawns: number
  serialSpawns: number
  averageSpawnIntervalMs: number
  violations: CoordinationViolation[]
  qualityScore: number
  startedAt: number
  completedAt?: number
  isParallel: boolean
  wasReplanned: boolean
}

export interface CoordinationViolation {
  type: "serial_instead_of_parallel" | "no_spawn_after_replan" | "synthesize_missing" | "status_not_checked"
  message: string
  timestamp: number
  severity: "warning" | "error"
  suggestedFix?: string
}

export interface CoordinatorReport {
  sessionID: SessionID
  coordinatorActorID: string
  isValidCoordination: boolean
  isParallel: boolean
  metrics: CoordinationMetrics
  violations: CoordinationViolation[]
  qualityScore: number
  recommendations: string[]
}

interface PendingCoordination {
  sessionID: SessionID
  coordinatorActorID: string
  spawns: SpawnEvent[]
  startedAt: number
  expectedParallelism: number
  hasReplanned: boolean
  hasSynthesized: boolean
  statusChecks: number
}

export interface Interface {
  readonly detectCoordinator: (sessionID: SessionID, agentType: string) => Effect.Effect<boolean>
  readonly recordSpawn: (event: SpawnEvent) => Effect.Effect<void>
  readonly markSynthesized: (sessionID: SessionID, coordinatorActorID: string) => Effect.Effect<void>
  readonly markStatusChecked: (sessionID: SessionID, coordinatorActorID: string) => Effect.Effect<void>
  readonly markReplanned: (sessionID: SessionID, coordinatorActorID: string) => Effect.Effect<void>
  readonly getMetrics: (sessionID: SessionID, coordinatorActorID: string) => Effect.Effect<CoordinationMetrics | undefined>
  readonly generateReport: (sessionID: SessionID, coordinatorActorID: string) => Effect.Effect<CoordinatorReport | undefined>
  readonly cleanup: (sessionID: SessionID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CoordinatorValidator") {}

const PARALLEL_SPAWN_THRESHOLD_MS = 30_000
const MIN_PARALLEL_SPAWNS = 2
const MAX_SERIAL_SPAWN_INTERVAL_MS = 120_000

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

export function generateAndPublishReport(
  sessionID: SessionID,
  coordinatorActorID: string,
  validatorService: Interface,
): Effect.Effect<CoordinatorReport | undefined, never, Bus.Service> {
  return Effect.gen(function* () {
    const report = yield* validatorService.generateReport(sessionID, coordinatorActorID)
    if (!report) return undefined

    log.info("Publishing coordinator report", {
      coordinatorActorID,
      qualityScore: report.qualityScore,
      isParallel: report.isParallel,
      violationCount: report.violations.length,
    })

    const bus = yield* Bus.Service
    yield* bus.publish(CoordinatorReportGenerated, {
      sessionID: report.sessionID,
      coordinatorActorID: report.coordinatorActorID,
      isValidCoordination: report.isValidCoordination,
      isParallel: report.isParallel,
      metrics: {
        session_id: report.metrics.sessionID,
        coordinator_actor_id: report.metrics.coordinatorActorID,
        spawn_count: report.metrics.spawnCount,
        parallel_spawns: report.metrics.parallelSpawns,
        serial_spawns: report.metrics.serialSpawns,
        average_spawn_interval_ms: report.metrics.averageSpawnIntervalMs,
        violations: report.metrics.violations.map((v) => ({
          type: v.type,
          message: v.message,
          timestamp: v.timestamp,
          severity: v.severity,
          suggested_fix: v.suggestedFix,
        })),
        quality_score: report.metrics.qualityScore,
        started_at: report.metrics.startedAt,
        completed_at: report.metrics.completedAt,
        is_parallel: report.metrics.isParallel,
        was_replanned: report.metrics.wasReplanned,
      },
      violations: report.violations.map((v) => ({
        type: v.type,
        message: v.message,
        timestamp: v.timestamp,
        severity: v.severity,
        suggested_fix: v.suggestedFix,
      })),
      qualityScore: report.qualityScore,
      recommendations: report.recommendations,
    })

    return report
  })
}

export const layer: Layer.Layer<Service, never, Bus.Service | ActorRegistry.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const registry = yield* ActorRegistry.Service

    const pendingCoordinations = new Map<string, PendingCoordination>()

    function getCoordinationKey(sessionID: SessionID, coordinatorActorID: string): string {
      return `${sessionID}:${coordinatorActorID}`
    }

    const detectCoordinator: Interface["detectCoordinator"] = Effect.fn("CoordinatorValidator.detectCoordinator")(
      function* (sessionID: SessionID, agentType: string) {
        return agentType === COORDINATOR_AGENT_TYPE
      },
    )

    const recordSpawn: Interface["recordSpawn"] = Effect.fn("CoordinatorValidator.recordSpawn")(function* (
      event: SpawnEvent,
    ) {
      if (!event.parentActorID) return

      const key = getCoordinationKey(event.sessionID, event.parentActorID)
      let coordination = pendingCoordinations.get(key)

      if (!coordination) {
        coordination = {
          sessionID: event.sessionID,
          coordinatorActorID: event.parentActorID,
          spawns: [],
          startedAt: Date.now(),
          expectedParallelism: 0,
          hasReplanned: false,
          hasSynthesized: false,
          statusChecks: 0,
        }
        pendingCoordinations.set(key, coordination)
        log.debug("New coordination detected", { key })
      }

      coordination.spawns.push(event)
      log.debug("Spawn recorded for coordination", {
        key,
        spawnCount: coordination.spawns.length,
        agent: event.agent,
      })
    })

    const markSynthesized: Interface["markSynthesized"] = Effect.fn("CoordinatorValidator.markSynthesized")(
      function* (sessionID: SessionID, coordinatorActorID: string) {
        const key = getCoordinationKey(sessionID, coordinatorActorID)
        const coordination = pendingCoordinations.get(key)
        if (coordination) {
          coordination.hasSynthesized = true
          log.debug("Synthesized marked for coordination", { key })
        }
      },
    )

    const markStatusChecked: Interface["markStatusChecked"] = Effect.fn(
      "CoordinatorValidator.markStatusChecked",
    )(function* (sessionID: SessionID, coordinatorActorID: string) {
      const key = getCoordinationKey(sessionID, coordinatorActorID)
      const coordination = pendingCoordinations.get(key)
      if (coordination) {
        coordination.statusChecks++
        log.debug("Status check recorded for coordination", { key, count: coordination.statusChecks })
      }
    })

    const markReplanned: Interface["markReplanned"] = Effect.fn("CoordinatorValidator.markReplanned")(
      function* (sessionID: SessionID, coordinatorActorID: string) {
        const key = getCoordinationKey(sessionID, coordinatorActorID)
        const coordination = pendingCoordinations.get(key)
        if (coordination) {
          coordination.hasReplanned = true
          log.debug("Replanned marked for coordination", { key })
        }
      },
    )

    const getMetrics: Interface["getMetrics"] = Effect.fn("CoordinatorValidator.getMetrics")(
      function* (sessionID: SessionID, coordinatorActorID: string) {
        const key = getCoordinationKey(sessionID, coordinatorActorID)
        const coordination = pendingCoordinations.get(key)
        if (!coordination) return undefined

        const pattern = detectSpawnPattern(coordination.spawns)
        const violations = generateViolations(coordination, pattern)
        const metrics: CoordinationMetrics = {
          sessionID: coordination.sessionID,
          coordinatorActorID: coordination.coordinatorActorID,
          spawnCount: coordination.spawns.length,
          parallelSpawns: pattern.parallelCount,
          serialSpawns: pattern.serialCount,
          averageSpawnIntervalMs:
            coordination.spawns.length > 1
              ? (coordination.spawns[coordination.spawns.length - 1].timestamp -
                  coordination.spawns[0].timestamp) /
                (coordination.spawns.length - 1)
              : 0,
          violations,
          qualityScore: 0,
          startedAt: coordination.startedAt,
          isParallel: pattern.parallel,
          wasReplanned: coordination.hasReplanned,
        }
        metrics.qualityScore = calculateQualityScore(metrics)
        return metrics
      },
    )

    const generateReport: Interface["generateReport"] = Effect.fn("CoordinatorValidator.generateReport")(
      function* (sessionID: SessionID, coordinatorActorID: string) {
        const key = getCoordinationKey(sessionID, coordinatorActorID)
        const coordination = pendingCoordinations.get(key)
        if (!coordination) return undefined

        const metrics = yield* getMetrics(sessionID, coordinatorActorID)
        if (!metrics) return undefined

        const isValidCoordination = metrics.spawnCount > 0 && metrics.qualityScore >= 50

        const recommendations = generateRecommendations(metrics)

        return {
          sessionID,
          coordinatorActorID,
          isValidCoordination,
          isParallel: metrics.isParallel,
          metrics,
          violations: metrics.violations,
          qualityScore: metrics.qualityScore,
          recommendations,
        }
      },
    )

    const cleanup: Interface["cleanup"] = Effect.fn("CoordinatorValidator.cleanup")(function* (
      sessionID: SessionID,
    ) {
      for (const key of pendingCoordinations.keys()) {
        if (key.startsWith(`${sessionID}:`)) {
          pendingCoordinations.delete(key)
          log.debug("Cleaned up coordination", { key })
        }
      }
    })

    yield* bus.subscribeCallback(ActorRegistered, (event) => {
      Effect.runFork(
        recordSpawn({
          sessionID: event.properties.sessionID,
          actorID: event.properties.actorID,
          agent: event.properties.agent,
          description: event.properties.description,
          timestamp: Date.now(),
          parentActorID: event.properties.parentActorID,
        }),
      )
    })

    return {
      detectCoordinator,
      recordSpawn,
      markSynthesized,
      markStatusChecked,
      markReplanned,
      getMetrics,
      generateReport,
      cleanup,
    }
  }),
)

function generateViolations(coordination: PendingCoordination, pattern: ReturnType<typeof detectSpawnPattern>): CoordinationViolation[] {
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
      suggestedFix:
        "Use spawn with multiple parallel agents instead of sequentially calling run. Example:\n```json\n{\"operation\":{\"action\":\"spawn\", ...}}\n{\"operation\":{\"action\":\"spawn\", ...}}\n```",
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

function generateRecommendations(metrics: CoordinationMetrics): string[] {
  const recommendations: string[] = []

  if (!metrics.isParallel && metrics.parallelSpawns === 0 && metrics.serialSpawns > 0) {
    recommendations.push(
      "Consider using parallel spawns with the actor tool for independent tasks. Use spawn (not run) to start subagents in background.",
    )
  }

  if (metrics.violations.some((v) => v.type === "synthesize_missing")) {
    recommendations.push("Always call synthesize after spawning multiple subagents to aggregate their results.")
  }

  if (metrics.violations.some((v) => v.type === "status_not_checked")) {
    recommendations.push("Use actor status to track long-running subagents and handle timeouts/failures.")
  }

  if (metrics.qualityScore >= 90) {
    recommendations.push("Excellent coordination pattern detected. Keep using parallel spawning for independent tasks.")
  } else if (metrics.qualityScore >= 70) {
    recommendations.push("Good coordination. Minor improvements possible - consider checking status for better observability.")
  } else if (metrics.qualityScore >= 50) {
    recommendations.push(
      "Coordination needs improvement. Review the violations above and consider using parallel spawns for independent tasks.",
    )
  } else {
    recommendations.push(
      "Poor coordination pattern detected. This may indicate the coordinator is not following the coordination protocol. " +
        "Verify the coordinator agent prompt is being followed correctly.",
    )
  }

  return recommendations
}
