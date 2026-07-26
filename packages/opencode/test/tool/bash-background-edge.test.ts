import { spawnBackground, pollBg, killBg, listBg } from "../../src/tool/bash-background"
import { describe, test, expect } from "bun:test"

const SHELL = process.env.SHELL ?? "bash"
const ENV = process.env

describe("bash-background registry — edge cases", () => {
  test("stderr is captured alongside stdout in the same log", async () => {
    const { id } = spawnBackground({
      command: "echo on-stdout; echo on-stderr 1>&2",
      description: "stderr capture test",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })
    await new Promise((r) => setTimeout(r, 400))
    const result = pollBg(id)
    expect(result!.output).toContain("on-stdout")
    expect(result!.output).toContain("on-stderr")
    expect(result!.done).toBe(true)
    expect(result!.exitCode).toBe(0)
  })

  test("multiple concurrent background processes are independently tracked", async () => {
    const a = spawnBackground({
      command: "echo A; sleep 0.3; echo A-done",
      description: "concurrent A",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })
    const b = spawnBackground({
      command: "echo B; sleep 0.15; echo B-done",
      description: "concurrent B",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })

    expect(a.id).not.toBe(b.id)
    expect(listBg().filter((e) => e.id === a.id || e.id === b.id)).toHaveLength(2)

    // B finishes first (shorter sleep)
    await new Promise((r) => setTimeout(r, 250))
    const bMid = pollBg(b.id)
    expect(bMid!.done).toBe(true)
    expect(bMid!.output).toContain("B-done")
    const aMid = pollBg(a.id)
    expect(aMid!.done).toBe(false)

    // A finishes later
    await new Promise((r) => setTimeout(r, 200))
    const aFinal = pollBg(a.id)
    expect(aFinal!.done).toBe(true)
    expect(aFinal!.output).toContain("A-done")
  })

  test("large output is fully captured (no truncation at registry layer)", async () => {
    const lines = 5000
    const { id } = spawnBackground({
      command: `seq 1 ${lines}`,
      description: "large output test",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })
    await new Promise((r) => setTimeout(r, 600))
    const result = pollBg(id)
    expect(result!.done).toBe(true)
    const outLines = result!.output.trim().split("\n")
    expect(outLines).toHaveLength(lines)
    expect(outLines[0]).toBe("1")
    expect(outLines[outLines.length - 1]).toBe(String(lines))
  })

  test("killBg on an already-exited process reports alreadyDone", async () => {
    const { id } = spawnBackground({
      command: "echo quick",
      description: "already done kill test",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })
    await new Promise((r) => setTimeout(r, 300))
    expect(pollBg(id)!.done).toBe(true)

    const result = killBg(id)
    expect(result).toBeDefined()
    expect(result!.alreadyDone).toBe(true)
    expect(result!.killed).toBe(false)
  })

  test("killed process does not emit further output", async () => {
    const { id } = spawnBackground({
      command: "echo start; sleep 10; echo should-never-emit",
      description: "kill suppresses output test",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })
    await new Promise((r) => setTimeout(r, 150))
    const killed = killBg(id)
    expect(killed!.killed).toBe(true)

    // Wait past the sleep; the trailing echo must never appear
    await new Promise((r) => setTimeout(r, 200))
    const result = pollBg(id)
    expect(result!.output).toContain("start")
    expect(result!.output).not.toContain("should-never-emit")
    expect(result!.done).toBe(true)
  })

  test("listBg includes all spawned processes with correct shape", async () => {
    const { id } = spawnBackground({
      command: "echo list-shape-test",
      description: "list shape test",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })
    const entry = listBg().find((e) => e.id === id)
    expect(entry).toBeDefined()
    expect(entry!.command).toBe("echo list-shape-test")
    expect(entry!.description).toBe("list shape test")
    expect(entry!.cwd).toBe(process.cwd())
    expect(typeof entry!.startedAt).toBe("number")
    expect(entry!.outputPath).toContain("mimocode-bash-bg")
    await new Promise((r) => setTimeout(r, 200))
  })

  test("non-zero exit from a real command failure is reported", async () => {
    const { id } = spawnBackground({
      command: "false",
      description: "false exits 1",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })
    await new Promise((r) => setTimeout(r, 300))
    const result = pollBg(id)
    expect(result!.done).toBe(true)
    expect(result!.exitCode).toBe(1)
    expect(result!.status).toBe("exited")
  })

  test("command-not-found is captured as error output, not a crash", async () => {
    const { id } = spawnBackground({
      command: "this-command-does-not-exist-xyz123",
      description: "cmd not found test",
      cwd: process.cwd(),
      env: ENV,
      shell: SHELL,
    })
    await new Promise((r) => setTimeout(r, 400))
    const result = pollBg(id)
    expect(result!.done).toBe(true)
    // shell reports the error on stderr (captured) and exits non-zero
    expect(result!.exitCode).not.toBe(0)
  })
})
