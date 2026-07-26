import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Context as EffectContext, Option, Layer } from "effect"
import { SandboxService, disabledStub, type SandboxInterface } from "../../src/sandbox/service"

describe("SandboxService path C (Effect.context + getOption)", () => {
  test("disabledStub is a no-op: isEnabled false, wrap returns command unchanged", async () => {
    expect(disabledStub.isEnabled()).toBe(false)
    const wrapped = await Effect.runPromise(disabledStub.wrapWithSandbox("echo hello"))
    expect(wrapped).toBe("echo hello")
  })

  test("disabledStub.getViolationStore returns null", async () => {
    const store = await Effect.runPromise(disabledStub.getViolationStore())
    expect(store).toBeNull()
  })

  test("Context.getOption returns none when no SandboxService provided", async () => {
    // Simulate execute's read path: Effect.context (R=never) + getOption
    const probe = Effect.gen(function* () {
      const ctx = yield* Effect.context()
      return EffectContext.getOption(ctx, SandboxService)
    })
    const result = await Effect.runPromise(probe)
    expect(Option.isNone(result)).toBe(true)
  })

  test("Context.getOption returns some + falls back to disabledStub via getOrElse", async () => {
    // This is exactly the bash execute read pattern
    const probe = Effect.gen(function* () {
      const ctx = yield* Effect.context()
      const sandbox = Option.getOrElse(EffectContext.getOption(ctx, SandboxService), () => disabledStub)
      return sandbox.isEnabled()
    })
    const enabled = await Effect.runPromise(probe)
    expect(enabled).toBe(false) // no provider → disabledStub → false
  })

  test("Context.getOption returns the real service when a layer provides it", async () => {
    const fakeSandbox: SandboxInterface = {
      isEnabled: () => true,
      initialize: () => Effect.void,
      wrapWithSandbox: (cmd) => Effect.succeed(`WRAPPED(${cmd})`),
      reset: () => Effect.void,
      getViolationStore: () => Effect.succeed(null),
    }
    const fakeLayer = Layer.succeed(SandboxService, fakeSandbox)
    const probe = Effect.gen(function* () {
      const ctx = yield* Effect.context()
      const sandbox = Option.getOrElse(EffectContext.getOption(ctx, SandboxService), () => disabledStub)
      return sandbox.isEnabled()
    }).pipe(Effect.provide(fakeLayer))
    const enabled = await Effect.runPromise(probe)
    expect(enabled).toBe(true) // real layer overrides the disabledStub fallback
  })

  test("real-provided wrapWithSandbox is invoked (production path)", async () => {
    const fakeSandbox: SandboxInterface = {
      isEnabled: () => true,
      initialize: () => Effect.void,
      wrapWithSandbox: (cmd) => Effect.succeed(`sandbox-exec -p /tmp/x.sb /bin/sh -c '${cmd}'`),
      reset: () => Effect.void,
      getViolationStore: () => Effect.succeed(null),
    }
    const fakeLayer = Layer.succeed(SandboxService, fakeSandbox)
    const probe = Effect.gen(function* () {
      const ctx = yield* Effect.context()
      const sandbox = Option.getOrElse(EffectContext.getOption(ctx, SandboxService), () => disabledStub)
      if (!sandbox.isEnabled()) return "UNWRAPPED"
      return yield* sandbox.wrapWithSandbox("echo hello")
    }).pipe(Effect.provide(fakeLayer))
    const result = await Effect.runPromise(probe)
    expect(result).toContain("sandbox-exec")
    expect(result).toContain("echo hello")
  })
})
