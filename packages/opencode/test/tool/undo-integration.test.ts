import { afterEach, describe, test, expect } from "bun:test"
import { $ } from "bun"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { Snapshot } from "../../src/snapshot"
import { Instance } from "../../src/project/instance"
import { Filesystem } from "../../src/util"
import { collectPatchesToRevert } from "../../src/tool/undo"
import type { MessageV2 } from "../../src/session/message-v2"
import type { SessionID, MessageID, PartID } from "../../src/session/schema"
import { provideInstance, tmpdir } from "../fixture/fixture"

afterEach(async () => {
  await Instance.disposeAll()
})

const sid = "ses_int" as SessionID

function mkPatchMsg(id: string, patches: { hash: string; files: string[] }[]): MessageV2.WithParts {
  return {
    info: { id: id as MessageID, role: "assistant", sessionID: sid, agent: "main" } as MessageV2.Info,
    parts: patches.map((p, i) => ({
      id: `p-${id}-${i}` as PartID,
      sessionID: sid,
      messageID: id as MessageID,
      type: "patch" as const,
      hash: p.hash,
      files: p.files,
    })) as MessageV2.Part[],
  }
}

function run<A>(dir: string, body: (snapshot: Snapshot.Interface) => Effect.Effect<A>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const snapshot = yield* Snapshot.Service
      return yield* body(snapshot)
    }).pipe(provideInstance(dir), Effect.provide(Snapshot.defaultLayer)),
  )
}

// Integration: undo's revert path delegates to Snapshot.revert(collectPatchesToRevert(...)).
// This proves the end-to-end chain: track -> mutate -> patch -> collect -> revert -> restore.
describe("undo revert integration (real git + Snapshot)", () => {
  test("revert restores a modified file to its pre-change state", async () => {
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Filesystem.write(`${dir}/file.txt`, "original")
        await $`git add .`.cwd(dir).quiet()
        await $`git commit -m init`.cwd(dir).quiet()
        return dir
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        // 1. snapshot before mutation
        const before = await run(tmp.path, (s) => s.track())
        expect(before).toBeTruthy()

        // 2. mutate the file (simulating an edit tool change)
        await Filesystem.write(`${tmp.path}/file.txt`, "CHANGED-BY-AGENT")

        // 3. patch records the change
        const patch = await run(tmp.path, (s) => s.patch(before!))
        expect(patch.files.length).toBe(1)

        // 4. undo collects this patch (as collectPatchesToRevert would)
        const msgs = [mkPatchMsg("m1", [{ hash: patch.hash, files: patch.files }])]
        const collected = collectPatchesToRevert(msgs, "m1")
        expect(collected).toEqual([{ hash: patch.hash, files: patch.files }])

        // 5. undo calls snap.revert(collected)
        await run(tmp.path, (s) => s.revert(collected))

        // 6. file is restored to original
        const content = await fs.readFile(`${tmp.path}/file.txt`, "utf-8")
        expect(content).toBe("original")
      },
    })
  })

  test("revert removes a newly-created file (snapshot predates creation)", async () => {
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Filesystem.write(`${dir}/keep.txt`, "keep")
        await $`git add .`.cwd(dir).quiet()
        await $`git commit -m init`.cwd(dir).quiet()
        return dir
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        const before = await run(tmp.path, (s) => s.track())

        // agent creates a new file
        await Filesystem.write(`${tmp.path}/created-by-agent.txt`, "new")

        const patch = await run(tmp.path, (s) => s.patch(before!))
        expect(patch.files.some((f) => f.endsWith("created-by-agent.txt"))).toBe(true)

        const msgs = [mkPatchMsg("m1", [{ hash: patch.hash, files: patch.files }])]
        await run(tmp.path, (s) => s.revert(collectPatchesToRevert(msgs, "m1")))

        const exists = await fs
          .access(`${tmp.path}/created-by-agent.txt`)
          .then(() => true)
          .catch(() => false)
        expect(exists).toBe(false)

        // original file untouched
        const keep = await fs.readFile(`${tmp.path}/keep.txt`, "utf-8")
        expect(keep).toBe("keep")
      },
    })
  })

  test("revert rolls back multiple steps (collect from target onward)", async () => {
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Filesystem.write(`${dir}/f.txt`, "v0")
        await $`git add .`.cwd(dir).quiet()
        await $`git commit -m init`.cwd(dir).quiet()
        return dir
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        // step 1: v0 -> v1
        const s1 = await run(tmp.path, (snap) => snap.track())
        await Filesystem.write(`${tmp.path}/f.txt`, "v1")
        const p1 = await run(tmp.path, (snap) => snap.patch(s1!))

        // step 2: v1 -> v2
        const s2 = await run(tmp.path, (snap) => snap.track())
        await Filesystem.write(`${tmp.path}/f.txt`, "v2")
        const p2 = await run(tmp.path, (snap) => snap.patch(s2!))

        // undo from step 1: collect p1 + p2, revert -> back to v0
        const msgs = [
          mkPatchMsg("m1", [{ hash: p1.hash, files: p1.files }]),
          mkPatchMsg("m2", [{ hash: p2.hash, files: p2.files }]),
        ]
        const collected = collectPatchesToRevert(msgs, "m1")
        expect(collected).toHaveLength(2)

        await run(tmp.path, (snap) => snap.revert(collected))

        const content = await fs.readFile(`${tmp.path}/f.txt`, "utf-8")
        expect(content).toBe("v0")
      },
    })
  })

  test("revert from a later message leaves earlier changes intact", async () => {
    await using tmp = await tmpdir({
      git: true,
      init: async (dir) => {
        await Filesystem.write(`${dir}/f.txt`, "v0")
        await $`git add .`.cwd(dir).quiet()
        await $`git commit -m init`.cwd(dir).quiet()
        return dir
      },
    })
    await Instance.provide({
      directory: tmp.path,
      fn: async () => {
        // step 1: v0 -> v1 (should be KEPT)
        const s1 = await run(tmp.path, (snap) => snap.track())
        await Filesystem.write(`${tmp.path}/f.txt`, "v1")
        const p1 = await run(tmp.path, (snap) => snap.patch(s1!))

        // step 2: v1 -> v2 (should be REVERTED)
        const s2 = await run(tmp.path, (snap) => snap.track())
        await Filesystem.write(`${tmp.path}/f.txt`, "v2")
        const p2 = await run(tmp.path, (snap) => snap.patch(s2!))

        // undo from step 2 only
        const msgs = [
          mkPatchMsg("m1", [{ hash: p1.hash, files: p1.files }]),
          mkPatchMsg("m2", [{ hash: p2.hash, files: p2.files }]),
        ]
        const collected = collectPatchesToRevert(msgs, "m2")
        expect(collected).toHaveLength(1)
        expect(collected[0]!.hash).toBe(p2.hash)

        await run(tmp.path, (snap) => snap.revert(collected))

        const content = await fs.readFile(`${tmp.path}/f.txt`, "utf-8")
        expect(content).toBe("v1")
      },
    })
  })
})
