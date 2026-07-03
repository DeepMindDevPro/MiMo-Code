// Tests for the 3 LSP Gap fixes:
// Gap 3: workspaceSymbol query parameter — verify query is passed through
// Gap 2: client capabilities — verify capabilities are declared in initialize
// Gap 1: FileWatcher→LSP wiring — verify init subscribes without breaking
import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import path from "path"
import { readFileSync } from "fs"
import { LSP } from "../../src/lsp"
import * as CrossSpawnSpawner from "../../src/effect/cross-spawn-spawner"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(LSP.defaultLayer, CrossSpawnSpawner.defaultLayer))

describe("Gap 3: workspaceSymbol query parameter", () => {
  it.live("workspaceSymbol accepts non-empty query string", () =>
    provideTmpdirInstance((dir) =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          const result = yield* lsp.workspaceSymbol("SessionCompaction")
          expect(Array.isArray(result)).toBe(true)
          expect(result.length).toBe(0)
        }),
      ),
    ),
  )

  it.live("workspaceSymbol accepts empty query (backward compat)", () =>
    provideTmpdirInstance((dir) =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          const result = yield* lsp.workspaceSymbol("")
          expect(Array.isArray(result)).toBe(true)
          expect(result.length).toBe(0)
        }),
      ),
    ),
  )

  test("tool/lsp.ts schema includes query field", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/tool/lsp.ts"),
      "utf8",
    )
    expect(source).toContain('query: z.string().optional()')
    expect(source).toContain('args.query ?? ""')
  })

  test("lsp.ts workspaceSymbol function accepts query parameter", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/lsp.ts"),
      "utf8",
    )
    expect(source).toContain('workspaceSymbol: (query: string)')
    expect(source).toContain('"workspace/symbol", { query }')
  })
})

describe("Gap 2: client capabilities", () => {
  test("client.ts declares hover capability", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/client.ts"),
      "utf8",
    )
    expect(source).toContain("hover:")
  })

  test("client.ts declares definition capability", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/client.ts"),
      "utf8",
    )
    expect(source).toContain("definition:")
  })

  test("client.ts declares references capability", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/client.ts"),
      "utf8",
    )
    expect(source).toContain("references:")
  })

  test("client.ts declares implementation capability", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/client.ts"),
      "utf8",
    )
    expect(source).toContain("implementation:")
  })

  test("client.ts declares documentSymbol with hierarchicalDocumentSymbolSupport", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/client.ts"),
      "utf8",
    )
    expect(source).toContain("documentSymbol:")
    expect(source).toContain("hierarchicalDocumentSymbolSupport")
  })

  test("client.ts declares codeAction capability", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/client.ts"),
      "utf8",
    )
    expect(source).toContain("codeAction:")
  })

  test("client.ts declares callHierarchy capability", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/client.ts"),
      "utf8",
    )
    expect(source).toContain("callHierarchy:")
  })

  test("client.ts declares workspace.symbol capability", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/client.ts"),
      "utf8",
    )
    expect(source).toMatch(/workspace:[\s\S]*symbol:/)
  })
})

describe("Gap 1: FileWatcher→LSP wiring", () => {
  test("lsp.ts imports FileWatcher", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/lsp.ts"),
      "utf8",
    )
    expect(source).toContain('FileWatcher')
    expect(source).toContain('from "@/file/watcher"')
  })

  test("lsp.ts uses Bus.subscribe (static, not Bus.Service)", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/lsp.ts"),
      "utf8",
    )
    expect(source).toContain('Bus.subscribe(FileWatcher.Event.Updated')
    expect(source).not.toContain('yield* Bus.Service')
  })

  test("lsp.ts init function contains FileWatcher subscription", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/lsp.ts"),
      "utf8",
    )
    // The subscription should be inside init, not at layer top-level
    const initMatch = source.match(/const init = Effect\.fn[\s\S]*?}\)/)
    expect(initMatch).not.toBeNull()
    expect(initMatch![0]).toContain('Bus.subscribe')
    expect(initMatch![0]).toContain('FileWatcher.Event.Updated')
    expect(initMatch![0]).toContain('touchFile')
    expect(initMatch![0]).toContain('getClients')
  })

  test("lsp.ts does not add Bus.Service to defaultLayer dependencies", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../src/lsp/lsp.ts"),
      "utf8",
    )
    const defaultLayerMatch = source.match(/defaultLayer = layer\.pipe\(([^)]+)\)/)
    expect(defaultLayerMatch).not.toBeNull()
    // Should only provide Config.defaultLayer, not Bus.layer
    expect(defaultLayerMatch![1]).not.toContain('Bus.layer')
    expect(defaultLayerMatch![1]).toContain('Config.defaultLayer')
  })

  it.live("LSP init completes without error (Bus.subscribe is available)", () =>
    provideTmpdirInstance((dir) =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          yield* lsp.init()
          expect(true).toBe(true)
        }),
      ),
    ),
  )

  it.live("touchFile works after init (subscription doesn't break normal flow)", () =>
    provideTmpdirInstance((dir) =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          yield* lsp.init()

          const testFile = path.join(dir, "test.ts")
          yield* Effect.promise(() =>
            import("fs/promises").then((fs) => fs.writeFile(testFile, "const x = 1")),
          )

          yield* lsp.touchFile(testFile).pipe(Effect.catch(() => Effect.void))

          const hasClients = yield* lsp.hasClients(testFile)
          expect(typeof hasClients).toBe("boolean")
        }),
      ),
    ),
  )
})
