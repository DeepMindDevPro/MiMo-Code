import { test, expect } from "bun:test"
import { evaluatePipeline, type Rule } from "../../src/permission"

// Helper: build a ruleset with one rule.
const rs = (action: Rule["action"]): Rule[] => [{ permission: "bash", pattern: "*", action }]

test("Step 1: safetyCheck=true forces ask (bypass-immune) regardless of mode", () => {
  for (const mode of ["default", "bypass", "plan", "acceptEdits", "auto"] as const) {
    const r = evaluatePipeline({
      permission: "bash",
      pattern: "*",
      mode,
      ruleset: rs("allow"),
      metadata: { safetyCheck: true },
    })
    expect(r.action).toBe("ask")
    expect(r.bypassImmune).toBe(true)
  }
})

test("Step 2: explicit deny rule wins (except when safetyCheck forces ask)", () => {
  const r = evaluatePipeline({
    permission: "bash",
    pattern: "*",
    mode: "default",
    ruleset: rs("deny"),
  })
  expect(r.action).toBe("deny")
})

test("Step 2: deny still wins in bypass mode (bypass only skips ask, not deny)", () => {
  const r = evaluatePipeline({
    permission: "bash",
    pattern: "*",
    mode: "bypass",
    ruleset: rs("deny"),
  })
  expect(r.action).toBe("deny")
})

test("Step 3 bypass: ask rule becomes allow", () => {
  const r = evaluatePipeline({
    permission: "bash",
    pattern: "*",
    mode: "bypass",
    ruleset: rs("ask"),
  })
  expect(r.action).toBe("allow")
})

test("Step 3 plan: write permissions denied (read-only)", () => {
  for (const perm of ["edit", "write", "external_directory"]) {
    const r = evaluatePipeline({
      permission: perm,
      pattern: "*",
      mode: "plan",
      ruleset: rs("ask"),
    })
    expect(r.action).toBe("deny")
  }
})

test("Step 3 plan: read permissions follow rule", () => {
  const r = evaluatePipeline({
    permission: "bash",
    pattern: "*",
    mode: "plan",
    ruleset: rs("ask"),
  })
  expect(r.action).toBe("ask") // bash isn't in WRITE_PERMISSIONS, rule=ask preserved
})

test("Step 3 acceptEdits: write permissions auto-allowed", () => {
  const r = evaluatePipeline({
    permission: "edit",
    pattern: "src/file.ts",
    mode: "acceptEdits",
    ruleset: rs("ask"),
  })
  expect(r.action).toBe("allow")
})

test("Step 3 acceptEdits: non-write follows rule", () => {
  const r = evaluatePipeline({
    permission: "bash",
    pattern: "*",
    mode: "acceptEdits",
    ruleset: rs("ask"),
  })
  expect(r.action).toBe("ask")
})

test("Step 3 auto: returns rule (classifier is in wrap layer, not here)", () => {
  const r = evaluatePipeline({
    permission: "bash",
    pattern: "*",
    mode: "auto",
    ruleset: rs("ask"),
  })
  expect(r.action).toBe("ask") // NOT allow — classifier decides in Tool.execute wrap
})

test("Step 3 default: returns rule unchanged", () => {
  const r = evaluatePipeline({
    permission: "bash",
    pattern: "*",
    mode: "default",
    ruleset: rs("ask"),
  })
  expect(r.action).toBe("ask")
})

test("safetyCheck takes precedence over deny rule", () => {
  // A dangerous path with an explicit deny rule still asks (bypass-immune ask
  // lets the user see & approve, rather than silently deny). This matches
  // claude-code's safetyCheck → ask semantics.
  const r = evaluatePipeline({
    permission: "edit",
    pattern: "~/.bashrc",
    mode: "default",
    ruleset: rs("deny"),
    metadata: { safetyCheck: true },
  })
  expect(r.action).toBe("ask")
  expect(r.bypassImmune).toBe(true)
})

test("allow rule with safetyCheck still asks (safetyCheck overrides allow)", () => {
  const r = evaluatePipeline({
    permission: "edit",
    pattern: "~/.bashrc",
    mode: "bypass",
    ruleset: rs("allow"),
    metadata: { safetyCheck: true },
  })
  expect(r.action).toBe("ask")
  expect(r.bypassImmune).toBe(true)
})
