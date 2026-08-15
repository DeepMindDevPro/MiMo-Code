import { Context, Effect, Layer, Ref, Exit, Clock, Fiber, Stream, Option } from "effect"
import { Bus } from "@/bus"
import { SessionID } from "@/session/schema"
import { HarnessPhaseChanged, WakeLatched, ExternalTrigger } from "./harness-events"
import { InboxArrived } from "@/actor/events"
import { MaintenanceTaskRegistry } from "./maintenance-task"
import { GoalCheckpoint, runIfProvided } from "./harness-goal"
import { sessionPromptRef, inboxServiceRef } from "@/inbox/inbox-ref"
import { ActorRegistry } from "@/actor/registry"
import { Database, eq, and, isNull, sql } from "@/storage"
import { InboxTable } from "@/inbox/inbox.sql"

/**
 * T1: HarnessLoop (§4.2). A persistent-agent supervisor: wake() latches or
 * kicks; kick() runs the agent loop under `Effect.exit` (covers fail + die,
 * the orDie path §4.2), with a circuit breaker (10 consecutive fails → dead)
 * and a health-check fiber (backoff 60→120→240s, cap 16min) that probes and
 * revives. TOCTOU: wake sets the latch BEFORE checking phase; kick re-checks
 * the latch before committing idle — so a spurious latch is always consumed.
 *
 * P0 skeleton scope: the wake/kick/breaker/health-check mechanics with an
 * injectable RunLoop (tests pass a fake; production wires prompt.ts later).
 * Bus subscriptions (steps 5-6: ExternalTrigger → wake + InboxArrived → wake)
 * are wired in the layer init. Webhook-actor registration (step 7) and
 * startup compensation scan (§4.5) land with T5/P2 (needs claimed_at).
 */

/**
 * Injectable timing/limits config so tests can drive the health-check backoff
 * and circuit breaker without waiting 60s. Production values: base=60s,
 * cap=16min, threshold=10, wakeSources=100.
 */
export interface HarnessConfig {
  readonly circuitBreakerThreshold: number
  readonly healthCheckBaseMs: number
  readonly healthCheckCapMs: number
  readonly wakeSourcesMax: number
}

export class HarnessConfigService extends Context.Service<HarnessConfigService, HarnessConfig>()(
  "@opencode/HarnessConfig",
) {}

export const productionHarnessConfigLayer = Layer.succeed(HarnessConfigService, {
  circuitBreakerThreshold: 10,
  healthCheckBaseMs: 60_000,
  healthCheckCapMs: 16 * 60_000,
  wakeSourcesMax: 100,
})

/** Harness agent IDs — InboxArrived subscription only wakes these. */
const HARNESS_ACTORS = new Set(["main", "webhook", "initializer", "coding"])

/**
 * R4 (§6.6.2) — single-instance constraint. The HarnessLoop assumes ONE
 * process owns a session's harness entry (TUI and headless must not run
 * concurrently against the same project DB). Enforced at instance startup
 * (port/lockfile check) in the instance layer; a DB-backed `harness_lease`
 * table lands in P3 for multi-host safety. This module holds the invariant
 * in-process: the entry Map is process-local, so cross-process writes to
 * the same session would race — the caller must guarantee single-instance.
 */

export type Phase = "idle" | "running" | "maintenance" | "dead"

export interface WakeInput {
  readonly sessionID: SessionID
  readonly agentID: string
  readonly source: string
  readonly message?: string
}

export interface RunLoopInput {
  readonly sessionID: SessionID
  readonly agentID: string
  readonly message?: string
}

/** Injectable agent-loop runner. Tests inject a fake; production wires prompt.ts.
 * Return value: `"cancelled"` when the turn ended via user/plugin cancel
 * (§4.2: cancel-idle skips maintenance; inbox pending rows stay put),
 * `void` otherwise. */
export class RunLoop extends Context.Service<RunLoop, (input: RunLoopInput) => Effect.Effect<void | "cancelled">>()(
  "@opencode/HarnessRunLoop",
) {}

/** Injectable "has pending work" predicate (R2 shim, §6.6.2). Default layer
 * wires a DB count query; tests inject a constant. kick uses it to skip empty
 * turns (no pending + no latch → idle, no runLoop call). */
