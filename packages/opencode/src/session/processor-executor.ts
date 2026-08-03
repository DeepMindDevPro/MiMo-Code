import { Effect } from "effect"
import type { ProposedToolCall } from "./processor"

export const DEFAULT_TIMEOUT_MS = 30_000

export interface ExecuteOptions {
  timeoutMs: number
}

export interface ParallelExecuteOptions {
  maxConcurrency: number
  timeoutMs: number
}

export interface ParallelExecuteResult {
  toolCallId: string
  ok: boolean
  output?: any
  error?: unknown
  duration: number
}

export function executeWithTimeout<T, E>(
  effect: Effect.Effect<T, E>,
  options: ExecuteOptions,
): Effect.Effect<T, E | Error> {
  return Effect.timeoutOrElse(effect, {
    duration: options.timeoutMs,
    orElse: () => Effect.fail(new Error(`Operation timed out after ${options.timeoutMs}ms`)),
  })
}

export function executeToolParallel(
  calls: ProposedToolCall[],
  tools: Record<string, { execute?: Function }>,
  options: ParallelExecuteOptions,
  abortSignal: AbortSignal,
  messages?: any[],
): Effect.Effect<ParallelExecuteResult[]> {
  const { maxConcurrency, timeoutMs } = options

  return Effect.gen(function* () {
    const results: ParallelExecuteResult[] = []

    for (let i = 0; i < calls.length; i += maxConcurrency) {
      const batch = calls.slice(i, i + maxConcurrency)

      const batchResults = yield* Effect.all(
        batch.map((call) =>
          executeSingle(call, tools, timeoutMs, abortSignal, messages),
        ),
        { concurrency: "unbounded" },
      )

      results.push(...batchResults)
    }

    return results
  })
}

function executeSingle(
  call: ProposedToolCall,
  tools: Record<string, { execute?: Function }>,
  timeoutMs: number,
  abortSignal: AbortSignal,
  messages?: any[],
): Effect.Effect<ParallelExecuteResult> {
  const startTime = Date.now()

  return Effect.gen(function* () {
    const tool = tools[call.toolName]

    if (!tool?.execute) {
      return {
        toolCallId: call.toolCallId,
        ok: false,
        error: new Error(`Tool "${call.toolName}" has no executor`),
        duration: Date.now() - startTime,
      }
    }

    const outcome = yield* Effect.tryPromise({
      try: () =>
        tool.execute!(call.input, {
          toolCallId: call.toolCallId,
          messages: messages ?? [],
          abortSignal,
        }),
      catch: (e) => e,
    }).pipe(
      Effect.timeout(timeoutMs),
      Effect.map((output) => ({ ok: true as const, output })),
      Effect.catch((e) =>
        Effect.succeed({
          ok: false as const,
          error: e,
        }),
      ),
    )

    return {
      toolCallId: call.toolCallId,
      ok: outcome.ok,
      output: outcome.ok ? outcome.output : undefined,
      error: outcome.ok ? undefined : outcome.error,
      duration: Date.now() - startTime,
    }
  })
}
