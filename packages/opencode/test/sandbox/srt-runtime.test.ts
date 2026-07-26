import { test, expect } from "bun:test"
import { SandboxManager } from "@anthropic-ai/sandbox-runtime"

test("srt wrapWithSandbox produces a sandbox-exec wrapped command (real runtime)", async () => {
  // This is the REAL OS-sandbox mechanism. If this passes, the sandbox actually
  // wraps commands with sandbox-exec + Seatbelt profile (not just typechecks).
  const dep = SandboxManager.checkDependencies()
  if (dep.errors.length > 0) {
    console.log("srt deps missing (ripgrep?), skipping:", dep.errors)
    return // skip if deps missing
  }
  await SandboxManager.initialize({
    filesystem: { denyRead: ["~/.ssh"], allowRead: [], allowWrite: ["/tmp"], denyWrite: [".env"] },
    network: { allowedDomains: [], deniedDomains: [] },
    allowAppleEvents: false,
    enableWeakerNetworkIsolation: false,
  } as never)
  const wrapped = await SandboxManager.wrapWithSandbox("echo hello", "/bin/sh")
  expect(wrapped).toContain("sandbox-exec")
  expect(wrapped).toContain("echo hello")
  await SandboxManager.reset()
})

test("srt checkDependencies returns {warnings, errors} shape (E23)", () => {
  const dep = SandboxManager.checkDependencies()
  expect(dep).toHaveProperty("errors")
  expect(dep).toHaveProperty("warnings")
  expect(Array.isArray(dep.errors)).toBe(true)
})
