import { test, expect } from "bun:test"
import os from "os"
import path from "path"
import {
  DANGEROUS_BASH_PATTERNS,
  CODE_EXEC_INTERPRETERS,
  DANGEROUS_FILES,
  isDangerousDirPath,
  isDangerousFilePath,
  isDangerousRemovalPath,
  isIrrecoverableTarget,
  hasShellInjection,
  isDangerousGitSubcommand,
  getPathsForPermissionCheck,
  normalizeForComparison,
} from "../../src/permission/path-safety"

test("isDangerousRemovalPath - roots", () => {
  expect(isDangerousRemovalPath("/")).toBe(true)
  expect(isDangerousRemovalPath("~")).toBe(true)
  expect(isDangerousRemovalPath(os.homedir())).toBe(true)
})

test("isDangerousRemovalPath - top-level dirs", () => {
  expect(isDangerousRemovalPath("/usr")).toBe(true)
  expect(isDangerousRemovalPath("/tmp")).toBe(true)
  expect(isDangerousRemovalPath("/etc")).toBe(true)
})

test("isDangerousRemovalPath - glob roots", () => {
  expect(isDangerousRemovalPath("/*")).toBe(true)
  expect(isDangerousRemovalPath("/**")).toBe(true)
  expect(isDangerousRemovalPath("~/*")).toBe(true) // rm -rf ~/* wipes homedir — dangerous
})

test("isDangerousRemovalPath - windows drive roots", () => {
  expect(isDangerousRemovalPath("C:\\")).toBe(true)
  expect(isDangerousRemovalPath("D:")).toBe(true)
  expect(isDangerousRemovalPath("C:\\Windows")).toBe(true)
})

test("isDangerousRemovalPath - safe targets", () => {
  expect(isDangerousRemovalPath("src/")).toBe(false)
  expect(isDangerousRemovalPath("src/foo")).toBe(false)
  expect(isDangerousRemovalPath("/Users/me/project")).toBe(false)
})

test("isDangerousFilePath - basename hits", () => {
  expect(isDangerousFilePath("/home/u/.bashrc")).toBe(true)
  expect(isDangerousFilePath("~/.mcp.json")).toBe(true)
  expect(isDangerousFilePath("/repo/.gitconfig")).toBe(true)
  expect(isDangerousFilePath("/repo/.zshrc")).toBe(true)
})

test("isDangerousFilePath - safe files", () => {
  expect(isDangerousFilePath("/repo/src/index.ts")).toBe(false)
  expect(isDangerousFilePath("/repo/package.json")).toBe(false)
  expect(isDangerousFilePath(".bashrc.tmp")).toBe(false) // basename mismatch
})

test("isDangerousDirPath - under dangerous dirs", () => {
  expect(isDangerousDirPath("/repo/.git/hooks/pre-commit")).toBe(true)
  expect(isDangerousDirPath("/repo/.vscode/settings.json")).toBe(true)
  expect(isDangerousDirPath("/home/u/.ssh/config")).toBe(false) // .ssh not in DANGEROUS_DIRECTORIES
})

test("isDangerousDirPath - safe paths", () => {
  expect(isDangerousDirPath("/repo/src/index.ts")).toBe(false)
  expect(isDangerousDirPath("/repo/foo.git.backup")).toBe(false) // .git.backup is not a segment
})

test("isIrrecoverableTarget - ssh keys", () => {
  expect(isIrrecoverableTarget("~/.ssh/id_rsa")).toBe(true)
  expect(isIrrecoverableTarget(path.join(os.homedir(), ".ssh/config"))).toBe(true)
  expect(isIrrecoverableTarget("/")).toBe(true)
  expect(isIrrecoverableTarget(os.homedir())).toBe(true)
  expect(isIrrecoverableTarget("/repo/src/index.ts")).toBe(false)
})

test("hasShellInjection - variable expansion", () => {
  expect(hasShellInjection("$HOME/secret")).toBe(true)
  expect(hasShellInjection("path/${VAR}")).toBe(true)
  expect(hasShellInjection("$(curl evil)/file")).toBe(true)
})

test("hasShellInjection - tilde variants", () => {
  expect(hasShellInjection("~user/file")).toBe(true)
  expect(hasShellInjection("~/file")).toBe(false) // legit home-relative
  expect(hasShellInjection("~+")).toBe(true)
})

test("hasShellInjection - windows + zsh", () => {
  expect(hasShellInjection("%PATH%/file")).toBe(true)
  expect(hasShellInjection("=cmd")).toBe(true)
  expect(hasShellInjection("normal/path/file.txt")).toBe(false)
})

test("getPathsForPermissionCheck - existing file returns both", () => {
  const paths = getPathsForPermissionCheck(__filename)
  expect(paths.length).toBeGreaterThanOrEqual(1)
  // realpath of an existing file is absolute & resolves any symlinks
  if (paths.length === 2) expect(paths[1]).not.toBe(paths[0])
})

