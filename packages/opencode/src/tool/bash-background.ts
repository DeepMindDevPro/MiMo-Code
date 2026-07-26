import { spawn, type ChildProcess } from "node:child_process"
import { createWriteStream, readFileSync, statSync, mkdirSync } from "node:fs"
import { randomUUID } from "node:crypto"
import * as path from "path"
import * as os from "os"
import { Log } from "../util"

const log = Log.create({ service: "bash-background" })

export type BgStatus = "running" | "exited" | "killed" | "unknown"

export interface BgEntry {
  id: string
  command: string
  description: string
  cwd: string
  outputPath: string
  proc: ChildProcess
  startedAt: number
  exitCode: number | null
  killed: boolean
  done: boolean
  offset: number
}

const dir = path.join(os.tmpdir(), "mimocode-bash-bg")
let dirReady = false

function ensureDir() {
  if (dirReady) return
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // ignore
  }
  dirReady = true
}

const registry = new Map<string, BgEntry>()

export function listBg(): BgEntry[] {
  return Array.from(registry.values())
}

export function getBg(id: string): BgEntry | undefined {
  return registry.get(id)
}

export function spawnBackground(input: {
  command: string
  description: string
  cwd: string
  env: NodeJS.ProcessEnv
  shell: string
}): { id: string; outputPath: string } {
  ensureDir()
  const id = randomUUID().slice(0, 8)
  const outputPath = path.join(dir, `${id}.log`)
  const proc = spawn(input.command, [], {
    shell: input.shell,
    cwd: input.cwd,
    env: input.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: false,
  })
  const sink = createWriteStream(outputPath, { flags: "a" })
  const entry: BgEntry = {
    id,
    command: input.command,
    description: input.description,
    cwd: input.cwd,
    outputPath,
    proc,
    startedAt: Date.now(),
    exitCode: null,
    killed: false,
    done: false,
    offset: 0,
  }
  proc.stdout?.on("data", (d: Buffer) => sink.write(d))
  proc.stderr?.on("data", (d: Buffer) => sink.write(d))
  proc.on("exit", (code, signal) => {
    entry.exitCode = code ?? (signal ? -1 : 0)
    entry.done = true
    sink.end()
    log.info("background process exited", { id, exitCode: entry.exitCode })
  })
  proc.on("error", (err) => {
    sink.write(`\n[bash-bg] spawn error: ${err.message}\n`)
    entry.exitCode = -1
    entry.done = true
    sink.end()
    log.warn("background process spawn error", { id, error: err.message })
  })
  registry.set(id, entry)
  log.info("background process started", { id, command: input.command, cwd: input.cwd })
  return { id, outputPath }
}

export interface PollResult {
  output: string
  status: BgStatus
  exitCode: number | null
  done: boolean
}

export function pollBg(id: string): PollResult | undefined {
  const entry = registry.get(id)
  if (!entry) return undefined
  let size = 0
  try {
    size = statSync(entry.outputPath).size
  } catch {
    size = entry.offset
  }
  let output = ""
  if (size > entry.offset) {
    try {
      const buf = readFileSync(entry.outputPath)
      output = buf.subarray(entry.offset).toString("utf-8")
      entry.offset = buf.length
    } catch {
      // ignore read error
    }
  }
  const status: BgStatus = entry.killed ? "killed" : entry.done ? "exited" : "running"
  return { output, status, exitCode: entry.exitCode, done: entry.done }
}

export function killBg(id: string): { killed: boolean; alreadyDone: boolean } | undefined {
  const entry = registry.get(id)
  if (!entry) return undefined
  if (entry.done) return { killed: false, alreadyDone: true }
  try {
    entry.proc.kill("SIGTERM")
    entry.killed = true
    // Force-kill after 3s if still alive
    setTimeout(() => {
      if (!entry.done) {
        try {
          entry.proc.kill("SIGKILL")
        } catch {
          // ignore
        }
      }
    }, 3000).unref()
    log.info("background process killed", { id })
    return { killed: true, alreadyDone: false }
  } catch (err) {
    log.warn("failed to kill background process", { id, error: String(err) })
    return { killed: false, alreadyDone: false }
  }
}

process.on("exit", () => {
  for (const entry of registry.values()) {
    if (!entry.done) {
      try {
        entry.proc.kill("SIGKILL")
      } catch {
        // ignore
      }
    }
  }
})
