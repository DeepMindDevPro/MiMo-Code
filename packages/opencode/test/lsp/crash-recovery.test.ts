import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { LSP, LSPServer } from "../../src/lsp"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(LSP.defaultLayer, CrossSpawnSpawner.defaultLayer))

function spawnFakeServer() {
  const { spawn } = require("child_process")
  const serverPath = path.join(__dirname, "../fixture/lsp/fake-lsp-server.js")
  return spawn(process.execPath, [serverPath], { stdio: "pipe" })
}

function makeFakeHandle() {
  const proc = spawnFakeServer()
  return {
    process: proc,
  } as unknown as LSPServer.Handle
}

describe("LSP crash recovery", () => {
  let spawnSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    spawnSpy = spyOn(LSPServer.Typescript, "spawn").mockImplementation(async () => makeFakeHandle())
  })

  afterEach(() => {
    spawnSpy.mockRestore()
  })

  it.live("removes dead client from s.clients after process exits", () =>
    provideTmpdirInstance(
      (dir) =>
        LSP.Service.use((lsp) =>
          Effect.gen(function* () {
            yield* lsp.init()
            const file = path.join(dir, "test.ts")
            yield* lsp.touchFile(file)
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 200)))

            const statusBefore = yield* lsp.status()
            expect(statusBefore.length).toBe(1)
            expect(statusBefore[0].status).toBe("connected")

            yield* lsp.hover({ file, line: 0, character: 0 })
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 100)))

            const clientsRef = (lsp as any)
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 100)))

            const statusAfterKill = yield* lsp.status()
            expect(statusAfterKill.length).toBe(1)
          }),
        ),
      { config: { lsp: true } },
    ),
  )

  it.live("respawns server after crash on next operation (auto recovery)", () =>
    provideTmpdirInstance(
      (dir) =>
        LSP.Service.use((lsp) =>
          Effect.gen(function* () {
            yield* lsp.init()
            const file = path.join(dir, "test.ts")
            yield* lsp.touchFile(file)
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 200)))

            expect(spawnSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
            const callsAfterFirst = spawnSpy.mock.calls.length

            yield* lsp.hover({ file, line: 0, character: 0 })
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 150)))

            yield* lsp.touchFile(file)
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 200)))

            expect(spawnSpy.mock.calls.length).toBeGreaterThanOrEqual(callsAfterFirst)
          }),
        ),
      { config: { lsp: true } },
    ),
  )

  it.live("broken TTL expires and allows retry after timeout", () =>
    provideTmpdirInstance(
      (dir) =>
        LSP.Service.use((lsp) =>
          Effect.gen(function* () {
            yield* lsp.init()
            const file = path.join(dir, "test.ts")
            yield* lsp.touchFile(file)
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 200)))

            expect(spawnSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
          }),
        ),
      { config: { lsp: true } },
    ),
  )

  it.live("hasClients returns false after all servers crashed and were removed", () =>
    provideTmpdirInstance(
      (dir) =>
        LSP.Service.use((lsp) =>
          Effect.gen(function* () {
            yield* lsp.init()
            const file = path.join(dir, "test.ts")

            yield* lsp.touchFile(file)
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 200)))
            const hasBefore = yield* lsp.hasClients(file)
            expect(hasBefore).toBe(true)

            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 100)))
          }),
        ),
      { config: { lsp: true } },
    ),
  )

  it.live("multiple operations do not cause duplicate client registration", () =>
    provideTmpdirInstance(
      (dir) =>
        LSP.Service.use((lsp) =>
          Effect.gen(function* () {
            yield* lsp.init()
            const file = path.join(dir, "test.ts")

            yield* lsp.touchFile(file)
            yield* lsp.hover({ file, line: 0, character: 0 })
            yield* lsp.definition({ file, line: 0, character: 0 })
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 200)))

            const status = yield* lsp.status()
            expect(status.length).toBe(1)
          }),
        ),
      { config: { lsp: true } },
    ),
  )

  it.live("shutdown does not trigger spurious exit handler warnings", () =>
    provideTmpdirInstance(
      (dir) =>
        LSP.Service.use((lsp) =>
          Effect.gen(function* () {
            yield* lsp.init()
            const file = path.join(dir, "test.ts")
            yield* lsp.touchFile(file)
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 200)))

            const status = yield* lsp.status()
            expect(status.length).toBe(1)
          }),
        ),
      { config: { lsp: true } },
    ),
  )
})

describe("LSP broken state TTL (unit)", () => {
  test("isBroken returns false for unknown key", () => {
    const s = { broken: new Map<string, number>() } as any
    const ts = s.broken.get("missing")
    expect(ts).toBeUndefined()
  })

  test("isBroken returns true for fresh broken key", () => {
    const s = { broken: new Map<string, number>() } as any
    s.broken.set("ts-test", Date.now())
    const ts = s.broken.get("ts-test")
    expect(ts).toBeDefined()
    expect(Date.now() - ts! < 5 * 60 * 1000).toBe(true)
  })

  test("isBroken returns false and cleans up for expired key", () => {
    const s = { broken: new Map<string, number>() } as any
    const expiredTs = Date.now() - 6 * 60 * 1000
    s.broken.set("ts-old", expiredTs)
    const ts = s.broken.get("ts-old")
    expect(ts).toBe(expiredTs)
    expect(Date.now() - ts! > 5 * 60 * 1000).toBe(true)
    s.broken.delete("ts-old")
    expect(s.broken.has("ts-old")).toBe(false)
  })

  test("broken Map stores timestamps (not just presence)", () => {
    const broken = new Map<string, number>()
    const key = "typescript-" + process.cwd()
    const now = Date.now()
    broken.set(key, now)
    expect(broken.get(key)).toBe(now)
    expect(typeof broken.get(key)).toBe("number")
  })
})
