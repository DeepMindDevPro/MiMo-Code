import { Hono } from "hono"
import { describeRoute, validator, resolver } from "hono-openapi"
import z from "zod"
import { Permission } from "@/permission"
import { PermissionID } from "@/permission/schema"
import { errors } from "../../error"
import { lazy } from "@/util/lazy"
import { jsonRequest } from "./trace"

export const PermissionRoutes = lazy(() =>
  new Hono()
    .post(
      "/:requestID/reply",
      describeRoute({
        summary: "Respond to permission request",
        description: "Approve or deny a permission request from the AI assistant.",
        operationId: "permission.reply",
        responses: {
          200: {
            description: "Permission processed successfully",
            content: {
              "application/json": {
                schema: resolver(z.boolean()),
              },
            },
          },
          ...errors(400, 404),
        },
      }),
      validator(
        "param",
        z.object({
          requestID: PermissionID.zod,
        }),
      ),
      validator("json", z.object({ reply: Permission.Reply.zod, message: z.string().optional() })),
      async (c) =>
        jsonRequest("PermissionRoutes.reply", c, function* () {
          const params = c.req.valid("param")
          const json = c.req.valid("json")
          const svc = yield* Permission.Service
          yield* svc.reply({
            requestID: params.requestID,
            reply: json.reply,
            message: json.message,
          })
          return true
        }),
    )
    .get(
      "/",
      describeRoute({
        summary: "List pending permissions",
        description: "Get all pending permission requests across all sessions.",
        operationId: "permission.list",
        responses: {
          200: {
            description: "List of pending permissions",
            content: {
              "application/json": {
                schema: resolver(Permission.Request.zod.array()),
              },
            },
          },
        },
      }),
      async (c) =>
        jsonRequest("PermissionRoutes.list", c, function* () {
          const svc = yield* Permission.Service
          return yield* svc.list()
        }),
    )
    .post(
      "/mode",
      describeRoute({
        summary: "Set permission mode for a session",
        description:
          "Sets the permission mode (default/acceptEdits/plan/auto/bypass) for the given session. " +
          "Used by the TUI Shift+Tab cycle. Publishes a permission.mode.changed event so the footer badge syncs.",
        operationId: "permission.setMode",
        responses: {
          200: {
            description: "Mode set",
            content: {
              "application/json": {
                schema: resolver(z.object({ mode: z.string() })),
              },
            },
          },
          ...errors(400),
        },
      }),
      validator("json", z.object({ sessionID: z.string(), mode: z.enum(["default", "acceptEdits", "plan", "auto", "bypass"]) })),
      async (c) =>
        jsonRequest("PermissionRoutes.setMode", c, function* () {
          const json = c.req.valid("json")
          yield* Permission.setMode(json.sessionID as never, json.mode as never)
          return { mode: json.mode }
        }),
    ),
)
