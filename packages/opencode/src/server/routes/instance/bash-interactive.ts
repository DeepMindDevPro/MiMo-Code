import { Hono } from "hono"
import { describeRoute, validator } from "hono-openapi"
import { resolver } from "hono-openapi"
import * as BashInteractive from "@/tool/bash-interactive"
import { SandboxService } from "@/sandbox/service"
import { Effect } from "effect"
import z from "zod"
import { errors } from "../../error"
import { lazy } from "@/util/lazy"
import { jsonRequest } from "./trace"

const ReplyInput = z.object({
  output: z.string().describe("Captured output from the interactive command"),
  exitCode: z.number().describe("Exit code of the interactive command"),
})

// E40: wrap an interactive command with sandbox-exec before the TUI spawns it.
// The TUI runs in a separate JS realm (Worker) and cannot access SandboxService
// directly — it fetches this route, the worker-side handler calls wrapWithSandbox.
const WrapInput = z.object({
  command: z.string().describe("The interactive command to sandbox-wrap"),
  shell: z.string().optional().describe("Shell name (e.g. sh, pwsh)"),
})

export const BashInteractiveRoutes = lazy(() =>
  new Hono()
    .get(
      "/",
      describeRoute({
        summary: "List pending interactive bash requests",
        description: "Get all pending interactive bash requests waiting for user interaction.",
        operationId: "bash.interactive.list",
        responses: {
          200: {
            description: "List of pending interactive requests",
            content: {
              "application/json": {
                schema: resolver(
                  z.array(
                    z.object({
                      id: z.string(),
                      command: z.string(),
                      cwd: z.string(),
                      description: z.string(),
                    }),
                  ),
                ),
              },
            },
          },
        },
      }),
      async (c) =>
        jsonRequest("BashInteractiveRoutes.list", c, function* () {
          const svc = yield* BashInteractive.Service
          return yield* svc.list()
        }),
    )
    .post(
      "/:id/reply",
      describeRoute({
        summary: "Reply to interactive bash request",
        description: "Provide the result of an interactive bash command execution.",
        operationId: "bash.interactive.reply",
        responses: {
          200: {
            description: "Reply accepted",
            content: {
              "application/json": {
                schema: resolver(z.boolean()),
              },
            },
          },
          ...errors(400, 404),
        },
      }),
      validator("param", z.object({ id: z.string() })),
      validator("json", ReplyInput),
      async (c) =>
        jsonRequest("BashInteractiveRoutes.reply", c, function* () {
          const params = c.req.valid("param")
          const json = c.req.valid("json")
          const svc = yield* BashInteractive.Service
          yield* svc.reply({
            id: params.id,
            output: json.output,
            exitCode: json.exitCode,
          })
          return true
        }),
    )
    .post(
      "/:id/wrap",
      describeRoute({
        summary: "Sandbox-wrap an interactive bash command",
        description:
          "Wraps the given command with sandbox-exec via the worker-side SandboxService. " +
          "Returns the original command if the sandbox is disabled or wrapping fails (fail-open). " +
          "Used by the TUI before spawning interactive commands (ssh/sudo/etc) so they cannot escape the OS sandbox.",
        operationId: "bash.interactive.wrap",
        responses: {
          200: {
            description: "Wrapped (or original) command",
            content: {
              "application/json": {
                schema: resolver(z.object({ command: z.string() })),
              },
            },
          },
          ...errors(400),
        },
      }),
      validator("param", z.object({ id: z.string() })),
      validator("json", WrapInput),
      async (c) =>
        jsonRequest("BashInteractiveRoutes.wrap", c, function* () {
          const json = c.req.valid("json")
          const sandbox = yield* SandboxService
          const wrapped = yield* sandbox
            .wrapWithSandbox(json.command, { shell: json.shell })
            .pipe(Effect.catchTag("SandboxError", () => Effect.succeed(json.command)))
          return { command: wrapped }
        }),
    ),
)
