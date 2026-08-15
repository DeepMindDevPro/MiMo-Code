import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { NodeFileSystem } from "@effect/platform-node"
import { provideTmpdirInstance } from "@test/fixture/fixture"
import { testEffect } from "@test/lib/effect"
import { SessionDefaultLayer, SessionService } from "@/session"
import { ActorRegistry } from "@/actor/registry"
import { Bus } from "@/bus"
import { defaultLayer as inboxDefaultLayer } from "@/inbox/inbox"
import { Service as Schedule, defaultLayer as scheduleDefaultLayer } from "@/schedule/schedule"
import * as CrossSpawnSpawner from "@/effect/cross-spawn-spawner"

const infra = Layer.mergeAll(
  NodeFileSystem.layer,
  CrossSpawnSpawner.defaultLayer,
  SessionDefaultLayer,
  ActorRegistry.defaultLayer,
  Bus.defaultLayer,
  inboxDefaultLayer,
  scheduleDefaultLayer,
)

const it = testEffect(infra)

describe("Schedule service", () => {
  it.live("create + list + cancel lifecycle", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const sessionID = sess.id

        const id = yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "after_seconds",
            payload: { task: "check status" },
            afterSeconds: 10,
          }),
        )
        expect(id).toBeTruthy()

        const rows = yield* Schedule.use((s) => s.list(sessionID, "main"))
        expect(rows.length).toBe(1)
        expect(rows[0]!.state).toBe("scheduled")

        yield* Schedule.use((s) => s.cancel(id))

        const after = yield* Schedule.use((s) => s.list(sessionID, "main"))
        expect(after.length).toBe(0)
      }),
    ),
  )

  it.live("every_seconds rejects below 300s minimum", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "test" }))
        const sessionID = sess.id

        const exit = yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "every_seconds",
            payload: {},
            everySeconds: 60,
          }),
        ).pipe(Effect.exit)

        expect(exit._tag).toBe("Failure")
      }),
    ),
  )

  it.live("fork boundary: schedule rows not inherited by fork", () =>
    provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const sess = yield* SessionService.use((s) => s.create({ title: "parent" }))
        const sessionID = sess.id

        yield* Schedule.use((s) =>
          s.create({
            sessionID,
            actorID: "main",
            kind: "after_seconds",
            payload: {},
            afterSeconds: 60,
          }),
        )

        const fork = yield* SessionService.use((s) => s.fork({ sessionID }))
        const forkRows = yield* Schedule.use((s) => s.list(fork.id, "main"))
        expect(forkRows.length).toBe(0)
      }),
    ),
  )
})
