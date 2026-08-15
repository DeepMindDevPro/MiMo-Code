import { Layer, ManagedRuntime } from "effect"
import { attach } from "./run-service"
import * as Observability from "./observability"

import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { Bus } from "@/bus"
import { Auth } from "@/auth"
import { Account } from "@/account/account"
import { Config } from "@/config"
import * as Sandbox from "@/sandbox/service"
import * as Classifier from "@/permission/classifier"
import { Git } from "@/git"
import { Ripgrep } from "@/file/ripgrep"
import { File } from "@/file"
import { FileWatcher } from "@/file/watcher"
import { Storage } from "@/storage"
import { Snapshot } from "@/snapshot"
import { Plugin } from "@/plugin"
import { Provider } from "@/provider"
import { ProviderAuth } from "@/provider"
import { Agent } from "@/agent/agent"
import { Skill } from "@/skill"
import { Discovery } from "@/skill/discovery"
import { Question } from "@/question"
import { Permission } from "@/permission"
import { Todo } from "@/session/todo"
import { Session } from "@/session"
import { SessionStatus } from "@/session/status"
import { SessionRunState } from "@/session/run-state"
import { Goal } from "@/session/goal"
import { SessionProcessor } from "@/session/processor"
import { SessionCompaction } from "@/session/compaction"
import { SessionPrune } from "@/session/prune"
import { SessionRevert } from "@/session/revert"
import { SessionSummary } from "@/session/summary"
import { SessionPrompt } from "@/session/prompt"
import { SessionCheckpoint } from "@/session/checkpoint"
import { Instruction } from "@/session/instruction"
import { LLM } from "@/session/llm"
import { LSP } from "@/lsp"
import { MCP } from "@/mcp"
import { McpAuth } from "@/mcp/auth"
import { Command } from "@/command"
import { Truncate } from "@/tool"
import { ToolRegistry } from "@/tool"
import { Format } from "@/format"
import { Project } from "@/project"
import { Vcs } from "@/project"
import { Worktree } from "@/worktree"
import { Pty } from "@/pty"
import { Installation } from "@/installation"
import { ShareNext } from "@/share"
import { SessionShare } from "@/share"
import { Npm } from "@/npm"
import { ActorRegistry } from "@/actor/registry"
import { ActorWaiter } from "@/actor/waiter"
import { Actor } from "@/actor/spawn"
import { TaskRegistry } from "@/task/registry"
import { WorkflowRuntime } from "@/workflow/runtime"
import { History } from "@/history"
import { Memory } from "@/memory"
import * as BashInteractive from "@/tool/bash-interactive"
import { HarnessLoop, productionRunLoopLayer, productionHasPendingLayer, productionHarnessConfigLayer, startBusSubscriptions, startupCompensationScan, layer as harnessLoopLayer } from "@/session/harness-loop"
import { MaintenanceTaskRegistry, layer as maintenanceTaskLayer } from "@/session/maintenance-task"
import { registerBuiltinMaintenanceTasks } from "@/session/maintenance-builtin"
import { Service as Schedule, defaultLayer as scheduleDefaultLayer, startDispatchLoop } from "@/schedule/schedule"
import { Service as GoalService, defaultLayer as goalDefaultLayer } from "@/goal/goal"
import { defaultLayer as goalCheckpointDefaultLayer } from "@/session/harness-goal"
import { memoMap } from "./memo-map"

