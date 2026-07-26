import z from "zod"
import * as path from "path"
import { Effect } from "effect"
import * as Tool from "./tool"
import { Session } from "../session"
import { Snapshot } from "../snapshot"
import { Bus } from "../bus"
import { FileWatcher } from "../file/watcher"
import { File } from "../file"
import { Instance } from "../project/instance"
import DESCRIPTION from "./undo.txt"
import type { MessageV2 } from "../session/message-v2"
import { SessionID } from "../session/schema"

const Action = z.enum(["list", "revert"])

const Parameters = z.object({
  operation: z.object({
    action: Action.describe("list = show undo targets; revert = roll back file changes"),
    messageID: z
      .string()
      .optional()
      .describe('[revert] The messageID to revert from. Use "list" first to get it.'),
    partID: z
      .string()
      .optional()
      .describe("[revert] Optional finer-grained rollback: revert from this part onward within the message."),
  }),
})

type UndoMeta = { targets: number; reverted: number; files: string[] }

function asPatch(part: MessageV2.Part): Snapshot.Patch | undefined {
  if (part.type !== "patch") return undefined
  return { hash: part.hash, files: part.files }
}

/**
 * Collect every file-patch from `messageID` (or `partID` within it) onward,
 * matching the project's revert semantics: rolling back a target undoes its
 * own file changes AND all later steps' changes. Pure function — tested in
 * isolation; the execute path delegates here.
 */
export function collectPatchesToRevert(
  messages: MessageV2.WithParts[],
  messageID: string,
  partID?: string,
): Snapshot.Patch[] {
  const patches: Snapshot.Patch[] = []
  let started = false
  for (const msg of messages) {
    if (!started && msg.info.id !== messageID) continue
    for (const part of msg.parts) {
      if (!started) {
        const hit = partID ? part.id === partID : msg.info.id === messageID
        if (!hit) continue
        started = true
        const p = asPatch(part)
        if (p) patches.push(p)
        continue
      }
      const p = asPatch(part)
      if (p) patches.push(p)
    }
  }
  return patches
}

function short(id: string, n = 8): string {
  return id.length <= n ? id : id.slice(0, n)
}

function fmtTime(time: unknown): string {
  if (typeof time !== "object" || time === null) return "?"
  const t = (time as { end?: number; start?: number }).end ?? (time as { start?: number }).start
  if (!t) return "?"
  return new Date(t).toISOString().replace("T", " ").slice(0, 19)
}

function rel(file: string): string {
  try {
    return path.relative(Instance.worktree, file)
  } catch {
    return file
  }
}

export const UndoTool = Tool.define(
  "undo",
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const snap = yield* Snapshot.Service
    const bus = yield* Bus.Service

    const collectTargets = Effect.fn("UndoTool.collectTargets")(function* (sessionID: SessionID) {
      const all = yield* sessions.messages({ sessionID, agentID: "*" })
      const targets: { messageID: string; time: string; role: string; files: string[] }[] = []
      for (const msg of all) {
        const patches = msg.parts.map(asPatch).filter((p): p is Snapshot.Patch => Boolean(p))
        if (patches.length === 0) continue
        const files = Array.from(new Set(patches.flatMap((p) => p.files)))
        if (files.length === 0) continue
        targets.push({
          messageID: msg.info.id,
          time: fmtTime((msg.info as { time?: unknown }).time),
          role: msg.info.role,
          files,
        })
      }
      targets.reverse()
      return targets
    })

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: z.infer<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const action = params.operation.action

          if (action === "list") {
            const targets = yield* collectTargets(ctx.sessionID)
            if (targets.length === 0) {
              return {
                title: "undo: no targets",
                metadata: { targets: 0, reverted: 0, files: [] } satisfies UndoMeta,
                output:
                  "No undo targets in this session. Either no steps have changed files, or snapshot tracking is disabled (config `snapshot: false`) or the project is not a git repo.",
              }
            }
            const lines: string[] = [
              `Undo targets (${targets.length}, most recent first). Reverting a target undoes its file changes AND all later changes.`,
              "",
            ]
            for (const [i, t] of targets.entries()) {
              const rels = t.files.map(rel).slice(0, 12)
              const more = t.files.length > 12 ? `\n   ... +${t.files.length - 12} more` : ""
              lines.push(
                `${i + 1}. messageID=${t.messageID}  [${t.role} · ${t.time}]`,
                `   files (${t.files.length}): ${rels.join(", ")}${more}`,
              )
            }
            lines.push("", 'Call undo with operation.action="revert" and the messageID above.')
            return {
              title: `undo: ${targets.length} targets`,
              metadata: { targets: targets.length, reverted: 0, files: [] } satisfies UndoMeta,
              output: lines.join("\n"),
            }
          }

          const messageID = params.operation.messageID
          if (!messageID) {
            return {
              title: "undo revert: missing messageID",
              metadata: { targets: 0, reverted: 0, files: [] } satisfies UndoMeta,
              output:
                'messageID is required for revert. Run operation.action="list" first to get a messageID.',
            }
          }
          const partID = params.operation.partID

          const all = yield* sessions.messages({ sessionID: ctx.sessionID, agentID: "*" })
          const patches = collectPatchesToRevert(all, messageID, partID)

          if (patches.length === 0) {
            return {
              title: "undo revert: nothing to revert",
              metadata: { targets: 0, reverted: 0, files: [] } satisfies UndoMeta,
              output: `No file patches found from message ${short(messageID)} onward. Nothing to revert.`,
            }
          }

          const allFiles = Array.from(new Set(patches.flatMap((p) => p.files)))
          yield* snap.revert(patches)

          for (const file of allFiles) {
            yield* bus.publish(FileWatcher.Event.Updated, { file, event: "change" }).pipe(Effect.ignore)
            yield* bus.publish(File.Event.Edited, { file }).pipe(Effect.ignore)
          }

          return {
            title: `undo: reverted ${allFiles.length} file(s)`,
            metadata: { targets: 0, reverted: allFiles.length, files: allFiles } satisfies UndoMeta,
            output: `Reverted ${allFiles.length} file(s) to their pre-change state (from message ${short(messageID)}${partID ? ` part ${short(partID)}` : ""} onward):\n\n${allFiles.map(rel).join("\n")}`,
          }
        }),
    }
  }),
)
