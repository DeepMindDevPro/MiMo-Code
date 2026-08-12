import * as fs from "fs"
import * as os from "os"
import * as path from "path"

/**
 * Layer 0 path-safety guardrails — deterministic, pure-TS, zero deps (except
 * fs.realpathSync). Ported from claude-code filesystem.ts / pathValidation.ts /
 * dangerousPatterns.ts. Always-on; bypass-immune (the caller marks safetyCheck
 * on the ctx.ask so evaluatePipeline Step1 forces ask even in bypass mode).
 *
 * This module is the single source of truth for dangerous-path judgment. Both
 * assertWriteAllowed (§3.4 Layer 0 injection) and the bash/write safetyCheck
 * hooks (〇-K) call these pure functions — drift is impossible by construction.
 */

// === §3.1 dangerous files / directories (verbatim from claude-code filesystem.ts:57-79) ===

export const DANGEROUS_FILES = [
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
  ".ripgreprc",
  ".mcp.json",
  ".claude.json",
] as const

export const DANGEROUS_DIRECTORIES = [".git", ".vscode", ".idea", ".claude"] as const

// SSH keys / cloud creds — claude-code handles via srt denyRead; we double-cover.
export const DANGEROUS_READ_PATHS = ["~/.ssh", "~/.aws/credentials", "~/.gnupg"] as const

/** basename hits the dangerous-files list (.bashrc / .mcp.json / .gitconfig ...) */
export function isDangerousFilePath(p: string): boolean {
  const base = path.basename(p)
  return (DANGEROUS_FILES as readonly string[]).includes(base)
}

/** path falls under a dangerous directory (incl. .git/hooks, .git/config subpaths) */
export function isDangerousDirPath(p: string): boolean {
  const segs = p.split(path.sep)
  return (DANGEROUS_DIRECTORIES as readonly string[]).some((d) => segs.includes(d))
}

/** rm -rf of an irrecoverable target — hard-deny (no legitimate scenario). */
export function isDangerousRemovalPath(target: string): boolean {
  if (target === "/" || target === "~" || target === os.homedir()) return true
  if (target.endsWith("/*") || target.endsWith("/**")) return true
  if (path.dirname(target) === "/") return true // /usr /tmp /etc
  if (/^[A-Za-z]:[\\\/]?$/.test(target)) return true // C:\ C:/ D:
  if (/^[A-Za-z]:[\\\/][^\\\/]+$/.test(target)) return true // C:\Windows C:/Windows
  return false
}

/** Irrecoverable: rm -rf /, ~, ~/.ssh — hard-deny tier (§3.4 two-level design). */
export function isIrrecoverableTarget(p: string): boolean {
  if (isDangerousRemovalPath(p)) return true
  if (p.startsWith("~/.ssh")) return true
  if (p.startsWith(path.join(os.homedir(), ".ssh"))) return true
  return false
}

// === §3.2 dangerous command patterns ===
//
// Split into two tiers:
//
// 1. SAFETY_CHECK_BASH_PATTERNS — bypass-immune (safetyCheck=true). These
//    commands can cause irreversible damage or exfiltrate data. "Allow always"
//    NEVER overrides them — the user is re-prompted every time. Reserved for:
//    - Privilege escalation (sudo)
//    - Network egress (curl, wget)
//    - Shell injection vectors (eval, exec, env, xargs)
//    - Shell invocations (bash, sh, zsh, fish, ssh)
//
// 2. CODE_EXEC_INTERPRETERS — NOT bypass-immune. Script interpreters (python,
//    node, ruby, etc.) execute arbitrary code, but they are the bread-and-butter
//    of AI coding workflows. Marking them as safetyCheck=true made "Allow always"
//    useless — every `python script.py` would re-prompt forever because
//    evaluatePipeline Step 2 short-circuits before checking approved rules.
//    These still get a normal "ask" on first use (no explicit allow rule), but
//    "Allow always" now works: the saved rule matches and the call proceeds.

export const CODE_EXEC_INTERPRETERS = [
  "python",
  "python3",
  "python2",
  "node",
  "deno",
  "tsx",
  "ruby",
  "perl",
  "php",
  "lua",
  "npx",
  "bunx",
  "npm run",
  "yarn run",
  "pnpm run",
  "bun run",
] as const

