import z from "zod"
import * as path from "path"
import { Effect } from "effect"
import * as Tool from "./tool"
import { LSP } from "../lsp"
import { createTwoFilesPatch } from "diff"
import DESCRIPTION from "./write.txt"
import { Bus } from "../bus"
import { File } from "../file"
import { FileWatcher } from "../file/watcher"
import { Format } from "../format"
import { AppFileSystem } from "@mimo-ai/shared/filesystem"
import { Instance } from "../project/instance"
import { SessionCwd } from "./session-cwd"
import { trimDiff } from "./edit"
import { assertWriteAllowed, askEditUnlessMemory } from "./external-directory"

const MAX_PROJECT_DIAGNOSTICS_FILES = 5

export const WriteTool = Tool.define(
  "write",
  Effect.gen(function* () {
    const lsp = yield* LSP.Service
    const fs = yield* AppFileSystem.Service
    const bus = yield* Bus.Service
    const format = yield* Format.Service

    return {
      description: DESCRIPTION,
      parameters: z.object({
        content: z.string().describe("The content to write to the file"),
        file_path: z.string().describe("The absolute path to the file to write (must be absolute, not relative)"),
        mode: z
          .enum(["overwrite", "append"])
          .optional()
          .describe(
            "Write mode: 'overwrite' (default) replaces the entire file content; 'append' adds content to the end of the existing file (creates the file if it doesn't exist). Use 'append' for chunked writing of large files (≥4000 chars) to keep each tool call's content parameter small — this avoids the model abandoning the tool_use mid-generation on long inputs.",
          ),
      }),
      execute: (params: { content: string; file_path: string; mode?: "overwrite" | "append" }, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const mode = params.mode ?? "overwrite"
          const filepath = path.isAbsolute(params.file_path)
            ? params.file_path
            : path.join(SessionCwd.get(ctx.sessionID), params.file_path)
          yield* assertWriteAllowed(ctx, filepath)

          const exists = yield* fs.existsSafe(filepath)
          const contentOld = exists ? yield* fs.readFileString(filepath) : ""
          const finalContent = mode === "append" ? contentOld + params.content : params.content

          const diff = trimDiff(createTwoFilesPatch(filepath, filepath, contentOld, finalContent))
          yield* askEditUnlessMemory(ctx, filepath, {
            patterns: [path.relative(Instance.worktree, filepath)],
            diff,
          })

          yield* fs.writeWithDirs(filepath, finalContent)
          if (mode === "overwrite") {
            yield* format.file(filepath)
          }
          yield* bus.publish(File.Event.Edited, { file: filepath })
          yield* bus.publish(FileWatcher.Event.Updated, {
            file: filepath,
            event: exists ? "change" : "add",
          })

          let output = mode === "append" ? "Appended to file successfully." : "Wrote file successfully."
          yield* lsp.touchFile(filepath, true)
          const diagnostics = yield* lsp.diagnostics()
          const normalizedFilepath = AppFileSystem.normalizePath(filepath)
          let projectDiagnosticsCount = 0
          for (const [file, issues] of Object.entries(diagnostics)) {
            const current = file === normalizedFilepath
            if (!current && projectDiagnosticsCount >= MAX_PROJECT_DIAGNOSTICS_FILES) continue
            const block = LSP.Diagnostic.report(current ? filepath : file, issues)
            if (!block) continue
            if (current) {
              output += `\n\nLSP errors detected in this file, please fix:\n${block}`
              continue
            }
            projectDiagnosticsCount++
            output += `\n\nLSP errors detected in other files:\n${block}`
          }

          return {
            title: path.relative(Instance.worktree, filepath),
            metadata: {
              diagnostics,
              filepath,
              exists: exists,
            },
            output,
          }
        }).pipe(Effect.orDie),
    }
  }),
)
