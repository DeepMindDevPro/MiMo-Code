export interface PerformanceMetrics {
  totalDuration: number
  avgDuration: number
  maxDuration: number
  minDuration: number
  successRate: number
  timeoutCount: number
  parallelSpeedup: number
}

export interface ToolExecutionResult {
  ok: boolean
  duration: number
  timedOut?: boolean
}

export interface ParallelMetricsOptions {
  maxConcurrency: number
  actualDuration: number
}

export function computeMetrics(
  results: ToolExecutionResult[],
  options?: ParallelMetricsOptions,
): PerformanceMetrics {
  const totalDuration = results.reduce((sum, r) => sum + r.duration, 0)
  const durations = results.map((r) => r.duration)
  const successCount = results.filter((r) => r.ok).length

  let parallelSpeedup = 1
  if (options) {
    const theoreticalSequential = totalDuration
    const theoreticalParallel = Math.ceil(results.length / options.maxConcurrency) * (totalDuration / results.length)
    parallelSpeedup = options.actualDuration > 0
      ? theoreticalSequential / options.actualDuration
      : 1
  }

  return {
    totalDuration,
    avgDuration: totalDuration / results.length,
    maxDuration: Math.max(...durations),
    minDuration: Math.min(...durations),
    successRate: successCount / results.length,
    timeoutCount: results.filter((r) => r.timedOut).length,
    parallelSpeedup,
  }
}
