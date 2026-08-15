import os from "os"
import { Effect, Layer, Context, Schema } from "effect"
import { SandboxManager as SrtManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime"
import { Config as ConfigService } from "@/config"
import { ConfigPermission } from "@/config/permission"
import type { ConfigSandbox } from "@/config/sandbox"

// §4.2 — SandboxService: Effect adapter over @anthropic-ai/sandbox-runtime (srt).
// macOS only (sandbox-exec + Seatbelt). E1: only isolates bash subprocesses —
// write/edit tools go through Bun.file and are defended by Layer 0, not here.

// E37: Schema.TaggedError doesn't exist in effect 4.0.0-beta.48 (only
// TaggedErrorClass). The whole codebase uses TaggedErrorClass (permission/
// index.ts:103, auth/index.ts:38 ...). Mirror that.
export class SandboxError extends Schema.TaggedErrorClass<SandboxError>()("SandboxError", {
  reason: Schema.String,
}) {}

export interface SandboxInterface {
  readonly isEnabled: () => boolean
  readonly initialize: (cwd?: string) => Effect.Effect<void, SandboxError>
  readonly wrapWithSandbox: (command: string, opts?: {
    shell?: string
    cwd?: string
    customConfig?: Partial<SandboxRuntimeConfig>
  }) => Effect.Effect<string, SandboxError>
  readonly reset: () => Effect.Effect<void>
  readonly getViolationStore: () => Effect.Effect<ReturnType<typeof SrtManager.getSandboxViolationStore> | null>
}

export class SandboxService extends Context.Service<SandboxService, SandboxInterface>()("@opencode/Sandbox") {}

// §4.3 convertConfig — E16: cwd passed in by caller (session cwd, not process.cwd).
// E39: after E38 changed fields to optional, every spread must ?? [] / ?? false
// or spreading undefined throws TypeError.
function convertConfig(config: ConfigSandbox.Info, cwd: string): SandboxRuntimeConfig {
  const fs = config.filesystem
  const net = config.network
  const allowWrite = [
    cwd,
    "/tmp",
    ...(fs?.allowWrite ?? []),
  ]
  const denyWrite = [
    ".env",
    ...(fs?.denyWrite ?? []),
    // srt internally force-denies .bashrc/.zshrc/.gitconfig/.mcp.json/.git/hooks
  ]
  const denyRead = [
    "~/.ssh",
    ...(fs?.denyRead ?? []),
  ]
  return {
    filesystem: {
      denyRead,
      allowRead: fs?.allowRead ?? [],
      allowWrite,
      denyWrite,
    },
    network: {
      allowedDomains: net?.allowedDomains ?? [],
      deniedDomains: net?.deniedDomains ?? [],
    },
    // M3 single-machine: no Apple Events (prevents code-exec escape)
    allowAppleEvents: false,
    enableWeakerNetworkIsolation: false,
  } as SandboxRuntimeConfig
}
export const layer = Layer.effect(SandboxService, Effect.gen(function* () {
  const cfgSvc = yield* ConfigService.Service
  // Defensive: building this layer must not hard-fail when no instance
  // context exists (cold builds of AppLayer outside `Instance.provide`).
  // `Config.get` is instance-scoped (InstanceState → Instance.current); with
  // no AsyncLocalStorage store it throws NotFound. Degrade to sandbox-disabled
  // (fail-open) in that case — instance-scoped callers rebuild with a real
  // context and pick up the actual config.
  const cfgExit = yield* cfgSvc.get().pipe(Effect.exit)
  const cfg = cfgExit._tag === "Success" ? cfgExit.value : undefined
  const sandboxCfg = cfg ? ConfigPermission.sandboxConfig(cfg.permission) : undefined
  const config: ConfigSandbox.Info = sandboxCfg ?? { enabled: false, failIfUnavailable: false }
  let initialized = false

  // E23: checkDependencies is SYNCHRONOUS (returns SandboxDependencyCheck, not a
  // Promise). srt internally does `if (deps.errors.length > 0) throw`.
  const ensureInit = Effect.fn("Sandbox.ensureInit")(function* (cwd?: string) {
    if (initialized || !config.enabled) return
    if (process.platform !== "darwin") {
      if (config.failIfUnavailable) {
        return yield* Effect.fail(new SandboxError({ reason: "sandbox requires macOS (sandbox-exec + Seatbelt)" }))
      }
      return // fail-open
    }
    const dep = SrtManager.checkDependencies()
    if (dep.errors.length > 0 && config.failIfUnavailable) {
      return yield* Effect.fail(
        new SandboxError({ reason: `ripgrep not found: ${dep.errors.join(", ")}; run: brew install ripgrep` }),
      )
    }
    const runtimeConfig = convertConfig(config, cwd ?? process.cwd())
    yield* Effect.tryPromise({
      try: () => SrtManager.initialize(runtimeConfig),
      catch: (e) => new SandboxError({ reason: `srt initialize failed: ${e}` }),
    })
    initialized = true
  })

  return {
    isEnabled: () => config.enabled === true,
    initialize: (cwd?: string) => ensureInit(cwd),
    wrapWithSandbox: (command, opts) =>
      Effect.gen(function* () {
        if (!config.enabled) return command // fail-open when disabled
        yield* ensureInit(opts?.cwd)
        if (!initialized) return command // init failed + fail-open
        const shell = opts?.shell ?? "/bin/sh"
        // fail-open: wrap failure returns original command unless failIfUnavailable.
        // catchTag on SandboxError mirrors account.ts:63 / workflow/runtime.ts:1214.
        const wrapped = yield* Effect.tryPromise({
          try: () => SrtManager.wrapWithSandbox(command, shell, opts?.customConfig),
          catch: (e) => new SandboxError({ reason: `wrap failed: ${e}` }),
        }).pipe(
          Effect.catchTag("SandboxError", (e) =>
            config.failIfUnavailable ? Effect.fail(e) : Effect.succeed(command),
          ),
        )
        return wrapped
      }),
    reset: () =>
      Effect.gen(function* () {
        if (initialized) {
          yield* Effect.tryPromise({
            try: () => SrtManager.reset(),
            catch: () => new SandboxError({ reason: "reset failed" }),
          }).pipe(Effect.catchTag("SandboxError", () => Effect.void))
          initialized = false
        }
      }),
    getViolationStore: () =>
      Effect.succeed(config.enabled === true && initialized ? SrtManager.getSandboxViolationStore() : null),
  }
}))

export const defaultLayer = layer.pipe(Layer.provide(ConfigService.defaultLayer))

// Disabled stub — no-op sandbox. Used as bash init's default capture (path C:
// bash init does NOT yield SandboxService tag, keeping Tool.define R=never;
// execute reads the real service from Effect.context at call time). Also backs
// disabledLayer for tests / contexts where srt must not initialize.
export const disabledStub: SandboxInterface = {
  isEnabled: () => false,
  initialize: () => Effect.void,
  wrapWithSandbox: (command) => Effect.succeed(command),
  reset: () => Effect.void,
  getViolationStore: () => Effect.succeed(null),
}

export const disabledLayer = Layer.succeed(SandboxService, disabledStub)
