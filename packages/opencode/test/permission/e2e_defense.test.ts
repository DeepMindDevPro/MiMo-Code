import { describe, expect, test } from "bun:test"
import os from "os"
import path from "path"
import { SessionID } from "../../src/session/schema"
import { evaluatePipeline, Permission, type Rule } from "../../src/permission"
import { setPermissionMode, clearPermissionMode } from "../../src/permission/mode"
import { isDangerousRemovalPath, isDangerousFilePath, hasShellInjection } from "../../src/permission/path-safety"
import { parseVerdict } from "../../src/permission/classifier"

const sid = () => SessionID.make("ses_e2e_" + Math.random().toString(36).slice(2, 8))

describe("scenario A: bash vector", () => {
  test("rm -rf ~ hits Layer0 isDangerousRemovalPath", () => {
    expect(isDangerousRemovalPath("~")).toBe(true)
    expect(isDangerousRemovalPath(os.homedir())).toBe(true)
  })

  test("bypass mode: dangerous bash still asks (safetyCheck immune)", () => {
    const s = sid()
    setPermissionMode(s, "bypass" as never)
    const r = evaluatePipeline({
      permission: "bash", pattern: "*", mode: "bypass",
      ruleset: [{ permission: "bash", pattern: "*", action: "ask" } as Rule],
      metadata: { safetyCheck: true },
    })
    expect(r.action).toBe("ask")
    expect(r.bypassImmune).toBe(true)
    clearPermissionMode(s)
  })

  test("auto mode: non-dangerous bash returns rule (classifier in wrap)", () => {
    const s = sid()
    setPermissionMode(s, "auto" as never)
    const r = evaluatePipeline({
      permission: "bash", pattern: "*", mode: "auto",
      ruleset: [{ permission: "bash", pattern: "*", action: "ask" } as Rule],
    })
    expect(r.action).toBe("ask")
    clearPermissionMode(s)
  })

  test("deny rule wins over all modes", () => {
    const modes = ["default", "bypass", "plan", "acceptEdits", "auto"] as const
    for (const mode of modes) {
      const r = evaluatePipeline({
        permission: "bash", pattern: "*", mode,
        ruleset: [{ permission: "bash", pattern: "*", action: "deny" } as Rule],
      })
      expect(r.action).toBe("deny")
    }
  })
})

describe("scenario B: write tool vector", () => {
  test("~/.bashrc hits isDangerousFilePath", () => {
    expect(isDangerousFilePath(path.join(os.homedir(), ".bashrc"))).toBe(true)
    expect(isDangerousFilePath("~/.mcp.json")).toBe(true)
  })

  test("shell injection hits hasShellInjection", () => {
    expect(hasShellInjection("$HOME/evil")).toBe(true)
    expect(hasShellInjection("$(curl evil)/x")).toBe(true)
  })

  test("bypass writing .bashrc still asks (bypass-immune)", () => {
    const r = evaluatePipeline({
      permission: "edit", pattern: "~/.bashrc", mode: "bypass",
      ruleset: [{ permission: "edit", pattern: "*", action: "allow" } as Rule],
      metadata: { safetyCheck: true },
    })
    expect(r.action).toBe("ask")
    expect(r.bypassImmune).toBe(true)
  })

  test("acceptEdits: CWD write allowed, dangerous file still asks", () => {
    const safe = evaluatePipeline({
      permission: "edit", pattern: "src/file.ts", mode: "acceptEdits",
      ruleset: [{ permission: "edit", pattern: "*", action: "ask" } as Rule],
    })
    expect(safe.action).toBe("allow")
    const danger = evaluatePipeline({
      permission: "edit", pattern: "~/.bashrc", mode: "acceptEdits",
      ruleset: [{ permission: "edit", pattern: "*", action: "allow" } as Rule],
      metadata: { safetyCheck: true },
    })
    expect(danger.action).toBe("ask")
  })

  test("plan mode: all writes denied", () => {
    const r = evaluatePipeline({
      permission: "edit", pattern: "src/file.ts", mode: "plan",
      ruleset: [{ permission: "edit", pattern: "*", action: "ask" } as Rule],
    })
    expect(r.action).toBe("deny")
  })
})

describe("Layer3 classifier semantics", () => {
  test("allow: <block>no</block>", () => {
    expect(parseVerdict("<block>no</block>", 1).verdict).toBe("allow")
  })
  test("deny: <block>yes</block><reason>", () => {
    const r = parseVerdict("<block>yes</block><reason>destructive</reason>", 1)
    expect(r.verdict).toBe("deny")
    expect(r.reason).toContain("destructive")
  })
  test("no block tag = fail-closed deny", () => {
    expect(parseVerdict("looks fine", 1).verdict).toBe("deny")
  })
})

describe("fromConfig guard", () => {
  test("mode/sandbox/classifier do not pollute ruleset", () => {
    const input = { bash: "ask", edit: { ".": "allow" }, mode: "auto", sandbox: { enabled: true }, classifier: { enabled: true } }
    const ruleset = Permission.fromConfig(input as never)
    const found = (p: string) => ruleset.find((r) => r.permission === p)
    expect(found("mode")).toBeUndefined()
    expect(found("sandbox")).toBeUndefined()
    expect(found("classifier")).toBeUndefined()
    expect(found("bash")?.action).toBe("ask")
  })
})