export class HasPending extends Context.Service<
  HasPending,
  (input: RunLoopInput) => Effect.Effect<boolean>
>()("@opencode/HarnessHasPending") {}

interface HarnessEntry {
  phase: Phase
  consecutiveFailures: number
  wakeLatch: WakeInput | null
  fiber: Fiber.Fiber<void, unknown> | null
  lastHealthCheck: number
  wakeSources: string[]
}

const keyOf = (sessionID: SessionID, agentID: string) => `${sessionID}::${agentID}`

const freshEntry = (): HarnessEntry => ({
  phase: "idle",
  consecutiveFailures: 0,
  wakeLatch: null,
  fiber: null,
  lastHealthCheck: 0,
  wakeSources: [],
})

export interface HarnessLoopInterface {
  readonly wake: (input: WakeInput) => Effect.Effect<void>
  readonly getPhase: (sessionID: SessionID, agentID: string) => Effect.Effect<Phase>
  readonly isWakeLatched: (sessionID: SessionID, agentID: string) => Effect.Effect<boolean>
}

export class HarnessLoop extends Context.Service<HarnessLoop, HarnessLoopInterface>()(
  "@opencode/HarnessLoop",
) {}

type HEff<A = void> = Effect.Effect<A, never, RunLoop | HasPending | MaintenanceTaskRegistry | Bus.Service>

const now = Effect.map(Clock.currentTimeMillis, (n) => Number(n))
const phaseEvt = (input: { sessionID: SessionID; agentID: string }, phase: Phase, source?: string) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const at = yield* now
    yield* bus.publish(HarnessPhaseChanged, {
      sessionID: input.sessionID,
      agentID: input.agentID,
      phase,
      at,
      ...(source ? { source } : {}),
    })
  })

