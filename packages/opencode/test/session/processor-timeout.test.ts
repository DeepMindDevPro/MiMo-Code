import { expect } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { executeWithTimeout } from "../../src/session/processor-executor"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

it.live("tool execution timeout returns timeout error after duration exceeded", () =>
  Effect.gen(function* () {
    const slowEffect = Effect.sleep("5 seconds").pipe(Effect.map(() => "done"))
    const exit = yield* executeWithTimeout(slowEffect, { timeoutMs: 100 }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) {
      const errors = Cause.prettyErrors(exit.cause)
      expect(errors.length).toBeGreaterThan(0)
      expect(errors[0].message).toContain("timed out")
    }
  }),
)

it.effect("tool execution timeout completes successfully within timeout", () =>
  Effect.gen(function* () {
    const fastEffect = Effect.succeed("done")
    const result = yield* executeWithTimeout(fastEffect, { timeoutMs: 5000 })
    expect(result).toBe("done")
  }),
)
