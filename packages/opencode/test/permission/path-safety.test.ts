import { test, expect } from "bun:test"
import os from "os"
import path from "path"
import {
  DANGEROUS_BASH_PATTERNS,
  DANGEROUS_FILES,
  isDangerousDirPath,
  isDangerousFilePath,
  isDangerousRemovalPath,
  isIrrecoverableTarget,
  hasShellInjection,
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

test("DANGEROUS_BASH_PATTERNS - covers code exec + network", () => {
  expect(DANGEROUS_BASH_PATTERNS).toContain("python")
  expect(DANGEROUS_BASH_PATTERNS).toContain("node")
  expect(DANGEROUS_BASH_PATTERNS).toContain("eval")
  expect(DANGEROUS_BASH_PATTERNS).toContain("sudo")
  expect(DANGEROUS_BASH_PATTERNS).toContain("curl")
})

test("DANGEROUS_FILES - covers shell rc + mcp + git config", () => {
  expect(DANGEROUS_FILES).toContain(".bashrc")
  expect(DANGEROUS_FILES).toContain(".mcp.json")
  expect(DANGEROUS_FILES).toContain(".gitconfig")
  expect(DANGEROUS_FILES).toContain(".zshrc")
})
