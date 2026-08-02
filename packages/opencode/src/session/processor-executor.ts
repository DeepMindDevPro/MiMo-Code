import { Effect } from "effect"

export const DEFAULT_TIMEOUT_MS = 30_000

export interface ExecuteOptions {
  timeoutMs: number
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
