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

export function computeMetrics(
  results: ToolExecutionResult[],
  baselineDuration?: number,
): PerformanceMetrics {
  const totalDuration = results.reduce((sum, r) => sum + r.duration, 0)
  const durations = results.map((r) => r.duration)

  return {
    totalDuration,
    avgDuration: totalDuration / results.length,
    maxDuration: Math.max(...durations),
    minDuration: Math.min(...durations),
    successRate: results.filter((r) => r.ok).length / results.length,
    timeoutCount: results.filter((r) => r.timedOut).length,
    parallelSpeedup: baselineDuration
      ? baselineDuration / totalDuration
      : 1,
  }
}
