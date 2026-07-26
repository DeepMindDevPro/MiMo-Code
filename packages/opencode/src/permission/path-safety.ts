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

// === §3.2 dangerous command patterns (verbatim from claude-code dangerousPatterns.ts:18-79) ===

export const CROSS_PLATFORM_CODE_EXEC = [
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
  "bash",
  "sh",
  "ssh",
] as const

export const DANGEROUS_BASH_PATTERNS = [
  ...CROSS_PLATFORM_CODE_EXEC,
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
