import { spawnBackground, pollBg, killBg, listBg } from "../../src/tool/bash-background"
import { describe, test, expect } from "bun:test"

describe("bash-background registry", () => {
  test("spawn → poll → kill lifecycle", async () => {
    const { id } = spawnBackground({
      command: "echo hello-bg-test; sleep 0.2; echo done",
      description: "bg lifecycle test",
      cwd: process.cwd(),
      env: process.env,
      shell: process.env.SHELL ?? "bash",
    })

    const before = listBg().find((e) => e.id === id)
    expect(before).toBeDefined()
    expect(before!.done).toBe(false)

    // Give it time to write output + exit
    await new Promise((r) => setTimeout(r, 500))

    const result = pollBg(id)
    expect(result).toBeDefined()
    expect(result!.output).toContain("hello-bg-test")
    expect(result!.output).toContain("done")
    expect(result!.done).toBe(true)
    expect(result!.status).toBe("exited")
    expect(result!.exitCode).toBe(0)
  })

  test("non-blocking poll returns incremental output (offset advances)", async () => {
    const { id } = spawnBackground({
      command: "echo first; sleep 0.15; echo second",
      description: "incremental poll test",
      cwd: process.cwd(),
      env: process.env,
      shell: process.env.SHELL ?? "bash",
    })

    await new Promise((r) => setTimeout(r, 60))
    const first = pollBg(id)
    expect(first!.output).toContain("first")
    expect(first!.done).toBe(false)

    await new Promise((r) => setTimeout(r, 250))
    const second = pollBg(id)
    expect(second!.output).toContain("second")
    expect(second!.done).toBe(true)
    // first's output should NOT be re-returned (offset advanced)
    expect(second!.output).not.toContain("first")
  })

  test("killBg stops a running process", async () => {
    const { id } = spawnBackground({
      command: "sleep 30; echo should-not-reach",
      description: "kill test",
      cwd: process.cwd(),
      env: process.env,
      shell: process.env.SHELL ?? "bash",
    })

    await new Promise((r) => setTimeout(r, 100))
    const killed = killBg(id)
    expect(killed).toBeDefined()
    expect(killed!.killed).toBe(true)
    expect(killed!.alreadyDone).toBe(false)

    // Process should eventually be done
    await new Promise((r) => setTimeout(r, 100))
    const after = pollBg(id)
    expect(after!.done).toBe(true)
    expect(after!.output).not.toContain("should-not-reach")
  })

  test("killBg on unknown id returns undefined", () => {
    expect(killBg("nonexistent-id-xyz")).toBeUndefined()
  })

  test("pollBg on unknown id returns undefined", () => {
    expect(pollBg("nonexistent-id-xyz")).toBeUndefined()
  })

  test("failed command captures non-zero exit code", async () => {
    const { id } = spawnBackground({
      command: "exit 42",
      description: "fail test",
      cwd: process.cwd(),
      env: process.env,
      shell: process.env.SHELL ?? "bash",
    })

    await new Promise((r) => setTimeout(r, 300))
    const result = pollBg(id)
    expect(result!.done).toBe(true)
    expect(result!.exitCode).toBe(42)
    expect(result!.status).toBe("exited")
  })
})