export const layer = Layer.effect(HarnessLoop, Effect.gen(function* () {
  const entriesRef = yield* Ref.make<Map<string, HarnessEntry>>(new Map())
  const cfg = yield* Effect.serviceOption(HarnessConfigService)
  const config: HarnessConfig = Option.match(cfg, {
    onNone: () => ({ circuitBreakerThreshold: 10, healthCheckBaseMs: 60_000, healthCheckCapMs: 16 * 60_000, wakeSourcesMax: 100 }),
    onSome: (c) => c,
  })
  // P2+.3 (§4.8-2): optional goal idle-checkpoint. Resolved via
  // serviceOption so compositions without the goal wiring (existing tests,
  // minimal setups) stay valid — absent simply means no goal continuation.
  const goalCheckpoint = yield* Effect.serviceOption(GoalCheckpoint)

  const getEntry = (sessionID: SessionID, agentID: string): Effect.Effect<HarnessEntry> =>
    Effect.gen(function* () {
      const store = yield* Ref.get(entriesRef)
      const k = keyOf(sessionID, agentID)
      let entry = store.get(k)
      if (!entry) {
        entry = freshEntry()
        store.set(k, entry)
      }
      return entry
    })

  function wake(input: WakeInput): HEff {
    return Effect.gen(function* () {
      const entry = yield* getEntry(input.sessionID, input.agentID)
      entry.wakeSources.push(input.source)
      if (entry.wakeSources.length > config.wakeSourcesMax) entry.wakeSources.shift()
      switch (entry.phase) {
        case "idle": {
          // trigger wake: fork kick directly. Do NOT latch — the trigger is
          // consumed by this kick's own runLoop; latching it would make the
          // exit re-check spuriously re-run (runLoop drains the inbox, which
          // holds the actual message).
          entry.phase = "running"
          yield* phaseEvt(input, "running", input.source)
          const f = yield* Effect.forkDetach(kick(input))
          entry.fiber = f
          break
        }
        case "running":
        case "maintenance":
        case "dead":
          // concurrent wake: latch as a "re-run" signal; kick's exit re-check
          // consumes it (single-slot — overwritten wakes collapse to one
          // re-run, which drains all queued inbox messages; zero loss there).
          entry.wakeLatch = input
          yield* (yield* Bus.Service).publish(WakeLatched, {
            sessionID: input.sessionID,
            agentID: input.agentID,
            source: input.source,
          })
          break
      }
    })
  }

  function kick(input: WakeInput): HEff {
    return Effect.gen(function* () {
      const runLoop = yield* RunLoop
      const hasPending = yield* HasPending
      while (true) {
        const entry = yield* getEntry(input.sessionID, input.agentID)
        if (entry.phase !== "running") {
          entry.phase = "running"
          yield* phaseEvt(input, "running", "kick")
        }
        // R2 (§6.6.2): no empty turns — if nothing pending and nothing
        // latched, go straight to idle without calling runLoop.
        const pending = yield* hasPending(input)
        if (!pending && !entry.wakeLatch) {
          entry.phase = "idle"
          entry.fiber = null
          yield* phaseEvt(input, "idle", "kick")
          return
        }
        const exit = yield* runLoop(input).pipe(Effect.exit)
        // §4.2 cancel-idle: a turn ended by user/plugin cancel must NOT run
        // maintenance this round (the session is mid-flight interrupted; the
        // inbox pending rows stay unclaimed so the next wake re-drains them).
        const wasCancelled = Exit.isSuccess(exit) && exit.value === "cancelled"
        if (Exit.isSuccess(exit)) {
          entry.consecutiveFailures = 0
        } else {
          entry.consecutiveFailures += 1
            if (entry.consecutiveFailures >= config.circuitBreakerThreshold) {
            entry.phase = "dead"
            entry.fiber = null
            yield* phaseEvt(input, "dead", "circuit_breaker")
            yield* Effect.forkDetach(healthCheck(input))
            return
          }
        }
        if (!wasCancelled) {
          entry.phase = "maintenance"
          yield* phaseEvt(input, "maintenance", "kick")
          // T6 (§4.2): run maintenance tasks with failure isolation
          const registry = yield* MaintenanceTaskRegistry
          yield* registry.runAll(input.sessionID, input.agentID)
          // P2+.3 (§4.8-2): idle checkpoint — after maintenance, before
          // committing to idle. Reserves the next goal driver round and
          // injects the <goal_round> turn prompt; a successful injection
          // latches a goal_round wake so the loop continues into the goal
          // turn instead of going idle.
          const goalInjected = yield* runIfProvided(goalCheckpoint, {
            sessionID: input.sessionID,
            agentID: input.agentID,
          })
          if (goalInjected && !entry.wakeLatch) {
            // The injected row usually already latched a wake via the
            // InboxArrived subscription; latch directly when it didn't
            // (test environments without bus subscriptions).
            entry.wakeLatch = {
              sessionID: input.sessionID,
              agentID: input.agentID,
              source: "goal_round",
            }
          }
        }
        if (entry.wakeLatch) {
          entry.wakeLatch = null
          entry.phase = "running"
          yield* phaseEvt(input, "running", "latch_replay")
          continue
        }
        entry.phase = "idle"
        entry.fiber = null
        yield* phaseEvt(input, "idle", "kick")
        return
      }
    })
  }

  function healthCheck(input: WakeInput): HEff {
    return Effect.gen(function* () {
      const runLoop = yield* RunLoop
      let delay = config.healthCheckBaseMs
      while (true) {
        yield* Effect.sleep(delay)
        const store = yield* Ref.get(entriesRef)
        const entry = store.get(keyOf(input.sessionID, input.agentID))
        if (!entry || entry.phase !== "dead") return
        const exit = yield* runLoop(input).pipe(Effect.exit)
        if (Exit.isSuccess(exit)) {
          entry.consecutiveFailures = 0
          entry.phase = "idle"
          yield* phaseEvt(input, "idle", "health_check")
          if (entry.wakeLatch) {
            const w = entry.wakeLatch
            entry.wakeLatch = null
            yield* wake(w)
          }
          return
        }
        delay = Math.min(delay * 2, config.healthCheckCapMs)
      }
    })
  }

  const getPhase = (sessionID: SessionID, agentID: string): Effect.Effect<Phase> =>
    Effect.gen(function* () {
      const entry = yield* getEntry(sessionID, agentID)
      return entry.phase
    })

  const isWakeLatched = (sessionID: SessionID, agentID: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const entry = yield* getEntry(sessionID, agentID)
      return entry.wakeLatch !== null
    })

  return HarnessLoop.of({ wake, getPhase, isWakeLatched } as unknown as HarnessLoopInterface)
}))

