import { Effect } from "effect"

/**
 * Crash injector (§6.4, two levels).
 *
 * - L1 (in-process): defect the current fiber via `Effect.die`. Use to inject
 *   crashes at chosen program points (drain-window, claim-commit boundary).
 * - L2 (subprocess): spawn a real child process and SIGKILL it. Use for
 *   process-level crash recovery (startup compensation scan, §4.5).
 *
 * L1 covers the orDie path (§4.2 P0-U4) and the drain crash-window matrix
 * (§6.5 P2). L2 covers the crash matrix scenarios A/B (§6.6.4).
 */

/** L1: defect the current fiber with an Error. */
export const die = (message = "injected crash"): Effect.Effect<never> =>
  Effect.die(new Error(message))

/** L1: defect the current fiber with an arbitrary defect value. */
export const dieWith = <A>(defect: A): Effect.Effect<never> => Effect.die(defect)

export interface Spawned {
  readonly pid: number
  readonly kill: Effect.Effect<void>
  readonly exited: Effect.Effect<number>
}

/**
 * L2: spawn a subprocess, expose its pid, a SIGKILL Effect, and an Effect that
 * resolves to the exit code once the process terminates. `cmd` is run via
 * `Bun.spawn`; the test owns the lifecycle.
 */
export const spawnForKill = (opts: {
  cmd: string[]
  cwd?: string
  signal?: "SIGKILL" | "SIGTERM"
}): Spawned => {
  const proc = Bun.spawn({ cmd: opts.cmd, cwd: opts.cwd, stdio: ["ignore", "pipe", "pipe"] })
  const pid = proc.pid
  return {
    pid,
    kill: Effect.sync(() => {
      try {
        process.kill(pid, opts.signal ?? "SIGKILL")
      } catch {
        // already exited
      }
    }),
    exited: Effect.promise(() => proc.exited.then((c) => c).catch(() => -1)),
  }
}
