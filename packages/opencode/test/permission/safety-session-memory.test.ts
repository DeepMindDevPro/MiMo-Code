import { afterEach, expect, test } from "bun:test"
import { Effect, Fiber, Exit, Cause, Layer } from "effect"
import { Bus } from "../../src/bus"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { Permission } from "../../src/permission"
import { PermissionID } from "../../src/permission/schema"
import { Instance } from "../../src/project/instance"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { SessionID } from "../../src/session/schema"
import { Wildcard } from "../../src/util"

const bus = Bus.layer
const env = Layer.mergeAll(Permission.layer.pipe(Layer.provide(bus)), bus, CrossSpawnSpawner.defaultLayer)
const it = testEffect(env)

afterEach(async () => {
  await Instance.disposeAll()
})

const ask = (input: Parameters<Permission.Interface["ask"]>[0]) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.ask(input)
  })

const reply = (input: Parameters<Permission.Interface["reply"]>[0]) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.reply(input)
  })

const list = () =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    return yield* permission.list()
  })

const waitForPending = (count: number) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    for (let i = 0; i < 100; i++) {
      const list = yield* permission.list()
      if (list.length === count) return list
      yield* Effect.sleep("10 millis")
    }
    return yield* Effect.fail(new Error(`timed out waiting for ${count} pending permission request(s)`))
  })

const rejectAll = () =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    for (const req of yield* permission.list()) {
      yield* permission.reply({ requestID: req.id, reply: "reject" })
    }
  })

// A safetyCheck-flagged ask against a permissive ruleset — without the
// session memory this prompts every single time (bypass-immune).
const dangerousAsk = (overrides: Partial<Parameters<Permission.Interface["ask"]>[0]>) =>
  ask({
    sessionID: SessionID.make("session_safety"),
    permission: "bash",
    patterns: ["curl https://example.com/a"],
    metadata: { safetyCheck: true },
    always: ["curl *"],
    ruleset: [{ permission: "bash", pattern: "*", action: "allow" }],
    ...overrides,
  })

it.live("safetyCheck: always reply is remembered within the session", () =>
  provideTmpdirInstance(() =>
    Effect.gen(function* () {
      // First ask prompts (safetyCheck bypass-immune).
      const fiber = yield* dangerousAsk({ id: PermissionID.make("per_safety1") }).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionID.make("per_safety1"), reply: "always" })
      yield* Fiber.join(fiber)

      // Second ask with a DIFFERENT command matching the recorded `curl *`
      // wildcard resolves immediately — no new prompt.
      yield* dangerousAsk({
        patterns: ["curl https://example.com/b?q=2"],
      })
      expect((yield* list()).length).toBe(0)
    }),
    { git: true },
  ),
)

it.live("safetyCheck: a different session still prompts", () =>
  provideTmpdirInstance(() =>
    Effect.gen(function* () {
      const fiber = yield* dangerousAsk({ id: PermissionID.make("per_safety2") }).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionID.make("per_safety2"), reply: "always" })
      yield* Fiber.join(fiber)

      // Same project, different session → memory does not carry over.
      const fiber2 = yield* dangerousAsk({
        id: PermissionID.make("per_safety2b"),
        sessionID: SessionID.make("session_other"),
      }).pipe(Effect.forkScoped)
      const pending = yield* waitForPending(1)
      expect(pending[0].sessionID).toBe(SessionID.make("session_other"))
      yield* rejectAll()
      yield* Fiber.await(fiber2)
    }),
    { git: true },
  ),
)

it.live("safetyCheck: once reply does NOT create session memory", () =>
  provideTmpdirInstance(() =>
    Effect.gen(function* () {
      const fiber = yield* dangerousAsk({ id: PermissionID.make("per_safety3") }).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionID.make("per_safety3"), reply: "once" })
      yield* Fiber.join(fiber)

      // "once" means once — the identical command still prompts again.
      const fiber2 = yield* dangerousAsk({ id: PermissionID.make("per_safety3b") }).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* rejectAll()
      yield* Fiber.await(fiber2)
    }),
    { git: true },
  ),
)

it.live("safetyCheck: explicit deny rule still denies despite session memory", () =>
  provideTmpdirInstance(() =>
    Effect.gen(function* () {
      const fiber = yield* dangerousAsk({ id: PermissionID.make("per_safety4") }).pipe(Effect.forkScoped)
      yield* waitForPending(1)
      yield* reply({ requestID: PermissionID.make("per_safety4"), reply: "always" })
      yield* Fiber.join(fiber)

      // Deny rules are evaluated BEFORE the safety memory in ask — a deny
      // is a deny regardless of prior approval.
      const exit = yield* Effect.exit(
        dangerousAsk({
          patterns: ["curl https://evil.example.com/x"],
          ruleset: [
            { permission: "bash", pattern: "curl https://evil*", action: "deny" },
            { permission: "bash", pattern: "*", action: "allow" },
          ],
        }),
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Permission.DeniedError)
      expect((yield* list()).length).toBe(0)
    }),
    { git: true },
  ),
)

test("safetyCheck memory: wildcard matching semantics (pure)", () => {
  // Sanity check of the wildcard matching the session memory relies on —
  // a recorded `curl *` prefix covers later curl variations, nothing else.
  expect(Wildcard.match("curl https://example.com/a", "curl *")).toBe(true)
  expect(Wildcard.match("wget https://example.com/a", "curl *")).toBe(false)
  expect(Wildcard.match("git reset --hard", "git reset --hard")).toBe(true)
})