export * as ConfigClassifier from "./classifier"
import { Schema } from "effect"
import { zod } from "@/util/effect-zod"
import { withStatics } from "@/util/schema"

// §6.3 — E38: withDefault doesn't exist in effect 4.0.0-beta.48 (bridge only
// recognises withDecodingDefault / optional). Mirror src/config convention:
// optional + consumer-side ?? default.
export const Info = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean), // auto mode only; ?? false
  model: Schema.optional(Schema.String), // default: current session model; can pin a small model to save cost
  failClosed: Schema.optional(Schema.Boolean), // ?? true (classifier failure denies)
  maxConsecutiveDenials: Schema.optional(Schema.Number), // ?? 3
  maxTotalDenials: Schema.optional(Schema.Number), // ?? 20
  twoStage: Schema.optional(Schema.Boolean), // ?? true
})
  .annotate({ identifier: "ClassifierConfig" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type Info = Schema.Schema.Type<typeof Info>
