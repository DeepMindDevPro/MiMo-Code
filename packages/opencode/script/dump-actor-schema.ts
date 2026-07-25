import z from "zod"
import * as ProviderTransform from "../src/provider/transform"

const runSchema = z.strictObject({
  action: z.literal("run").describe("Spawn a subagent and block until it completes."),
  description: z.string().min(1).describe("A short (3-5 words) description of the task."),
  prompt: z.string().min(1).describe("The task for the agent to perform."),
  subagent_type: z.enum(["general", "explore"]).describe("The type of specialized agent."),
  model: z.string().min(1).optional().describe("(optional) model override"),
  actor_id: z.string().min(1).optional().describe("(optional) resume prior actor"),
  timeout_ms: z.number().int().positive().optional(),
  task_id: z.string().min(1).optional(),
})

const spawnSchema = z.strictObject({
  action: z.literal("spawn").describe("Spawn a subagent and return its actor_id immediately."),
  description: z.string().min(1),
  prompt: z.string().min(1),
  subagent_type: z.enum(["general", "explore"]),
  model: z.string().min(1).optional(),
  actor_id: z.string().min(1).optional(),
  task_id: z.string().min(1).optional(),
})

const statusSchema = z.strictObject({
  action: z.literal("status"),
  actor_id: z.string().min(1).describe("Actor session id to operate on."),
})

const waitSchema = z.strictObject({
  action: z.literal("wait"),
  actor_id: z.string().min(1),
  timeout_ms: z.number().int().positive().optional(),
})

const cancelSchema = z.strictObject({
  action: z.literal("cancel"),
  actor_id: z.string().min(1),
})

const sendSchema = z.strictObject({
  action: z.literal("send"),
  to_actor_id: z.string().min(1).describe("Target actor ID."),
  content: z.string().min(1).describe("Message content."),
  to_session_id: z.string().min(1).optional(),
  type: z.string().optional(),
})

const parameters = z.strictObject({
  operation: z
    .discriminatedUnion("action", [
      runSchema,
      spawnSchema,
      statusSchema,
      waitSchema,
      cancelSchema,
      sendSchema,
    ])
    .meta({ type: "object" }),
})

const fakeModel = {
  providerID: "glm52",
  api: { id: "glm-5.2", npm: "@ai-sdk/anthropic" },
  id: "glm-5.2",
} as any

const jsonSchema = z.toJSONSchema(parameters)
const transformed = ProviderTransform.schema(fakeModel, jsonSchema as any)

console.log("========== BEFORE transform (z.toJSONSchema raw) ==========")
console.log(JSON.stringify(jsonSchema, null, 2))

console.log("\n========== AFTER transform.schema (MODEL VIEW) ==========")
console.log(JSON.stringify(transformed, null, 2))

console.log("\n========== DIAGNOSIS ==========")
const op = (transformed as any)?.properties?.operation ?? (transformed as any)?.properties?.["operation"]
console.log("operation field present:", "operation" in ((transformed as any)?.properties ?? {}))
if (op) {
  console.log("operation has anyOf:", Array.isArray(op.anyOf))
  console.log("operation has oneOf:", Array.isArray(op.oneOf))
  console.log("operation.type:", op.type)
  console.log("operation.properties keys:", Object.keys(op.properties ?? {}))
  console.log("operation.action shape:", JSON.stringify(op.properties?.action ?? op.properties?.["action"]))
  console.log("operation.action has const:", "const" in (op.properties?.action ?? op.properties?.["action"] ?? {}))
  console.log("operation.action has enum:", "enum" in (op.properties?.action ?? op.properties?.["action"] ?? {}))
} else {
  console.log("operation field MISSING — root was flattened, keys:", Object.keys((transformed as any)?.properties ?? {}))
  console.log("root action shape:", JSON.stringify((transformed as any)?.properties?.action ?? (transformed as any)?.properties?.["action"]))
}
