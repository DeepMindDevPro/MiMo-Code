import z from "zod"
import { Effect } from "effect"
import * as Tool from "./tool"
import DESCRIPTION from "./bash-output.txt"
import { pollBg, listBg } from "./bash-background"

type BgMeta = { id: string; status: string; exitCode: number | null; done: boolean }

const Parameters = z.object({
  id: z.string().describe("The background process id returned by bash with background:true"),
  wait: z
    .boolean()
    .optional()
    .describe("If true, block until new output or exit or timeout. Default false (non-blocking)."),
  timeout: z
    .number()
    .optional()
    .describe("Max wait in ms when wait=true. Default 30000, capped at 120000."),
})

const MAX_TIMEOUT = 120_000
const POLL_INTERVAL = 100

export const BashOutputTool = Tool.define(
  "BashOutput",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      isReadOnly: () => true,
      execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const id = params.id
          const wantWait = params.wait ?? false
          const timeout = Math.min(Math.max(params.timeout ?? 30_000, 1000), MAX_TIMEOUT)

          if (id === "list" || !id) {
            const entries = listBg().map((e) => ({
              id: e.id,
              command: e.command,
              status: e.killed ? "killed" : e.done ? "exited" : "running",
              exitCode: e.exitCode,
              startedAt: new Date(e.startedAt).toISOString(),
            }))
            return {
              title: `bash bg: ${entries.length} process(es)`,
              metadata: { id, status: "list", exitCode: null, done: true } as BgMeta,
              output:
                entries.length === 0
                  ? "No background processes."
                  : entries.map((e) => `${e.id}  [${e.status}]  ${e.command}`).join("\n"),
            }
          }

          const first = pollBg(id)
          if (!first) {
            return {
              title: `BashOutput ${id}: not found`,
              metadata: { id, status: "unknown", exitCode: null, done: true } as BgMeta,
              output: `No background process with id "${id}". Use id="list" to enumerate running/recent background processes.`,
            }
          }

          let result = first
          if (wantWait && !first.done && first.output.length === 0) {
            const deadline = Date.now() + timeout
            while (Date.now() < deadline) {
              yield* Effect.sleep(`${POLL_INTERVAL} millis`)
              const next = pollBg(id)
              if (!next) break
              result = next
              if (next.output.length > 0 || next.done) break
            }
          }

          const output = result.output || (result.done ? "(no further output)" : "(no new output yet)")
          const meta = `status=${result.status} exitCode=${result.exitCode ?? "null"} done=${result.done}`
          return {
            title: `BashOutput ${id}: ${result.status}`,
            metadata: { id, status: result.status, exitCode: result.exitCode, done: result.done } as BgMeta,
            output: `${output}\n\n<bash_bg>${meta}</bash_bg>`,
          }
        }),
    }
  }),
)