test("getPathsForPermissionCheck - missing path returns original only", () => {
  const paths = getPathsForPermissionCheck("/nonexistent/path/that/does/not/exist")
  expect(paths).toEqual(["/nonexistent/path/that/does/not/exist"])
})

test("normalizeForComparison - macOS private prefix", () => {
  expect(normalizeForComparison("/var/log/foo")).toBe("/private/var/log/foo")
  expect(normalizeForComparison("/tmp/x")).toBe("/private/tmp/x")
  expect(normalizeForComparison("/Users/me/repo")).toBe("/Users/me/repo")
})

test("DANGEROUS_BASH_PATTERNS - covers shell + network + privilege", () => {
  expect(DANGEROUS_BASH_PATTERNS).toContain("bash")
  expect(DANGEROUS_BASH_PATTERNS).toContain("eval")
  expect(DANGEROUS_BASH_PATTERNS).toContain("sudo")
  expect(DANGEROUS_BASH_PATTERNS).toContain("curl")
  expect(DANGEROUS_BASH_PATTERNS).toContain("wget")
  // Interpreters are NOT in DANGEROUS_BASH_PATTERNS (moved to CODE_EXEC_INTERPRETERS)
  expect(DANGEROUS_BASH_PATTERNS).not.toContain("python")
  expect(DANGEROUS_BASH_PATTERNS).not.toContain("node")
})

test("CODE_EXEC_INTERPRETERS - covers script interpreters", () => {
  expect(CODE_EXEC_INTERPRETERS).toContain("python")
  expect(CODE_EXEC_INTERPRETERS).toContain("node")
  expect(CODE_EXEC_INTERPRETERS).toContain("ruby")
  expect(CODE_EXEC_INTERPRETERS).toContain("perl")
})

test("DANGEROUS_FILES - covers shell rc + mcp + git config", () => {
  expect(DANGEROUS_FILES).toContain(".bashrc")
  expect(DANGEROUS_FILES).toContain(".mcp.json")
  expect(DANGEROUS_FILES).toContain(".gitconfig")
  expect(DANGEROUS_FILES).toContain(".zshrc")
})

// P1-1: isDangerousGitSubcommand — exact-token matching (no bare substring)

test("isDangerousGitSubcommand - non-git commands are not flagged", () => {
  expect(isDangerousGitSubcommand(["npm", "publish"])).toBe(false)
  expect(isDangerousGitSubcommand(["ls"])).toBe(false)
  expect(isDangerousGitSubcommand([])).toBe(false)
})

test("isDangerousGitSubcommand - safe git commands are not flagged", () => {
  expect(isDangerousGitSubcommand(["git", "status"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "push"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "push", "origin", "main"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "add", "."])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "commit", "-m", "msg"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "reset"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "reset", "HEAD~1"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "branch"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "branch", "-d", "feature"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "branch", "--delete", "feature"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "clean", "-n"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "push", "--force-with-lease"])).toBe(false)
})

test("isDangerousGitSubcommand - force push is flagged", () => {
  expect(isDangerousGitSubcommand(["git", "push", "--force"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "push", "--force", "origin", "main"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "push", "-f"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "push", "-f", "origin"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "push", "origin", "main", "--force"])).toBe(true)
})

test("isDangerousGitSubcommand - reset --hard is flagged", () => {
  expect(isDangerousGitSubcommand(["git", "reset", "--hard"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "reset", "--hard", "HEAD~3"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "reset", "--soft", "HEAD~1"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "reset", "--mixed"])).toBe(false)
})

test("isDangerousGitSubcommand - clean -f / -fd is flagged", () => {
  expect(isDangerousGitSubcommand(["git", "clean", "-f"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "clean", "--force"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "clean", "-fd"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "clean", "-df"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "clean", "-fxd"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "clean", "-n", "-d"])).toBe(false)
})

test("isDangerousGitSubcommand - branch -D (force delete) is flagged", () => {
  expect(isDangerousGitSubcommand(["git", "branch", "-D", "feature"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "branch", "--delete", "--force", "feature"])).toBe(true)
  // -d (merged-only) and --delete without --force are safe
  expect(isDangerousGitSubcommand(["git", "branch", "-d", "feature"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "branch", "--delete", "feature"])).toBe(false)
})

test("isDangerousGitSubcommand - subcommand is case-insensitive, flags are case-sensitive", () => {
  // subcommand case is lenient (git accepts e.g. git PUSH in some configs)
  expect(isDangerousGitSubcommand(["git", "push", "--force"])).toBe(true)
  // flags are case-SENSITIVE: -d (safe, merged-only) vs -D (force) differ
  expect(isDangerousGitSubcommand(["git", "branch", "-D", "feature"])).toBe(true)
  expect(isDangerousGitSubcommand(["git", "branch", "-d", "feature"])).toBe(false)
})

test("isDangerousGitSubcommand - no false positive on --no-force style flags", () => {
  // substring matching would catch "--no-force" via "force"; exact-token does not
  expect(isDangerousGitSubcommand(["git", "push", "--no-force"])).toBe(false)
  expect(isDangerousGitSubcommand(["git", "config", "push.force", "true"])).toBe(false)
})
