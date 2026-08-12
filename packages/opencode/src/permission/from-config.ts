import os from "os"
import { ConfigPermission } from "@/config/permission"
import type { Ruleset } from "./index"

function expand(pattern: string): string {
  if (pattern.startsWith("~/")) return os.homedir() + pattern.slice(1)
  if (pattern === "~") return os.homedir()
  if (pattern.startsWith("$HOME/")) return os.homedir() + pattern.slice(5)
  if (pattern.startsWith("$HOME")) return os.homedir() + pattern.slice(5)
  return pattern
}

export function fromConfig(permission: ConfigPermission.Info) {
  const ruleset: Ruleset = []
  // E34: skip non-Rule config fields. ObjectShape now carries `sandbox` (and
  // later mode/classifier); without this guard, fromConfig would treat
  // `sandbox:{enabled:true,...}` as a Rule and push garbage rules
  // ({permission:"enabled", action:true}) — polluting every tool's eval.
  const NON_RULE_KEYS = new Set(["__originalKeys", "sandbox", "mode", "classifier"])
  for (const [key, value] of Object.entries(permission)) {
    if (NON_RULE_KEYS.has(key)) continue
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" })
      continue
    }
    ruleset.push(
      ...Object.entries(value).map(([pattern, action]) => ({ permission: key, pattern: expand(pattern), action })),
    )
  }
  return ruleset
}