// Wrapped in Layer.suspend so the cross-module `.defaultLayer` reads defer to
// first use instead of running at module load — same TDZ fix as Actor.defaultLayer.
export const AppLayer = Layer.suspend(() =>
  Layer.mergeAll(
    Npm.defaultLayer,
    AppFileSystem.defaultLayer,
    Bus.defaultLayer,
    Auth.defaultLayer,
    Account.defaultLayer,
    Config.defaultLayer,
    Git.defaultLayer,
    Ripgrep.defaultLayer,
    File.defaultLayer,
    FileWatcher.defaultLayer,
    Storage.defaultLayer,
    Snapshot.defaultLayer,
    Plugin.defaultLayer,
    Provider.defaultLayer,
    ProviderAuth.defaultLayer,
    Agent.defaultLayer,
    Skill.defaultLayer,
    Discovery.defaultLayer,
    Question.defaultLayer,
    Permission.defaultLayer,
    Sandbox.defaultLayer,
    Classifier.defaultLayer,
    Todo.defaultLayer,
    Session.defaultLayer,
    SessionStatus.defaultLayer,
    SessionRunState.defaultLayer,
    Goal.defaultLayer,
    SessionProcessor.defaultLayer,
    SessionCompaction.defaultLayer,
    SessionPrune.defaultLayer,
    SessionRevert.defaultLayer,
    SessionSummary.defaultLayer,
    SessionPrompt.defaultLayer,
    SessionCheckpoint.defaultLayer,
    Instruction.defaultLayer,
    LLM.defaultLayer,
    LSP.defaultLayer,
    MCP.defaultLayer,
    McpAuth.defaultLayer,
    Command.defaultLayer,
    Truncate.defaultLayer,
    ToolRegistry.defaultLayer,
    Format.defaultLayer,
    Project.defaultLayer,
    Vcs.defaultLayer,
    Worktree.defaultLayer,
    Pty.defaultLayer,
    Installation.defaultLayer,
    ShareNext.defaultLayer,
    SessionShare.defaultLayer,
    ActorRegistry.defaultLayer,
    ActorWaiter.defaultLayer,
    Actor.defaultLayer,
    TaskRegistry.defaultLayer,
    WorkflowRuntime.defaultLayer,
    Memory.defaultLayer,
    History.defaultLayer,
    productionRunLoopLayer,
    productionHasPendingLayer,
    productionHarnessConfigLayer,
    maintenanceTaskLayer,
    harnessLoopLayer,
    scheduleDefaultLayer,
    goalDefaultLayer,
    // P2+.3: goal idle-checkpoint (goal-round continuation, §4.8) — the
    // harness-loop resolves it via serviceOption; merging it here activates
    // production goal continuation.
    goalCheckpointDefaultLayer,
  ).pipe(
    Layer.provideMerge(Observability.layer),
    Layer.provideMerge(BashInteractive.defaultLayer),
  ),
)

const rt = ManagedRuntime.make(AppLayer, { memoMap })
type Runtime = Pick<typeof rt, "runSync" | "runPromise" | "runPromiseExit" | "runFork" | "runCallback" | "dispose">
const wrap = (effect: Parameters<typeof rt.runSync>[0]) => attach(effect as never) as never

export const AppRuntime: Runtime = {
  runSync(effect) {
    return rt.runSync(wrap(effect))
  },
  runPromise(effect, options) {
    return rt.runPromise(wrap(effect), options)
  },
  runPromiseExit(effect, options) {
    return rt.runPromiseExit(wrap(effect), options)
  },
  runFork(effect) {
    return rt.runFork(wrap(effect))
  },
  runCallback(effect) {
    return rt.runCallback(wrap(effect))
  },
  dispose: () => rt.dispose(),
}

// Background startup tasks (bus subscriptions, compensation scan, schedule
// dispatch loop, goal crash-disarm, maintenance task registration).
//
// IMPORTANT: these must NOT run at module load. AppLayer's construction reads
// instance-scoped services (e.g. Sandbox layer resolves Config at build time),
// which requires the AsyncLocalStorage instance context that only exists
// inside `Instance.provide` (i.e. after `bootstrap()`). Starting them at
// module-load time builds AppLayer in a bare context and fails every task
// with `No context found for instance`. The CLI/server bootstrap calls this
// once the runtime is ready; fire-and-forget — forked fibers live in the
// runtime scope and errors are logged without blocking startup.
let backgroundTasksStarted = false
export function startBackgroundTasks() {
  if (backgroundTasksStarted) return
  backgroundTasksStarted = true
  AppRuntime.runPromise(startBusSubscriptions).catch((e) =>
    console.error("[harness] startBusSubscriptions failed:", e),
  )
  AppRuntime.runPromise(startupCompensationScan).catch((e) =>
    console.error("[harness] startupCompensationScan failed:", e),
  )
  AppRuntime.runPromise(startDispatchLoop).catch((e) =>
    console.error("[schedule] startDispatchLoop failed:", e),
  )
  AppRuntime.runPromise(GoalService.use((g) => g.disarmOnCrash())).catch((e) =>
    console.error("[goal] disarmOnCrash failed:", e),
  )
  // P1.2 (§4.5): register built-in maintenance tasks (compaction / checkpoint /
  // schedule-dispatch) into the registry consumed by HarnessLoop's maintenance phase.
  AppRuntime.runPromise(registerBuiltinMaintenanceTasks).catch((e) =>
    console.error("[maintenance] registerBuiltinMaintenanceTasks failed:", e),
  )
}