/**
 * Bus subscriptions (§4.2 steps 5-6). Wires ExternalTrigger → wake('webhook')
 * and InboxArrived → wake(agentID) for harness actors. Separated from the
 * layer body so the HarnessLoop layer stays R=never (tests build it without
 * needing to resolve RunLoop/HasPending as layer-level deps). Production
 * startup calls this after the HarnessLoop + Bus layers are built.
 *
 * Step 5 (ExternalTrigger): the payload is FIRST landed durably in the
 * webhook actor's inbox (get-or-create the actor — session creation only
 * registers "main", and Inbox.send's ESRCH check requires the receiver row).
 * kick()'s R2 hasPending gate counts unclaimed inbox rows — without this row
 * the wake is skipped and the trigger is silently lost. The send itself
 * publishes InboxArrived, which the step-6 subscription below turns into the
 * actual wake (HarnessLoop is the sole wake coordinator). A direct wake is
 * kept ONLY as a fallback for when the durable path is unavailable (inbox
 * service not wired / send failed) — the payload then rides input.message.
 *
 * Step 6 (InboxArrived): HarnessLoop becomes the sole wake coordinator —
 * inbox.send() publishes InboxArrived, and this subscription is the single
 * entry point for inbox-driven wakes. Non-harness actors are filtered out.
 */
export const startBusSubscriptions: Effect.Effect<
  void,
  never,
  HarnessLoop | Bus.Service | ActorRegistry.Service
> = Effect.gen(function* () {
    const harness = yield* HarnessLoop
    const bus = yield* Bus.Service
    const actorReg = yield* ActorRegistry.Service

    yield* Effect.forkDetach(
      bus.subscribe(ExternalTrigger).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const p = event.properties
            if (!p.sessionID) return
            const msg = JSON.stringify({
              triggerType: p.triggerType,
              payload: p.payload,
              repository: p.repository,
              branch: p.branch,
              commitSha: p.commitSha,
            })
            // FIX: durable inbox landing BEFORE any wake. hasPending (R2)
            // counts unclaimed InboxTable rows for the receiver — a bare
            // wake with no row is skipped and the trigger lost.
            const inboxSvc = inboxServiceRef.current
            let landed = false
            if (inboxSvc) {
              // ESRCH (B3): get-or-create the webhook actor. Session create
              // only registers "main"; the webhook actor is a harness-native
              // receiver (restricted locked agent, §4.6 R1).
              const existing = yield* actorReg.get(p.sessionID, "webhook")
              if (!existing) {
                yield* actorReg
                  .register({
                    sessionID: p.sessionID,
                    actorID: "webhook",
                    mode: "main",
                    parentActorID: undefined,
                    agent: "webhook",
                    description: "webhook agent (external trigger receiver)",
                    contextMode: "full",
                    contextWatermark: undefined,
                    background: false,
                    lifecycle: "persistent",
                    tools: "INHERIT",
                  })
                  .pipe(Effect.ignore)
              }
              const sendExit = yield* inboxSvc
                .send({
                  receiverSessionID: p.sessionID,
                  receiverActorID: "webhook",
                  content: msg,
                  type: "external_trigger",
                  target: "next-turn",
                })
                .pipe(Effect.exit)
              if (Exit.isSuccess(sendExit)) {
                landed = true
              } else {
                yield* Effect.logError("ExternalTrigger inbox.send failed", {
                  cause: String(sendExit.cause),
                  sessionID: p.sessionID,
                })
              }
            } else {
              yield* Effect.logWarning(
                "ExternalTrigger: inbox service unavailable — falling back to direct wake",
                { sessionID: p.sessionID },
              )
            }
            if (landed) return // InboxArrived subscription performs the wake.
            const exit = yield* harness
              .wake({
                sessionID: p.sessionID,
                agentID: "webhook",
                source: "external_trigger",
                message: msg,
              })
              .pipe(Effect.exit)
            if (Exit.isFailure(exit)) {
              yield* Effect.logError("ExternalTrigger wake failed", { cause: String(exit.cause) })
            }
          }),
        ),
      ),
    )

    yield* Effect.forkDetach(
      bus.subscribe(InboxArrived).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const p = event.properties
            if (!HARNESS_ACTORS.has(p.receiverActorID)) return
            const exit = yield* harness
              .wake({
                sessionID: p.receiverSessionID,
                agentID: p.receiverActorID,
                source: "inbox_arrived",
              })
              .pipe(Effect.exit)
            if (Exit.isFailure(exit)) {
              yield* Effect.logError("InboxArrived wake failed", { cause: String(exit.cause) })
            }
          }),
        ),
      ),
    )
  })

