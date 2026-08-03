import { Log } from "../util"
import { Context, Effect, Layer, Schema } from "effect"

const log = Log.create({ service: "config.summary" })

export const Info = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean).annotate({
    description: "Enable intelligent summary that adapts prompt complexity based on session characteristics. Defaults to true.",
    default: true,
  }),
  always_simple: Schema.optional(Schema.Boolean).annotate({
    description: "When true, always use simple summary prompt regardless of session complexity. Defaults to false.",
    default: false,
  }),
  max_output_tokens: Schema.optional(Schema.Number).annotate({
    description: "Maximum tokens for summary output. Helps control summary verbosity. Defaults to 8000.",
    default: 8000,
  }),
})

export type Info = Schema.Schema.Type<typeof Info>

export class Service extends Context.Service<Service, Info>()("@opencode/ConfigSummary") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    return {
      enabled: true,
      always_simple: false,
      max_output_tokens: 8000,
    }
  }),
)

export const defaultLayer = layer

export const defaultInfo: Info = {
  enabled: true,
  always_simple: false,
  max_output_tokens: 8000,
}

export * as ConfigSummary from "./summary"
