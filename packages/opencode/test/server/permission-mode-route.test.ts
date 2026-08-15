import { afterEach, describe, expect, mock, test } from "bun:test"
import { Effect } from "effect"
import { Instance } from "../../src/project/instance"
import { Server } from "../../src/server/server"
import { Session as SessionNs } from "../../src/session"
import type { SessionID } from "../../src/session/schema"
import { getPermissionMode, clearPermissionMode } from "../../src/permission/mode"
import { subscribeAll } from "../../src/bus"
import { Log } from "../../src/util"
import { tmpdir } from "../fixture/fixture"

void Log.init({ print: false })

function run<A, E>(fx: Effect.Effect<A, E, SessionNs.Service>) {
  return Effect.runPromise(fx.pipe(Effect.provide(SessionNs.defaultLayer)))
}

const modeOf = (id: SessionID) => Effect.runSync(getPermissionMode(id))

const svc = {
  create(input?: SessionNs.CreateInput) {
    return run(SessionNs.Service.use((s) => s.create(input)))
  },
  remove(id: SessionID) {
    return run(SessionNs.Service.use((s) => s.remove(id)))
  },
}

afterEach(async () => {
  mock.restore()
  await Instance.disposeAll()
})

describe("POST /permission/mode route (TUI Shift+Tab selector)", () => {
  test("sets mode, echoes it, publishes ModeChanged, and stores it per-session", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const session = await svc.create({})
        const app = Server.Default().app

        const events: Array<{ type: string; sessionID: string; mode: string }> = []
        const unsub = subscribeAll((event: any) => {
          if (event?.type === "permission.mode.changed" || event?.type === "ModeChanged") {
            events.push({
              type: event.type,
              sessionID: event.properties?.sessionID ?? event.properties?.sessionId,
              mode: event.properties?.mode,
            })
          }
        })

        try {
          await Bun.sleep(10)
          // default state before any switch
          expect(modeOf(session.id)).toBe("default")

          // Pass ?directory= so InstanceMiddleware resolves the same instance
          // (otherwise the route publishes to the cwd-keyed bus, not tmp.path).
          const dirQuery = `?directory=${encodeURIComponent(tmp.path)}`

          // switch to bypass — the exact POST the TUI dialog sends
          const res = await app.request(`/permission/mode${dirQuery}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionID: session.id, mode: "bypass" }),
          })
          expect(res.status).toBe(200)
          expect(await res.json()).toEqual({ mode: "bypass" })

          // mode actually stored in the session-keyed Map
          expect(modeOf(session.id)).toBe("bypass")

          // ModeChanged event published (footer badge sync chain) — async delivery
          await Bun.sleep(20)
          expect(events.length).toBe(1)
          expect(events[0].sessionID).toBe(session.id)
          expect(events[0].mode).toBe("bypass")

          // switch again to plan — state transitions, not just first-write
          const res2 = await app.request(`/permission/mode${dirQuery}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionID: session.id, mode: "plan" }),
          })
          expect(res2.status).toBe(200)
          expect(modeOf(session.id)).toBe("plan")
          await Bun.sleep(20)
          expect(events.length).toBe(2)

          // per-session isolation: another session is untouched
          const other = await svc.create({})
          expect(modeOf(other.id)).toBe("default")
          await svc.remove(other.id)

          clearPermissionMode(session.id)
          await svc.remove(session.id)
        } finally {
          unsub()
        }
      },
    })
  })

  test("rejects invalid mode with 400", async () => {
    await using tmp = await tmpdir({ git: true })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const session = await svc.create({})
        const app = Server.Default().app

        const res = await app.request(`/permission/mode?directory=${encodeURIComponent(tmp.path)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionID: session.id, mode: "yolo" }),
        })
        expect(res.status).toBe(400)
        expect(modeOf(session.id)).toBe("default")

        const res2 = await app.request(`/permission/mode?directory=${encodeURIComponent(tmp.path)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ mode: "bypass" }), // missing sessionID
        })
        expect(res2.status).toBe(400)

        await svc.remove(session.id)
      },
    })
  })
})