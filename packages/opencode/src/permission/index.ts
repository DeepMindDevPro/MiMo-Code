import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { ConfigPermission } from "@/config/permission"
import { InstanceState } from "@/effect"
import { ProjectID } from "@/project/schema"
import { MessageID, SessionID } from "@/session/schema"
import { PermissionTable } from "@/session/session.sql"
import { Database, eq } from "@/storage"
import { zod } from "@/util/effect-zod"
import { Log } from "@/util"
import { withStatics } from "@/util/schema"
import { Wildcard } from "@/util"
import { Deferred, Effect, Layer, Schema, Context, Option } from "effect"
import os from "os"
import { evaluate as evalRule } from "./evaluate"
import { layer as classifierLayer } from "./classifier"
import { PermissionID } from "./schema"
import { type Mode, getPermissionMode, setPermissionMode } from "./mode"

const log = Log.create({ service: "permission" })

export const Action = Schema.Literals(["allow", "deny", "ask"])
  .annotate({ identifier: "PermissionAction" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type Action = Schema.Schema.Type<typeof Action>

export class Rule extends Schema.Class<Rule>("PermissionRule")({
  permission: Schema.String,
  pattern: Schema.String,
  action: Action,
}) {
  static readonly zod = zod(this)
}

export const Ruleset = Schema.mutable(Schema.Array(Rule))
  .annotate({ identifier: "PermissionRuleset" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type Ruleset = Schema.Schema.Type<typeof Ruleset>

export class Request extends Schema.Class<Request>("PermissionRequest")({
  id: PermissionID,
  sessionID: SessionID,
  permission: Schema.String,
  patterns: Schema.Array(Schema.String),
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  always: Schema.Array(Schema.String),
  tool: Schema.optional(
    Schema.Struct({
      messageID: MessageID,
      callID: Schema.String,
    }),
  ),
}) {
  static readonly zod = zod(this)
}

export const Reply = Schema.Literals(["once", "always", "reject"]).pipe(withStatics((s) => ({ zod: zod(s) })))
export type Reply = Schema.Schema.Type<typeof Reply>

const reply = {
  reply: Reply,
  message: Schema.optional(Schema.String),
}

export const ReplyBody = Schema.Struct(reply)
  .annotate({ identifier: "PermissionReplyBody" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type ReplyBody = Schema.Schema.Type<typeof ReplyBody>

export class Approval extends Schema.Class<Approval>("PermissionApproval")({
  projectID: ProjectID,
  patterns: Schema.Array(Schema.String),
}) {
  static readonly zod = zod(this)
}

export const Event = {
  Asked: BusEvent.define("permission.asked", Request.zod),
  Replied: BusEvent.define(
    "permission.replied",
    zod(
      Schema.Struct({
        sessionID: SessionID,
        requestID: PermissionID,
        reply: Reply,
      }),
    ),
  ),
  // 〇-K K4: auto-allow audit event (classifier allowed → execute proceeded without
  // human ask). Subscribed by TUI/logs so auto-allows stay visible, not silent.
  AutoAllowed: BusEvent.define(
    "permission.auto-allowed",
    zod(
      Schema.Struct({
        tool: Schema.String,
        sessionID: SessionID,
      }),
    ),
  ),
  // §5.3 TUI mode change event — Shift+Tab cycles mode; this event syncs the
  // new mode to the TUI (separate JS realm) so the footer badge updates.
  ModeChanged: BusEvent.define(
    "permission.mode.changed",
    zod(
      Schema.Struct({
        sessionID: SessionID,
        mode: Schema.String,
      }),
    ),
  ),
}

// 〇-K K2: per-fiber auto-approved rules. When a classifier allows a tool call,
// autoApprove pushes a temp {permission:"*", action:"allow"} rule into this
// Context value for the duration of execute. Per-fiber isolation means
// concurrent tools can't read each other's temp rules (fixes A2 串扰).
// R=never when provided; default empty array when no provider.
export class AutoApprovedRules extends Context.Service<AutoApprovedRules, ReadonlyArray<Rule>>()(
  "@opencode/AutoApprovedRules",
) {}

export class RejectedError extends Schema.TaggedErrorClass<RejectedError>()("PermissionRejectedError", {}) {
  override get message() {
    return "The user rejected permission to use this specific tool call."
  }
}

export class CorrectedError extends Schema.TaggedErrorClass<CorrectedError>()("PermissionCorrectedError", {
  feedback: Schema.String,
}) {
  override get message() {
    return `The user rejected permission to use this specific tool call with the following feedback: ${this.feedback}`
  }
}

export class DeniedError extends Schema.TaggedErrorClass<DeniedError>()("PermissionDeniedError", {
  ruleset: Schema.Any,
}) {
  override get message() {
    return `The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules ${JSON.stringify(this.ruleset)}`
  }
}

export type Error = DeniedError | RejectedError | CorrectedError

export const AskInput = Schema.Struct({
  ...Request.fields,
  id: Schema.optional(PermissionID),
  ruleset: Ruleset,
  // When false, an ask that would otherwise block on human reply instead fails
  // immediately with DeniedError. Set by callers spawning non-interactive agents
  // (SYSTEM_SPAWNED_AGENT_TYPES) which have no attached human to reply. Default
  // (undefined/true) preserves all existing interactive behavior.
  interactive: Schema.optional(Schema.Boolean),
})
  .annotate({ identifier: "PermissionAskInput" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type AskInput = Schema.Schema.Type<typeof AskInput>

export const ReplyInput = Schema.Struct({
  requestID: PermissionID,
  ...reply,
})
  .annotate({ identifier: "PermissionReplyInput" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type ReplyInput = Schema.Schema.Type<typeof ReplyInput>

export interface Interface {
  readonly ask: (input: AskInput, abortSignal?: AbortSignal) => Effect.Effect<void, Error>
  readonly reply: (input: ReplyInput) => Effect.Effect<void>
  readonly list: () => Effect.Effect<ReadonlyArray<Request>>
}

interface PendingEntry {
  info: Request
  deferred: Deferred.Deferred<void, RejectedError | CorrectedError>
}

interface State {
  pending: Map<PermissionID, PendingEntry>
  approved: Ruleset
  // Session-scoped safetyCheck approvals: sessionID → set of
  // `${permission}||${wildcard pattern}` entries recorded when the user
  // replied "always" to a safetyCheck (bypass-immune) ask. Persistent allow
  // rules (State.approved) can never override safetyCheck by design, so this
  // memory is the ONLY mechanism that stops re-prompting the same dangerous
  // pattern within one session. Cross-session, safetyCheck always re-asks —
  // "confirm dangerous ops once per session" is the deliberate compromise
  // between UX (no repeated prompts) and safety (no permanent bypass).
  safetyMemory: Map<SessionID, Set<string>>
}

export function evaluate(permission: string, pattern: string, ...rulesets: Ruleset[]): Rule {
  return evalRule(permission, pattern, ...rulesets)
}

// §5.2 evaluatePipeline — the single evaluation entry point for ask (E42).
// Layered: Step1 Layer0 safetyCheck (bypass-immune) → Step2 explicit deny/allow
// → Step3 mode dispatch. Pure function; the auto-mode classifier lives in the
// Tool.execute wrap layer (〇-I path C), not here — auto just returns the rule
// (ask) and the wrap layer decides whether to invoke the classifier first.
export type PipelineResult = { action: Action; reason: string; bypassImmune?: boolean }

const WRITE_PERMISSIONS = new Set(["edit", "write", "external_directory"])

// Session-scoped safetyCheck memory helpers. Keys are `${permission}||${pattern}`;
// membership is tested with Wildcard.match so a recorded bash prefix rule
// (e.g. `curl *`, generated by bash.ts collect as the "always" pattern) covers
// later variations of the same command within the session.
const SAFETY_KEY_SEPARATOR = "||"

function safetyRemember(
  memory: Map<SessionID, Set<string>>,
  sessionID: SessionID,
  permission: string,
  patterns: ReadonlyArray<string>,
) {
  let set = memory.get(sessionID)
  if (!set) {
    set = new Set()
    memory.set(sessionID, set)
  }
  for (const pattern of patterns) set.add(`${permission}${SAFETY_KEY_SEPARATOR}${pattern}`)
}

function safetyRecalled(
  memory: Map<SessionID, Set<string>>,
  sessionID: SessionID,
  permission: string,
  pattern: string,
): boolean {
  const set = memory.get(sessionID)
  if (!set) return false
  const prefix = `${permission}${SAFETY_KEY_SEPARATOR}`
  for (const key of set) {
    if (!key.startsWith(prefix)) continue
    if (Wildcard.match(pattern, key.slice(prefix.length))) return true
  }
  return false
}

export function evaluatePipeline(input: {
  permission: string
  pattern: string
  mode: Mode
  ruleset: Ruleset
  metadata?: Record<string, unknown>
}): PipelineResult {
  const { permission, pattern, mode, ruleset, metadata } = input

  // Step 1: explicit deny rules — respected in every mode, even before
  // safetyCheck. A deny is a deny regardless of safety status.
  const rule = evaluate(permission, pattern, ruleset)
  if (rule.action === "deny") return { action: "deny", reason: "denied by rule" }

  // Step 2: Layer 0 safety guardrail (bypass-immune). E43: safetyCheck is a
  // boolean set by assertWriteAllowed / bash collect on dangerous paths. Forces
  // ask regardless of mode OR rule — bypass cannot skip it, and an explicit
  // "always" allow rule does NOT override it either. safetyCheck is only set on
  // genuinely dangerous operations (isDangerousGitSubcommand,
  // isDangerousRemovalPath, isDangerousFilePath, hasShellInjection) — these must
  // always prompt, even after "Allow always", because an over-broad allow rule
  // (e.g. `bash *`) would otherwise let `git reset --hard` / `rm -rf ~` / writing
  // `.bashrc` through silently in an unattended 8-hour run. Common commands
  // (ls, npm run, python) never set safetyCheck, so "always" still works for them.
  if (metadata?.safetyCheck === true) {
    return { action: "ask", reason: "safety check (bypass-immune)", bypassImmune: true }
  }

  // Step 3: mode dispatch.
  switch (mode) {
    case "bypass":
      return { action: "allow", reason: "bypass mode" }
    case "plan":
      return WRITE_PERMISSIONS.has(permission)
        ? { action: "deny", reason: "plan mode (read-only)" }
        : { action: rule.action, reason: "plan mode (read op)" }
    case "acceptEdits":
      if (WRITE_PERMISSIONS.has(permission)) {
        return { action: "allow", reason: "acceptEdits (in CWD)" }
      }
      return { action: rule.action, reason: "acceptEdits (non-write)" }
    case "auto":
      // E26: auto returns the rule (ask) — the classifier trigger lives in the
      // Tool.execute wrap layer (path C), not in Permission.ask.
      return { action: rule.action, reason: "auto mode (rule)" }
    default: // default
      return { action: rule.action, reason: "default mode" }
  }
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Permission") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const state = yield* InstanceState.make<State>(
      Effect.fn("Permission.state")(function* (ctx) {
        const row = Database.use((db) =>
          db.select().from(PermissionTable).where(eq(PermissionTable.project_id, ctx.project.id)).get(),
        )
        const state = {
          pending: new Map<PermissionID, PendingEntry>(),
          approved: row?.data ?? [],
          safetyMemory: new Map<SessionID, Set<string>>(),
        }

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            for (const item of state.pending.values()) {
              yield* Deferred.fail(item.deferred, new RejectedError())
            }
            state.pending.clear()
            state.safetyMemory.clear()
          }),
        )

        return state
      }),
    )

    const ask = Effect.fn("Permission.ask")(function* (input: AskInput, abortSignal?: AbortSignal) {
      const { approved, pending, safetyMemory } = yield* InstanceState.get(state)
      const { ruleset, ...request } = input
      let needsAsk = false
      // E42: evaluatePipeline is the single evaluation entry — mode dispatch +
      // safetyCheck bypass-immunity live here. auto-mode classifier is NOT here
      // (path C, 〇-I): it lives in Tool.execute wrap layer.
      const mode = yield* getPermissionMode(request.sessionID)
      // 〇-K K2: per-fiber auto-approved rules (from autoApprove scope). Reads
      // the Context value; defaults to [] when no provider (normal non-auto path).
      const ctx0 = yield* Effect.context()
      const autoRules = Context.getOption(ctx0, AutoApprovedRules).pipe(Option.getOrElse(() => [] as ReadonlyArray<Rule>))
      // evaluate() uses findLast — the LAST matching rule wins. "always"
      // approvals are appended after the config ruleset, so an approved
      // allow would otherwise shadow an explicit deny rule. Move deny rules
      // to the end so "a deny is a deny" holds for every merged source.
      const merged = [...ruleset, ...approved, ...autoRules]
      const ordered = [...merged.filter((rule) => rule.action !== "deny"), ...merged.filter((rule) => rule.action === "deny")]

      for (const pattern of request.patterns) {
        const result = evaluatePipeline({
          permission: request.permission,
          pattern,
          mode,
          ruleset: ordered,
          metadata: request.metadata,
        })
        log.info("evaluated", { permission: request.permission, pattern, action: result.action, reason: result.reason })
        if (result.action === "deny") {
          return yield* new DeniedError({
            ruleset: ruleset.filter((rule) => Wildcard.match(request.permission, rule.permission)),
          })
        }
        if (result.action === "allow") continue
        // safetyCheck (bypassImmune): consult the session-scoped memory first.
        // A previous "always" reply to the same dangerous pattern in THIS
        // session lets it through without re-prompting; a new session (or a
        // pattern that was never approved) still prompts. evaluatePipeline
        // itself stays pure — the memory lives at the ask layer only.
        if (
          result.bypassImmune === true &&
          safetyRecalled(safetyMemory, request.sessionID, request.permission, pattern)
        ) {
          log.info("safety check approved earlier this session", {
            permission: request.permission,
            pattern,
          })
          continue
        }
        needsAsk = true // action === "ask" (incl. safetyCheck bypassImmune)
      }

      // Non-interactive caller (system-spawned background agent): no human is
      // attached to reply, so an ask that would block instead fails clean with
      // the same DeniedError an explicit "deny" rule produces. Emits no
      // Event.Asked and creates no Deferred → provably cannot hang.
      if (needsAsk && input.interactive === false) {
        return yield* new DeniedError({
          ruleset: ruleset.filter((rule) => Wildcard.match(request.permission, rule.permission)),
        })
      }

      if (!needsAsk) return

      const id = request.id ?? PermissionID.ascending()
      const info = Schema.decodeUnknownSync(Request)({
        id,
        ...request,
      })
      log.info("asking", { id, permission: info.permission, patterns: info.patterns })

      const deferred = yield* Deferred.make<void, RejectedError | CorrectedError>()
      pending.set(id, { info, deferred })
      yield* bus.publish(Event.Asked, info)

      // Spec ③ P3: race against caller's abortSignal so a stranded ask
      // doesn't block forever when the surrounding scope is interrupted.
      // NOTE: Effect.callback (not Effect.promise) — when Deferred.await
      // wins the race, Effect.race interrupts the callback and runs the
      // cleanup returned from the body, which removes the addEventListener.
      // Effect.promise has no such hook: listener leaks for the lifetime
      // of the AbortSignal + unhandled-rejection when the eventual abort
      // tries to reject the already-dead Promise.
      const deferredAwait = Deferred.await(deferred)
      const main = abortSignal
        ? Effect.race(
            deferredAwait,
            Effect.callback<never, RejectedError>((resume) => {
              const onAbort = () => {
                Effect.runPromise(Deferred.fail(deferred, new RejectedError())).catch(() => {})
                resume(Effect.fail(new RejectedError()))
              }
              if (abortSignal.aborted) {
                onAbort()
                return
              }
              abortSignal.addEventListener("abort", onAbort, { once: true })
              return Effect.sync(() => {
                abortSignal.removeEventListener("abort", onAbort)
              })
            }),
          )
        : deferredAwait

      return yield* Effect.ensuring(
        main,
        Effect.sync(() => {
          pending.delete(id)
        }),
      )
    })

    const reply = Effect.fn("Permission.reply")(function* (input: ReplyInput) {
      const { approved, pending, safetyMemory } = yield* InstanceState.get(state)
      const existing = pending.get(input.requestID)
      if (!existing) return

      pending.delete(input.requestID)
      yield* bus.publish(Event.Replied, {
        sessionID: existing.info.sessionID,
        requestID: existing.info.id,
        reply: input.reply,
      })

      if (input.reply === "reject") {
        yield* Deferred.fail(
          existing.deferred,
          input.message ? new CorrectedError({ feedback: input.message }) : new RejectedError(),
        )

        for (const [id, item] of pending.entries()) {
          if (item.info.sessionID !== existing.info.sessionID) continue
          pending.delete(id)
          yield* bus.publish(Event.Replied, {
            sessionID: item.info.sessionID,
            requestID: item.info.id,
            reply: "reject",
          })
          yield* Deferred.fail(item.deferred, new RejectedError())
        }
        return
      }

      yield* Deferred.succeed(existing.deferred, undefined)
      if (input.reply === "once") return

      for (const pattern of existing.info.always) {
        approved.push({
          permission: existing.info.permission,
          pattern,
          action: "allow",
        })
      }

      // Session-scoped safetyCheck memory: the approved ruleset above can never
      // override safetyCheck (bypass-immune by design), so for safety-flagged
      // requests we additionally record the pattern in the session memory.
      // Later asks for the same pattern in THIS session skip the prompt;
      // new sessions still re-ask. Falls back to the literal patterns when
      // the caller supplied no "always" wildcard list.
      if (existing.info.metadata?.safetyCheck === true) {
        safetyRemember(
          safetyMemory,
          existing.info.sessionID,
          existing.info.permission,
          existing.info.always.length > 0 ? existing.info.always : existing.info.patterns,
        )
      }

      // Persist the updated approved ruleset to the database so "always"
      // rules survive process restarts. Without this, approved.push above
      // only mutates the in-memory array and is lost on next launch.
      const ctx = yield* InstanceState.context
      Database.use((db) =>
        db
          .insert(PermissionTable)
          .values({
            project_id: ctx.project.id,
            data: approved,
          })
          .onConflictDoUpdate({
            target: PermissionTable.project_id,
            set: { data: approved },
          })
          .run(),
      )

      for (const [id, item] of pending.entries()) {
        if (item.info.sessionID !== existing.info.sessionID) continue
        // A pending ask is released when every pattern is allowed by the
        // approved ruleset OR — for safetyCheck-flagged requests — covered
        // by the session memory just recorded above.
        const ok = item.info.patterns.every(
          (pattern) =>
            evaluate(item.info.permission, pattern, approved).action === "allow" ||
            (item.info.metadata?.safetyCheck === true &&
              safetyRecalled(safetyMemory, item.info.sessionID, item.info.permission, pattern)),
        )
        if (!ok) continue
        pending.delete(id)
        yield* bus.publish(Event.Replied, {
          sessionID: item.info.sessionID,
          requestID: item.info.id,
          reply: "always",
        })
        yield* Deferred.succeed(item.deferred, undefined)
      }
    })

    const list = Effect.fn("Permission.list")(function* () {
      const pending = (yield* InstanceState.get(state)).pending
      return Array.from(pending.values(), (item) => item.info)
    })

    return Service.of({ ask, reply, list })
  }),
)

export { fromConfig } from "./from-config"

export function merge(...rulesets: Ruleset[]): Ruleset {
  return rulesets.flat()
}

/**
 * R1 (§4.6): tighten-only merge for locked agents. Locked agents (webhook,
 * initializer, coding) handle untrusted external input, so user config may
 * only ADD deny rules — never allow/ask (which could relax the defense).
 * Returns only the user rules with action "deny"; all allow/ask are dropped.
 */
export function mergeTightenOnly(defaults: Ruleset, user: Ruleset): Ruleset {
  return [...defaults, ...user.filter((r) => r.action === "deny")]
}

const EDIT_TOOLS = ["edit", "write", "apply_patch", "multiedit"]

export function disabled(tools: string[], ruleset: Ruleset): Set<string> {
  const result = new Set<string>()
  for (const tool of tools) {
    // Match rules by the tool's own name, AND — for EDIT_TOOLS — also by
    // the "edit" group alias. findLast returns the last-merged matching
    // rule, so a tool-specific rule placed after a group rule wins
    // naturally. This preserves the convenience of `edit: "deny"` covering
    // all edit-family tools while letting an explicit `write: "allow"` or
    // `write: "deny"` take precedence when present.
    const rule = ruleset.findLast(
      (r) =>
        Wildcard.match(tool, r.permission) ||
        (EDIT_TOOLS.includes(tool) && Wildcard.match("edit", r.permission)),
    )
    if (!rule) continue
    if (rule.pattern === "*" && rule.action === "deny") result.add(tool)
  }
  return result
}

// 〇-K K2: autoApprove — scope a tool execute under a temp allow rule so the
// classifier-allowed call skips human ask. Per-fiber isolation via
// AutoApprovedRules Context value (concurrent tools can't cross-read). The temp
// rule is {permission:"*", action:"allow"} (A1 fix: covers all permission types
// incl. external_directory). Effect.ensuring guarantees cleanup on any exit.
export const autoApprove = Effect.fn("Permission.autoApprove")(
  function* <R, E, A>(tool: string, sessionID: SessionID, body: Effect.Effect<A, E, R>) {
    const tempRule: Rule = { permission: "*", pattern: "*", action: "allow" }
    const ctx0 = yield* Effect.context()
    const current = Context.getOption(ctx0, AutoApprovedRules).pipe(
      Option.getOrElse(() => [] as ReadonlyArray<Rule>),
    )
    // Audit: auto-allow is visible, not silent (K4 Event.AutoAllowed). Path C:
    // bus via Effect.context+getOption (R=never, so autoApprove stays R=never).
    const busOpt = Context.getOption(ctx0, Bus.Service)
    if (Option.isSome(busOpt)) {
      yield* busOpt.value.publish(Event.AutoAllowed, { tool, sessionID })
    }
    return yield* body.pipe(Effect.provideService(AutoApprovedRules, [...current, tempRule]))
  },
)

// §5.3 setMode — write mode to the session Map + publish ModeChanged event so
// the TUI footer badge syncs (cross-realm via bus event). Path C: bus via
// Effect.context+getOption (R=never).
export const setMode = Effect.fn("Permission.setMode")(function* (sessionID: SessionID, mode: Mode) {
  setPermissionMode(sessionID, mode)
  const ctx0 = yield* Effect.context()
  const busOpt = Context.getOption(ctx0, Bus.Service)
  if (Option.isSome(busOpt)) {
    yield* busOpt.value.publish(Event.ModeChanged, { sessionID, mode })
  }
})

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer), Layer.provideMerge(classifierLayer))

export * as Permission from "."
