#!/usr/bin/env bun
import path from "path"
import fs from "fs/promises"

const ROOT = path.resolve(import.meta.dir, "..")
const PROMPT_PATH = path.join(ROOT, "src/session/prompt/kimi-k27-code.txt")
const BASELINE_PATH = path.join(ROOT, "src/session/prompt/kimi-k27-code.txt.baseline")
const OUTPUT_DIR = path.join(ROOT, ".artifacts/ab-test-k27")
const MODEL = "kimi-jd/kimi-k2.7-code"
const TIMEOUT_MS = 600_000

interface Task {
  id: string
  category: string
  prompt: string
}

interface Result {
  taskId: string
  category: string
  version: "baseline" | "optimized"
  success: boolean
  durationMs: number
  exitCode: number | null
  toolCalls: number
  textEvents: number
  reasoningEvents: number
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  error?: string
  rawPath: string
}

const ALL_TASKS: Task[] = [
  {
    id: "qa-01",
    category: "quick-qa",
    prompt: "1+1",
  },
  {
    id: "qa-02",
    category: "quick-qa",
    prompt: "What is the purpose of the packages/opencode/src/session/system.ts file?",
  },
  {
    id: "edit-01",
    category: "single-edit",
    prompt: "Add a console.log at the start of the handler function in packages/opencode/src/session/prompt/_ab_test_target.ts",
  },
  {
    id: "debug-01",
    category: "cross-file-debug",
    prompt:
      "In packages/opencode/src/session, find where the system prompt is selected for a model and trace how it reaches the LLM request.",
  },
  {
    id: "arch-01",
    category: "architecture-review",
    prompt:
      "Analyze the architecture of packages/opencode/src/session. List the main modules, their responsibilities, and how they interact. Include file:line references.",
  },
  {
    id: "audit-01",
    category: "large-audit",
    prompt:
      "Find all exported functions in packages/opencode/src/session that are not referenced anywhere else in the codebase. Do a best-effort scan.",
  },
]

const QUICK_TASKS: Task[] = [ALL_TASKS[0], ALL_TASKS[1]]

async function ensureDirs() {
  await fs.mkdir(OUTPUT_DIR, { recursive: true })
}

async function switchPrompt(version: "baseline" | "optimized") {
  const source = version === "baseline" ? BASELINE_PATH : PROMPT_PATH
  const current = await fs.readFile(PROMPT_PATH, "utf-8")
  const target = await fs.readFile(source, "utf-8")
  if (current === target) return () => Promise.resolve()
  await fs.writeFile(PROMPT_PATH, target, "utf-8")
  return async () => {
    await fs.writeFile(PROMPT_PATH, current, "utf-8")
  }
}

async function runTask(task: Task, version: "baseline" | "optimized"): Promise<Result> {
  const rawPath = path.join(OUTPUT_DIR, `${task.id}-${version}.jsonl`)
  const restore = await switchPrompt(version)
  const start = Date.now()
  let exitCode: number | null = null
  let output = ""
  try {
    const proc = Bun.spawn(
      [
        "bun",
        "run",
        "--conditions=browser",
        "./src/index.ts",
        "run",
        "--model",
        MODEL,
        "--format",
        "json",
        "--dangerously-skip-permissions",
        "--dir",
        ROOT,
        task.prompt,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, FORCE_COLOR: "0" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: TIMEOUT_MS,
      },
    )

    const stdout = await new Response(proc.stdout).text()
    const stderr = await new Response(proc.stderr).text()
    exitCode = proc.exitCode
    output = stdout
    if (stderr) {
      output += "\n" + stderr
        .split("\n")
        .map((line) => JSON.stringify({ type: "stderr", text: line }))
        .join("\n")
    }
  } catch (e) {
    output = JSON.stringify({ type: "error", error: String(e) })
  } finally {
    await fs.writeFile(rawPath, output, "utf-8")
    await restore()
  }
  const durationMs = Date.now() - start

  return analyzeOutput(task, version, rawPath, exitCode, durationMs, output)
}

