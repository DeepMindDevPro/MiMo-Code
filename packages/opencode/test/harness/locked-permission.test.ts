import { describe, test, expect } from "bun:test"
import { mergeTightenOnly, merge, evaluate, type Rule } from "@/permission"

const deny = (permission: string, pattern: string): Rule => ({ permission, pattern, action: "deny" })
const allow = (permission: string, pattern: string): Rule => ({ permission, pattern, action: "allow" })
const ask = (permission: string, pattern: string): Rule => ({ permission, pattern, action: "ask" })

describe("locked permission — R1 part 3 (mergeTightenOnly)", () => {
  test("P0-U11a: keeps user deny rules (tightening)", () => {
    const defaults = [deny("edit", "*.env")]
    const user = [deny("edit", "*.tmp")]
    const merged = mergeTightenOnly(defaults, user)
    // both denies present; evaluate denies *.tmp
    expect(merged.length).toBe(2)
    expect(evaluate("edit", "foo.tmp", merged).action).toBe("deny")
  })

  test("P0-U11b: drops user allow rules that would relax defaults", () => {
    const defaults = [deny("edit", "*.env")]
    const user = [allow("edit", "*.env")] // would relax the deny
    const merged = mergeTightenOnly(defaults, user)
    // user allow dropped → only defaults deny remains → *.env still denied
    expect(merged.length).toBe(1)
    expect(merged[0].action).toBe("deny")
    expect(evaluate("edit", "secrets.env", merged).action).toBe("deny")
  })

  test("P0-U11c: drops ALL allow/ask from user (conservative)", () => {
    const defaults = [deny("edit", "*.env")]
    const user = [
      allow("edit", "*.log"), // no default conflict, but still dropped (locked = no new allows)
      ask("bash", "*"),
      deny("edit", "*.key"),
    ]
    const merged = mergeTightenOnly(defaults, user)
    // only the deny survives from user
    expect(merged.filter((r) => r.action === "deny").length).toBe(2)
    expect(merged.filter((r) => r.action !== "deny").length).toBe(0)
  })

  test("P0-U11d: contrast — plain merge WOULD relax (proves tighten-only is needed)", () => {
    const defaults = [deny("edit", "*.env")]
    const user = [allow("edit", "*.env")]
    // plain merge: user allow comes after, wins → relaxed
    const plain = merge(defaults, user)
    expect(evaluate("edit", "secret.env", plain).action).toBe("allow")
    // tighten-only: still denied
    const tight = mergeTightenOnly(defaults, user)
    expect(evaluate("edit", "secret.env", tight).action).toBe("deny")
  })
})
