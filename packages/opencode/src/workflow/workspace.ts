import path from "path"
import { Filesystem } from "@/util"
import { Glob } from "@mimo-ai/shared/util/glob"
import { realpath } from "fs/promises"

// Resolve a guest-supplied relative path against the workspace root, refusing
// any path that escapes the root by LEXICAL means (parent traversal `..`, or an
// escaping-absolute path). Additionally resolves realpath to catch symlink escapes
// — a pre-existing symlink INSIDE the workspace that points OUTSIDE it would pass
// the lexical check but follow the link out of the jail. The realpath check
// ensures the resolved path actually stays within the workspace root.
export async function resolveInWorkspace(root: string, rel: string): Promise<string> {
  const abs = path.resolve(root, rel)
  // Phase 1: lexical check (fast, catches most escapes)
  if (abs !== root && !Filesystem.contains(root, abs)) {
    throw new Error(`workspace path escapes the workspace root: ${JSON.stringify(rel)}`)
  }
  // Phase 2: realpath check (catches symlink escapes)
  try {
    const real = await realpath(abs)
    const realRoot = await realpath(root)
    if (real !== realRoot && !(real.startsWith(realRoot + path.sep) || real === realRoot)) {
      throw new Error(`symlink escape: ${abs} → ${real}`)
    }
  } catch (err: any) {
    if (err.code === "ENOENT") return abs // file does not exist, allow
    throw err
  }
  return abs
}

// Build the workspace-jailed file host fns for a given root. readFile returns
// null for a missing file (a branchable condition) but throws on a jail escape
// (a bug). writeFile auto-creates parent dirs (Filesystem.write mkdir-on-ENOENT).
export function makeFileHooks(root: string) {
  return {
    async readFile(rel: unknown): Promise<string | null> {
      const abs = await resolveInWorkspace(root, String(rel))
      if (!(await Filesystem.exists(abs))) return null
      return Filesystem.readText(abs)
    },
    async writeFile(rel: unknown, content: unknown): Promise<void> {
      const abs = await resolveInWorkspace(root, String(rel))
      await Filesystem.write(abs, String(content))
    },
    async exists(rel: unknown): Promise<boolean> {
      try {
        const abs = await resolveInWorkspace(root, String(rel))
        return Filesystem.exists(abs)
      } catch {
        return false
      }
    },
    async glob(pattern: unknown): Promise<string[]> {
      // Determinism: fan-out order derives from this list and the journal's
      // occurrence index keys on call order, so the result MUST be stable —
      // sort lexicographically. Returns paths relative to the workspace root
      // (the guest never sees absolute host paths). include "all" → files + dirs
      // (sub-project units like crates are dirs). dot:true matches existing callers.
      const abs = await Glob.scan(String(pattern), {
        cwd: root,
        absolute: true,
        include: "all",
        dot: true,
      })
      // Jail: Glob.scan's `cwd` does NOT confine matches — a guest pattern with `..`
      // or an absolute path escapes the workspace. The other file fns re-jail via
      // resolveInWorkspace; glob must filter its RESULTS. A match outside root maps to
      // a relative path starting with `..` (or an absolute path on some inputs), so
      // drop those. Empty-string (the root itself) is also dropped. Then sort for
      // deterministic fan-out order.
      return abs
        .map((p) => path.relative(root, p))
        .filter((rel) => rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel))
        .sort()
    },
  }
}
