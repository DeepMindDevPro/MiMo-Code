export * as ConfigSandbox from "./sandbox"
import { Schema } from "effect"
import { zod } from "@/util/effect-zod"
import { withStatics } from "@/util/schema"

// §6.2 — E38: Schema.withDefault doesn't exist in effect 4.0.0-beta.48 (and the
// effect-zod bridge only recognises withDecodingDefault / optional). The whole
// src/config tree uses Schema.optional(...) + consumer-side ?? default. Mirror
// that here; nullish coalescing lives in sandbox/service.ts convertConfig (§4.3).

export const FilesystemConfig = Schema.Struct({
  denyRead: Schema.optional(Schema.Array(Schema.String)),
  allowRead: Schema.optional(Schema.Array(Schema.String)),
  allowWrite: Schema.optional(Schema.Array(Schema.String)),
  denyWrite: Schema.optional(Schema.Array(Schema.String)),
})
  .annotate({ identifier: "SandboxFilesystemConfig" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type FilesystemConfig = Schema.Schema.Type<typeof FilesystemConfig>

export const NetworkConfig = Schema.Struct({
  allowedDomains: Schema.optional(Schema.Array(Schema.String)),
  deniedDomains: Schema.optional(Schema.Array(Schema.String)),
})
  .annotate({ identifier: "SandboxNetworkConfig" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type NetworkConfig = Schema.Schema.Type<typeof NetworkConfig>

export const Info = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean), // consumer ?? false
  failIfUnavailable: Schema.optional(Schema.Boolean), // ?? false (fail-open)
  filesystem: Schema.optional(FilesystemConfig),
  network: Schema.optional(NetworkConfig),
})
  .annotate({ identifier: "SandboxConfig" })
  .pipe(withStatics((s) => ({ zod: zod(s) })))
export type Info = Schema.Schema.Type<typeof Info>
