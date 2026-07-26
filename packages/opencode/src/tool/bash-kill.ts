import z from "zod"
import { Effect } from "effect"
import * as Tool from "./tool"
import DESCRIPTION from "./bash-kill.txt"
import { killBg, pollBg } from "./bash-background"

const Parameters = z.object({
  id: z.string().describe("The background process id returned by bash with background:true"),
})

export const BashKillTool = Tool.define(
  "BashKill",
  Effect.gen(function* () {
    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const id = params.id
          const result = killBg(id)
          if (!result) {
            return {
              title: `BashKill ${id}: not found`,
              metadata: { id, killed: false, alreadyDone: false },
              output: `No background process with id "${id}".`,
            }
          }
          // Drain any final buffered output so the caller sees trailing logs.
          const final = pollBg(id)
          const tail = final?.output ?? ""
          if (result.alreadyDone) {
            return {
              title: `BashKill ${id}: already done`,
              metadata: { id, killed: false, alreadyDone: true },
              output: `Process ${id} already finished (exitCode=${final?.exitCode ?? "null"}).${tail ? `\n\n${tail}` : ""}`,
            }
          }
          return {
            title: `BashKill ${id}: ${result.killed ? "killed" : "failed"}`,
            metadata: { id, killed: result.killed, alreadyDone: false },
            output: result.killed
              ? `Sent SIGTERM to background process ${id} (SIGKILL after 3s grace).${tail ? `\n\n${tail}` : ""}`
              : `Failed to kill background process ${id}.`,
          }
        }),
    }
  }),
)