// Retained for backward compatibility — includes interpreters for code that
// still wants the full list (e.g. display/logging). NOT used for safetyCheck.
export const CROSS_PLATFORM_CODE_EXEC = [
  ...CODE_EXEC_INTERPRETERS,
  "bash",
  "sh",
  "ssh",
] as const

export const DANGEROUS_BASH_PATTERNS = [
  "bash",
  "sh",
  "ssh",
  "zsh",
  "fish",
  "eval",
  "exec",
  "env",
  "xargs",
  "sudo",
  "curl",
  "wget", // network egress — pair with sandbox domain allowlist
] as const

// === §3.3 symlink symmetric resolution + shell-injection interception ===

/**
 * Returns [original, realpath] when the resolved path differs — permission
 * checks must test BOTH so a symlink can't smuggle a dangerous target past the
 * basename/dir checks. Missing path → original only (no realpath available).
 */
export function getPathsForPermissionCheck(p: string): string[] {
  const paths = [p]
  try {
    const resolved = fs.realpathSync(p)
    if (resolved !== p) paths.push(resolved)
  } catch {
    // path doesn't exist yet — original is the only signal
  }
  return paths
}

/** macOS /var → /private/var, /tmp → /private/tmp normalization for comparison. */
export function normalizeForComparison(p: string): string {
  return p.replace(/^\/var\//, "/private/var/").replace(/^\/tmp\//, "/private/tmp/")
}

/**
 * Shell-expansion injection interception (claude-code pathValidation.ts:401-436).
 * A path argument containing these is never a literal file path — treat as
 * injection, hard-deny (no legitimate write target needs $VAR / ~user / $(cmd)).
 */
export function hasShellInjection(p: string): boolean {
  if (p.startsWith("~") && !p.startsWith("~/")) return true // ~user ~+ ~-
  if (p.includes("$")) return true // $VAR ${VAR} $(cmd)
  if (p.includes("%")) return true // %VAR% (Windows)
  if (p.startsWith("=")) return true // =cmd (zsh equals)
  return false
}

/**
 * P1-1 — detect dangerous git subcommands via exact token matching (not bare
 * substring, which both false-positives `--no-force` and false-negatives
 * shell-split workarounds like `"git push --fo""rce"`). `tokens[0]` must be
 * "git"; the subcommand + flags are inspected as discrete tokens.
 *
 * Marks the command for bypass-immune human ask (safetyCheck) — the user can
 * still approve, but the AI agent cannot auto-allow it. Hard-deny for the
 * subset with no legitimate use in a coding session (force push) lives in the
 * default permission deny rules (P1-2, agent.ts).
 */
export function isDangerousGitSubcommand(tokens: readonly string[]): boolean {
  if (tokens[0]?.toLowerCase() !== "git") return false
  const sub = tokens[1]?.toLowerCase()
  const flags = tokens.slice(2)
  // case-SENSITIVE flag match: git short flags are case-sensitive (-d vs -D
  // are distinct operations for `git branch`). Subcommand stays lenient.
  const has = (f: string) => flags.includes(f)
  // combined short flags like -fd, -df, -fx for `git clean`
  const hasCombined = (ch: string) =>
    flags.some((t) => /^-[a-z]+$/i.test(t) && t.toLowerCase().includes(ch))
  switch (sub) {
    case "push":
      // --force / -f force-push. --force-with-lease is intentionally NOT
      // flagged here (it carries its own remote-divergence guard) — it is left
      // to the deny-rule layer if the operator wishes to block it.
      return has("--force") || has("-f")
    case "reset":
      return has("--hard")
    case "clean":
      // -f / --force / -fd / -df (force + recurse). -fdx etc. covered by hasCombined.
      return has("-f") || has("--force") || hasCombined("f")
    case "branch":
      // -D force-delete (refuses-unmerged). -d / --delete (merged-only) are safe.
      return has("-D") || (has("--delete") && (has("--force") || has("-f")))
    default:
      return false
  }
}
