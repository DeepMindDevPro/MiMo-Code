import { describe, expect } from "bun:test"
import { Effect, Exit, Fiber, Duration } from "effect"
import { testEffect } from "@test/lib/effect"
import { Layer } from "effect"

const it = testEffect(Layer.empty)

describe("P0-U12: R3 wait-timeout — fiber survives timeout (abandon, not interrupt)", () => {
  it.live("timeout on await produces catchable failure (not cancellation)", () =>
    Effect.gen(function* () {
      const blocking = Effect.never.pipe(Effect.timeout(Duration.millis(10)))
      const exit = yield* blocking.pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  it.live("forked work outlives a timeout on its awaiter — R3 principle", () =>
    Effect.gen(function* () {
      let marker = 0
      const work = Effect.gen(function* () {
        yield* Effect.sleep(500)
        marker = 42
      })

      const workFiber = yield* Effect.forkDetach(work)

      const awaitExit = yield* Fiber.await(workFiber).pipe(Effect.timeout(Duration.millis(10)), Effect.exit)
      expect(Exit.isFailure(awaitExit)).toBe(true)

      const finalExit = yield* Fiber.await(workFiber)
      expect(Exit.isSuccess(finalExit)).toBe(true)
      expect(marker).toBe(42)
    }),
  )

  it.live("R3 pattern: Effect.exit catches timeout as Failure", () =>
    Effect.gen(function* () {
      const longWork = Effect.sleep(10000).pipe(Effect.timeout(Duration.millis(10)))
      const exit = yield* longWork.pipe(Effect.exit)
      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )
})