/**
 * Production RunLoop layer — bridges HarnessLoop's injectable RunLoop to the
 * real session prompt loop via the late-bound `sessionPromptRef`. Built after
 * SessionPrompt.layer populates the ref. If the ref is unset (early init or
 * test fixtures), returns a no-op Effect with a warning log.
 */
export const productionRunLoopLayer = Layer.succeed(RunLoop, (input: RunLoopInput) => {
  const ref = sessionPromptRef.current
  if (!ref) return Effect.logWarning("HarnessLoop RunLoop: sessionPromptRef not set").pipe(Effect.asVoid)
  return ref
    .loop({ sessionID: input.sessionID, agentID: input.agentID })
    .pipe(
      // §4.2 cancel-idle bridge: on cancel, ensureRunning's onInterrupt returns
      // the last assistant message whose finish was set to "cancelled" by the
      // interrupted step (prompt.ts sets handle.message.finish = "cancelled").
      // Surface that as the RunLoop's "cancelled" result so kick() can skip
      // maintenance for this round.
      Effect.map((result) => ((result as { info?: { finish?: string } }).info?.finish === "cancelled" ? "cancelled" : undefined)),
      Effect.asVoid,
    )
})

/**
 * Production HasPending layer (R2 shim, §6.6.2). Queries InboxTable for
 * unclaimed rows matching (sessionID, agentID). This is a temporary shim —
 * T5/P2 replaces it with a formal claim()-aware implementation that also
 * checks the claimed_at column.
 */
export const productionHasPendingLayer = Layer.succeed(HasPending, (input: RunLoopInput) =>
  Effect.sync(() => {
    const rows = Database.use((db) =>
      db
        .select({ id: InboxTable.id })
        .from(InboxTable)
        .where(
          and(
            eq(InboxTable.receiver_session_id, input.sessionID),
            eq(InboxTable.receiver_actor_id, input.agentID),
            isNull(InboxTable.claimed_at),
          ),
        )
        .limit(1)
        .all(),
    )
    return rows.length > 0
  }),
)

/**
 * Startup compensation scan (§4.5 CRITICAL). After a crash, Bus events are
 * lost — unclaimed inbox rows have no InboxArrived to trigger a wake. This
 * scan queries all unclaimed rows, groups by (session, actor), and wakes
 * each group with source="startup_recovery". Idempotency is guaranteed by
 * kickInFlight/wakeRequested. Called at production startup alongside
 * gc-on-init.
 */
export const startupCompensationScan: Effect.Effect<void, never, HarnessLoop> =
  Effect.gen(function* () {
    const harness = yield* HarnessLoop
    const groups = Effect.sync(() =>
      Database.use((db) =>
        db
          .select({
            sessionID: InboxTable.receiver_session_id,
            actorID: InboxTable.receiver_actor_id,
          })
          .from(InboxTable)
          .where(isNull(InboxTable.claimed_at))
          .groupBy(InboxTable.receiver_session_id, InboxTable.receiver_actor_id)
          .all(),
      ),
    )
    const result = yield* groups
    for (const g of result) {
      yield* harness
        .wake({
          sessionID: g.sessionID,
          agentID: g.actorID,
          source: "startup_recovery",
        })
        .pipe(Effect.exit, Effect.flatMap(() => Effect.void))
    }
    if (result.length > 0) {
      yield* Effect.logInfo("startup compensation scan recovered pending inbox rows", {
        groups: result.length,
      })
    }
  })
