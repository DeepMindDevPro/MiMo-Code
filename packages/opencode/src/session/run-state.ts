import { EffectLogger, InstanceState } from "@/effect"
import { Runner } from "@/effect"
import { Cause, Effect, Layer, Scope, Context, Option } from "effect"
import * as Session from "./session"
import { MessageV2 } from "./message-v2"
import { SessionID } from "./schema"
import { SessionStatus } from "./status"

// 网络错误模式列表 - 用于自动恢复
const NETWORK_ERROR_PATTERNS = [
  "empty-sse-stream",
  "upstream 200 with 0 SSE bytes",
  "operation timeout",
  "operation timed out",
  "connection reset",
  "socket hang up",
  "ETIMEDOUT",
  "ECONNRESET",
  "econnreset",
  "etimedout",
  "network connection was lost",
  "failed to fetch",
  "aborted",
]

// 自动恢复配置
const AUTO_RETRY_MAX_ATTEMPTS = 3
const AUTO_RETRY_BASE_DELAY_MS = 2000
const AUTO_RETRY_MAX_DELAY_MS = 30000

function isNetworkError(error: unknown): boolean {
  if (!error) return false
  const message = String(error instanceof Error ? error.message : error).toLowerCase()
  return NETWORK_ERROR_PATTERNS.some((pattern) => message.includes(pattern.toLowerCase()))
}

function computeRetryDelay(attempt: number): number {
  const delay = AUTO_RETRY_BASE_DELAY_MS * Math.pow(2, attempt)
  const jitter = 1 + (Math.random() * 0.3 - 0.15)
  return Math.min(Math.floor(delay * jitter), AUTO_RETRY_MAX_DELAY_MS)
}

export interface Interface {
  readonly assertNotBusy: (sessionID: SessionID) => Effect.Effect<void>
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly cancelActor: (sessionID: SessionID, agentID: string) => Effect.Effect<void>
  readonly ensureRunning: (
    sessionID: SessionID,
    agentID: string,
    onInterrupt: Effect.Effect<MessageV2.WithParts>,
    work: Effect.Effect<MessageV2.WithParts>,
  ) => Effect.Effect<MessageV2.WithParts>
  readonly startShell: (
    sessionID: SessionID,
    onInterrupt: Effect.Effect<MessageV2.WithParts>,
    work: Effect.Effect<MessageV2.WithParts>,
  ) => Effect.Effect<MessageV2.WithParts>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRunState") {}

const runnerKey = (sessionID: SessionID, agentID: string) => `${sessionID}:${agentID}`

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const status = yield* SessionStatus.Service
    const elog = EffectLogger.create({ service: "SessionRunState" })

    const state = yield* InstanceState.make(
      Effect.fn("SessionRunState.state")(function* () {
        const scope = yield* Scope.Scope
        const runners = new Map<string, Runner.Runner<MessageV2.WithParts>>()
        yield* Effect.addFinalizer(
          Effect.fnUntraced(function* () {
            yield* Effect.forEach(runners.values(), (runner) => runner.cancel, {
              concurrency: "unbounded",
              discard: true,
            })
            runners.clear()
          }),
        )
        return { runners, scope }
      }),
    )

    const runner = Effect.fn("SessionRunState.runner")(function* (
      sessionID: SessionID,
      agentID: string,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
    ) {
      const key = runnerKey(sessionID, agentID)
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(key)
      if (existing) return existing
      const isMain = agentID === "main"
      const next = Runner.make<MessageV2.WithParts>(data.scope, {
        label: key,
        onReentryWarn: (info) => elog.warn("runner-reentry", info),
        onIdle: isMain
          ? Effect.gen(function* () {
              data.runners.delete(key)
              yield* status.set(sessionID, { type: "idle" })
            })
          : Effect.sync(() => {
              data.runners.delete(key)
            }),
        onBusy: isMain ? status.set(sessionID, { type: "busy" }) : Effect.void,
        onInterrupt,
        busy: () => {
          throw new Session.BusyError(sessionID)
        },
      })
      data.runners.set(key, next)
      return next
    })

