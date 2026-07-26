import { test, expect } from "bun:test"
import os from "os"
import { Permission } from "../../src/permission"

// E34: ObjectShape now carries `sandbox` (later mode/classifier). Without the
// NON_RULE_KEYS guard, fromConfig would expand `sandbox:{enabled:true,...}` into
// garbage rules ({permission:"enabled", action:true}) and pollute every tool's
// permission eval. This test pins the guard.
test("fromConfig skips the sandbox field — no garbage rules", () => {
  const input = {
    bash: "ask",
    edit: { ".": "allow" },
    sandbox: { enabled: true, failIfUnavailable: false },
    mode: "auto",
    classifier: { enabled: true, failClosed: true },
  } as unknown as Permission.Ruleset extends Array<infer R>
    ? Parameters<typeof Permission.fromConfig>[0]
    : never
  const ruleset = Permission.fromConfig(input as never)

  // sandbox object must NOT become a rule
  expect(ruleset.find((r) => r.permission === "sandbox")).toBeUndefined()
  // its inner keys (enabled / failIfUnavailable) must NOT leak as rules either
  expect(ruleset.find((r) => r.permission === "enabled")).toBeUndefined()
  expect(ruleset.find((r) => r.permission === "failIfUnavailable")).toBeUndefined()
  // mode (string "auto" — not a legal Action) must NOT become a rule
  expect(ruleset.find((r) => r.permission === "mode")).toBeUndefined()
  // classifier object must NOT become a rule
  expect(ruleset.find((r) => r.permission === "classifier")).toBeUndefined()
  // legit rules survive
  expect(ruleset.find((r) => r.permission === "bash" && r.action === "ask")).toBeDefined()
  expect(ruleset.find((r) => r.permission === "edit" && r.pattern === ".")).toBeDefined()
})

test("fromConfig still expands normal rule maps", () => {
  const ruleset = Permission.fromConfig({
    bash: "ask",
    edit: { ".": "allow", "~/.ssh": "deny" },
  } as never)
  expect(ruleset).toContainEqual({ permission: "bash", pattern: "*", action: "ask" })
  expect(ruleset).toContainEqual({ permission: "edit", pattern: ".", action: "allow" })
  expect(ruleset).toContainEqual({ permission: "edit", pattern: os.homedir() + "/.ssh", action: "deny" })
})