function analyzeOutput(
  task: Task,
  version: "baseline" | "optimized",
  rawPath: string,
  exitCode: number | null,
  durationMs: number,
  output: string,
): Result {
  let toolCalls = 0
  let textEvents = 0
  let reasoningEvents = 0
  let inputTokens = 0
  let outputTokens = 0
  let reasoningTokens = 0
  let totalTokens = 0
  let hasStop = false
  let error: string | undefined

  for (const line of output.split("\n").filter(Boolean)) {
    try {
      const event = JSON.parse(line)
      if (event.type === "tool_use") toolCalls++
      if (event.type === "text") {
        textEvents++
      }
      if (event.type === "reasoning") reasoningEvents++
      if (event.type === "error" && !error) error = String(event.error)
      if (event.type === "step_finish") {
        const tokens = event.part?.tokens
        if (tokens) {
          inputTokens = Math.max(inputTokens, tokens.input || 0)
          outputTokens = Math.max(outputTokens, tokens.output || 0)
          reasoningTokens = Math.max(reasoningTokens, tokens.reasoning || 0)
          totalTokens = Math.max(totalTokens, tokens.total || 0)
        }
        if (event.part?.reason === "stop") hasStop = true
      }
    } catch {
      // ignore malformed lines
    }
  }

  return {
    taskId: task.id,
    category: task.category,
    version,
    success: (exitCode === 0 || hasStop) && !error,
    durationMs,
    exitCode,
    toolCalls,
    textEvents,
    reasoningEvents,
    inputTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    error,
    rawPath,
  }
}

function formatResult(r: Result) {
  return {
    task: r.taskId,
    version: r.version,
    success: r.success ? "✓" : "✗",
    duration: `${(r.durationMs / 1000).toFixed(1)}s`,
    exitCode: r.exitCode,
    toolCalls: r.toolCalls,
    textEvents: r.textEvents,
    reasoningEvents: r.reasoningEvents,
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    reasoningTokens: r.reasoningTokens,
    totalTokens: r.totalTokens,
    error: r.error || "",
  }
}

async function main() {
  if (!process.env.KIMI_JD_JWT) {
    console.error("Missing KIMI_JD_JWT environment variable")
    process.exit(1)
  }

  if (!(await fs.stat(BASELINE_PATH).catch(() => null))) {
    console.error("Baseline prompt not found:", BASELINE_PATH)
    console.error("Run: git show HEAD:packages/opencode/src/session/prompt/kimi-k27-code.txt > packages/opencode/src/session/prompt/kimi-k27-code.txt.baseline")
    process.exit(1)
  }

  const quick = process.argv.includes("--quick")
  const taskFlagIndex = process.argv.indexOf("--task")
  const selectedTask = taskFlagIndex > -1 ? process.argv[taskFlagIndex + 1] : undefined
  const tasks = selectedTask
    ? ALL_TASKS.filter((t) => t.id === selectedTask)
    : quick
      ? QUICK_TASKS
      : ALL_TASKS
  if (tasks.length === 0) {
    console.error(`No task matched: ${selectedTask}`)
    process.exit(1)
  }
  console.log(`Running ${tasks.length} tasks in ${selectedTask ? "single" : quick ? "quick" : "full"} mode`)

  await ensureDirs()

  const results: Result[] = []
  for (const task of tasks) {
    for (const version of ["baseline", "optimized"] as const) {
      console.log(`Running ${task.id} (${version})...`)
      const result = await runTask(task, version)
      results.push(result)
      console.table([formatResult(result)])
    }
  }

  const reportPath = path.join(OUTPUT_DIR, quick ? "report-quick.json" : "report.json")
  await fs.writeFile(reportPath, JSON.stringify(results, null, 2), "utf-8")

  console.log("\n=== Summary ===")
  for (const category of [...new Set(tasks.map((t) => t.category))]) {
    const baseline = results.find((r) => r.category === category && r.version === "baseline")
    const optimized = results.find((r) => r.category === category && r.version === "optimized")
    if (!baseline || !optimized) continue
    console.log(`\n${category}:`)
    console.log(`  duration: ${(baseline.durationMs / 1000).toFixed(1)}s -> ${(optimized.durationMs / 1000).toFixed(1)}s`)
    console.log(`  toolCalls: ${baseline.toolCalls} -> ${optimized.toolCalls}`)
    console.log(`  outputTokens: ${baseline.outputTokens} -> ${optimized.outputTokens}`)
    console.log(`  success: ${baseline.success} -> ${optimized.success}`)
  }
  console.log(`\nRaw results: ${OUTPUT_DIR}`)
  console.log(`Report: ${reportPath}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