    const assertNotBusy = Effect.fn("SessionRunState.assertNotBusy")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(runnerKey(sessionID, "main"))
      if (existing?.busy) throw new Session.BusyError(sessionID)
    })

    const cancel = Effect.fn("SessionRunState.cancel")(function* (sessionID: SessionID) {
      const key = runnerKey(sessionID, "main")
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(key)
      if (!existing || !existing.busy) {
        yield* status.set(sessionID, { type: "idle" })
        return
      }
      yield* existing.cancel
    })

    const cancelActor = Effect.fn("SessionRunState.cancelActor")(function* (sessionID: SessionID, agentID: string) {
      const key = runnerKey(sessionID, agentID)
      const data = yield* InstanceState.get(state)
      const existing = data.runners.get(key)
      if (!existing || !existing.busy) return
      yield* existing.cancel
    })

    const ensureRunning = Effect.fn("SessionRunState.ensureRunning")(function* (
      sessionID: SessionID,
      agentID: string,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
      work: Effect.Effect<MessageV2.WithParts>,
    ) {
      let lastError: unknown
      for (let attempt = 0; attempt <= AUTO_RETRY_MAX_ATTEMPTS; attempt++) {
        // Re-fetch runner each iteration — onIdle may have deleted it from
        // the Map during backoff sleep, and reusing a stale `r` reference
        // causes the retry race (§6.6.2: "Runner retry/cancel race").
        const r = yield* runner(sessionID, agentID, onInterrupt)
        try {
          const result = yield* r.ensureRunning(work).pipe(
            Effect.timeout("15 minutes"),
            Effect.exit,
            Effect.flatMap((exit) =>
              exit._tag === "Success"
                ? Effect.succeed(exit.value)
                : Effect.gen(function* () {
                    const err = Option.getOrUndefined(
                      Cause.findErrorOption(exit.cause),
                    ) as { message?: unknown } | undefined
                    if (
                      Cause.hasFails(exit.cause) &&
                      typeof err?.message === "string" &&
                      err.message.includes("timed out")
                    ) {
                      yield* Effect.logDebug("ensureRunning timed out, abandoning wait (R3: no interrupt)", {
                        sessionID,
                        agentID,
                        attempt: attempt + 1,
                      })
                      // R3 (§6.6.2): abandon the wait, do NOT cancel the runner.
                      // The work fiber stays alive; a future wake can re-attach.
                      throw new Error("ensureRunning timed out after 15 minutes")
                    }
                    return yield* Effect.failCause(exit.cause)
                  }),
            ),
          )
          return result
        } catch (e) {
          lastError = e
          if (!isNetworkError(e)) {
            throw e
          }
          if (attempt >= AUTO_RETRY_MAX_ATTEMPTS) {
            throw lastError
          }
          const delay = computeRetryDelay(attempt)
          yield* Effect.logDebug("network error detected, auto-retry", {
            sessionID,
            agentID,
            attempt: attempt + 1,
            maxAttempts: AUTO_RETRY_MAX_ATTEMPTS,
            delayMs: delay,
            error: String(e).slice(0, 80),
          })
          yield* Effect.sleep(delay)
        }
      }
      throw lastError
    })

    const startShell = Effect.fn("SessionRunState.startShell")(function* (
      sessionID: SessionID,
      onInterrupt: Effect.Effect<MessageV2.WithParts>,
      work: Effect.Effect<MessageV2.WithParts>,
    ) {
      return yield* (yield* runner(sessionID, "main", onInterrupt)).startShell(work)
    })

    return Service.of({ assertNotBusy, cancel, cancelActor, ensureRunning, startShell } as unknown as Interface)
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(SessionStatus.defaultLayer))

export * as SessionRunState from "./run-state"
