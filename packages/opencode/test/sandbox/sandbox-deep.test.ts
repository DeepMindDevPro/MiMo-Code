import { describe, expect, test } from "bun:test"
import { Effect, Context, Layer, Option, Deferred } from "effect"
import { SandboxManager } from "@anthropic-ai/sandbox-runtime"
import { SandboxService, disabledStub, type SandboxInterface } from "../../src/sandbox/service"

// ===== 沙箱机制深度测试:OS 层真实拦截 + path C 动态取 service =====

describe("srt runtime — OS-level sandbox real enforcement", () => {
  test("wrapWithSandbox produces sandbox-exec wrapped command with original inside", async () => {
    const dep = SandboxManager.checkDependencies()
    if (dep.errors.length > 0) return // skip if deps missing
    await SandboxManager.initialize({
      filesystem: { denyRead: ["~/.ssh"], allowRead: [], allowWrite: ["/tmp"], denyWrite: [".env"] },
      network: { allowedDomains: [], deniedDomains: [] },
      allowAppleEvents: false,
      enableWeakerNetworkIsolation: false,
    } as never)
    const wrapped = await SandboxManager.wrapWithSandbox("echo integration-test", "/bin/sh")
    expect(wrapped).toContain("sandbox-exec")
    expect(wrapped).toContain("echo integration-test")
    await SandboxManager.reset()
  })

  test("wrapped command actually RUNS under sandbox-exec (exit 0 for allowed op)", async () => {
    const dep = SandboxManager.checkDependencies()
    if (dep.errors.length > 0) return
    await SandboxManager.initialize({
      filesystem: { denyRead: [], allowRead: [], allowWrite: ["/tmp"], denyWrite: [] },
      network: { allowedDomains: [], deniedDomains: [] },
      allowAppleEvents: false,
      enableWeakerNetworkIsolation: false,
    } as never)
    const wrapped = await SandboxManager.wrapWithSandbox("echo ok-to-stdout", "/bin/sh")
    const proc = Bun.spawn(["sh", "-c", wrapped], { stdout: "pipe" })
    const out = await new Response(proc.stdout).text()
    const code = await proc.exited
    expect(code).toBe(0)
    expect(out).toContain("ok-to-stdout")
    await SandboxManager.reset()
  })

  test("wrapped command BLOCKS write to denied path (.env) — sandbox EPERM", async () => {
    const dep = SandboxManager.checkDependencies()
    if (dep.errors.length > 0) return
    await SandboxManager.initialize({
      filesystem: { denyRead: [], allowRead: [], allowWrite: ["/tmp"], denyWrite: [".env"] },
      network: { allowedDomains: [], deniedDomains: [] },
      allowAppleEvents: false,
      enableWeakerNetworkIsolation: false,
    } as never)
    const wrapped = await SandboxManager.wrapWithSandbox('sh -c "echo leaked > /tmp/sandbox-test-.env"', "/bin/sh")
    const proc = Bun.spawn(["sh", "-c", wrapped], { stdout: "pipe", stderr: "pipe" })
    const code = await proc.exited
    // sandbox-exec denies the write → non-zero exit or the inner sh fails
    expect(code).not.toBe(0)
    // ensure the .env file was NOT created
    const fs = await import("fs")
    expect(fs.existsSync("/tmp/sandbox-test-.env")).toBe(false)
    await SandboxManager.reset()
  })
})

describe("SandboxService layer — path C dynamic resolution", () => {
  test("execute reads real service from Effect.context when layer provided", async () => {
    // Simulate bash execute's read path: Effect.context + getOption + getOrElse
    const fakeSandbox: SandboxInterface = {
      isEnabled: () => true,
      initialize: () => Effect.void,
      wrapWithSandbox: (cmd) => Effect.succeed(`SANDBOXED[${cmd}]`),
      reset: () => Effect.void,
      getViolationStore: () => Effect.succeed(null),
    }
    const fakeLayer = Layer.succeed(SandboxService, fakeSandbox)
    const probe = Effect.gen(function* () {
      const ctx = yield* Effect.context()
      const sandbox = Option.getOrElse(Context.getOption(ctx, SandboxService), () => disabledStub)
      if (!sandbox.isEnabled()) return "DISABLED"
      return yield* sandbox.wrapWithSandbox("ls")
    }).pipe(Effect.provide(fakeLayer))
    const result = await Effect.runPromise(probe)
    expect(result).toBe("SANDBOXED[ls]")
  })

  test("execute falls back to disabledStub when no layer provided (fail-open)", async () => {
    const probe = Effect.gen(function* () {
      const ctx = yield* Effect.context()
      const sandbox = Option.getOrElse(Context.getOption(ctx, SandboxService), () => disabledStub)
      return { enabled: sandbox.isEnabled(), cmd: yield* sandbox.wrapWithSandbox("ls") }
    })
    const { enabled, cmd } = await Effect.runPromise(probe)
    expect(enabled).toBe(false)
    expect(cmd).toBe("ls") // unchanged — fail-open passthrough
  })

  test("disabledStub wrapWithSandbox is identity (never wraps)", async () => {
    expect(await Effect.runPromise(disabledStub.wrapWithSandbox("rm -rf /tmp/x"))).toBe("rm -rf /tmp/x")
    expect(await Effect.runPromise(disabledStub.wrapWithSandbox("echo hi"))).toBe("echo hi")
  })
})
