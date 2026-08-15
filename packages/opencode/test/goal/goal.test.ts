import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { SessionDefaultLayer, SessionService } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { Service as Goal, defaultLayer as goalDefaultLayer } from "@/goal/goal"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"
const infra = Layer.mergeAll(
  NodeFileSystem.layer,
  CrossSpawnSpawner.defaultLayer,
  SessionDefaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  goalDefaultLayer,
)

const it = testEffect(infra)

describe("Goal service", () => {
  it.live("set + get lifecycle", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "achieve X" }),
        )
        expect(id).toBeTruthy()

        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row).not.toBeNull()
        expect(row!.description).toBe("achieve X")
        expect(row!.status).toBe("active")
        expect(row!.armed).toBe(0)
      }),
    ),
  )

  it.live("resume rejects non-whitelisted source when rounds >= max/2", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal", maxGoalRounds: 4 }),
        )

        for (let i = 0; i < 2; i++) {
          yield* Goal.use((g) => g.incrementRounds(id))
        }

        const exit = yield* Goal.use((g) => g.resume(id, "schedule_dispatch")).pipe(Effect.exit)
        expect(exit._tag).toBe("Failure")
      }),
    ),
  )

  it.live("resume accepts whitelisted source when rounds < max/2", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal", maxGoalRounds: 10 }),
        )

        yield* Goal.use((g) => g.incrementRounds(id))

        yield* Goal.use((g) => g.resume(id, "startup_recovery"))

        const armed = yield* Goal.use((g) => g.isArmed(id))
        expect(armed).toBe(true)
      }),
    ),
  )

  it.live("resume accepts manual source regardless of rounds", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal", maxGoalRounds: 2 }),
        )

        for (let i = 0; i < 2; i++) {
          yield* Goal.use((g) => g.incrementRounds(id))
        }

        yield* Goal.use((g) => g.resume(id, "manual"))
        const armed = yield* Goal.use((g) => g.isArmed(id))
        expect(armed).toBe(true)
      }),
    ),
  )

  it.live("judge complete marks goal as completed and disarms", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal" }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        const result = yield* Goal.use((g) => g.judge(id, "complete"))
        expect(result.completed).toBe(true)
        expect(result.revision).toBe(1)

        const armed = yield* Goal.use((g) => g.isArmed(id))
        expect(armed).toBe(false)

        const row = yield* Goal.use((g) => g.get(sess.id, "main"))
        expect(row).toBeNull()
      }),
    ),
  )

  it.live("disarmOnCrash disarms all armed goals", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal" }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        expect(yield* Goal.use((g) => g.isArmed(id))).toBe(true)

        const count = yield* Goal.use((g) => g.disarmOnCrash())
        expect(count).toBeGreaterThanOrEqual(1)

        expect(yield* Goal.use((g) => g.isArmed(id))).toBe(false)
      }),
    ),
  )
})

// U7 (§4.8-7): reserveRound is a single conditional UPDATE — every rejection
// path must fail closed WITHOUT consuming a round number. The five conditions:
// stale revision / disarmed / non-active status / budget exhausted / goal not
// found.
describe("Goal.reserveRound fail-closed conditions (U7)", () => {
  it.live("budget boundary: succeeds through max, then rejected without regressing", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal", maxGoalRounds: 3 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 3))).toBe(1)
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 3))).toBe(2)
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 3))).toBe(3)
        // Budget exhausted → rejected; rounds_started stays at 3.
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 3))).toBeNull()
        // Even after a revision bump (judge revise), the exhausted budget holds.
        const { revision } = yield* Goal.use((g) => g.judge(id, "revise"))
        expect(yield* Goal.use((g) => g.reserveRound(id, revision, 3))).toBeNull()
      }),
    ),
  )

  it.live("stale revision is rejected without consuming a round", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal", maxGoalRounds: 10 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))

        expect(yield* Goal.use((g) => g.reserveRound(id, 7, 10))).toBeNull()
        // Round not consumed by the stale attempt: the fresh-revision reserve
        // returns 1 (the first round), not 2.
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 10))).toBe(1)
      }),
    ),
  )

  it.live("disarmed goal is rejected; resume re-arms reservation", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal", maxGoalRounds: 10 }),
        )
        // Not resumed yet (armed=0) → fail-closed without consuming a round.
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 10))).toBeNull()
        yield* Goal.use((g) => g.resume(id, "manual"))
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 10))).toBe(1)
      }),
    ),
  )

  it.live("non-active status (abandoned) is rejected", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal", maxGoalRounds: 10 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        const { revision } = yield* Goal.use((g) => g.judge(id, "abandon"))
        expect(yield* Goal.use((g) => g.reserveRound(id, revision, 10))).toBeNull()
      }),
    ),
  )

  it.live("unknown goal id is rejected", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        expect(yield* Goal.use((g) => g.reserveRound("goal_does_not_exist", 0, 10))).toBeNull()
      }),
    ),
  )
})

// U8 (§4.8-7): the GoalTable-side circuit breaker — block("judge-failed")
// disarms the goal so the driver can never reserve another round while the
// judge is broken; manual unblock + resume restores it with the round count
// preserved.
describe("Goal circuit breaker block/unblock (U8)", () => {
  it.live("block(judge-failed) disarms and rejects rounds; unblock+resume restores", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const id = yield* Goal.use((g) =>
          g.set({ sessionID: sess.id, actorID: "main", description: "goal", maxGoalRounds: 10 }),
        )
        yield* Goal.use((g) => g.resume(id, "manual"))
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 10))).toBe(1)

        // Circuit breaker trips: judge-failed block disarms the goal.
        expect(yield* Goal.use((g) => g.block(id, "judge-failed"))).toBe(true)
        expect(yield* Goal.use((g) => g.isArmed(id))).toBe(false)
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 10))).toBeNull()

        // Manual unblock + resume restores reservation; round count preserved.
        expect(yield* Goal.use((g) => g.unblock(id))).toBe(true)
        yield* Goal.use((g) => g.resume(id, "manual"))
        expect(yield* Goal.use((g) => g.reserveRound(id, 0, 10))).toBe(2)
      }),
    ),
  )
})
