import { createHmac, timingSafeEqual } from "crypto"

/**
 * T4: Webhook security (§4.6). Three-layer defense for the external-trigger
 * HTTP endpoint:
 *   1. HMAC-SHA256 over the raw body (constant-time compare) — authenticity.
 *   2. Timestamp ±5min window — replay-window bounding.
 *   3. Nonce single-use (in-memory store, TTL) — replay rejection.
 *
 * Pure, synchronous, no Effect — the HTTP route (P0.4) calls `verify()`
 * and 401/408/409 on the matching failure. The nonce store is process-local
 * (single-instance, R4); a DB-backed store lands with multi-host (P3).
 */

export const TIMESTAMP_WINDOW_MS = 5 * 60 * 1000
const NONCE_TTL_MS = 10 * 60 * 1000

export class NonceStore {
  private readonly seen = new Map<string, number>()

  /** Returns true if the nonce is fresh (and records it); false if replayed. */
  consume(nonce: string, now: number): boolean {
    this.evict(now)
    if (this.seen.has(nonce)) return false
    this.seen.set(nonce, now + NONCE_TTL_MS)
    return true
  }

  private evict(now: number) {
    for (const [nonce, expiry] of this.seen) {
      if (expiry <= now) this.seen.delete(nonce)
    }
  }

  /** Test-only: inspect size. */
  get size(): number {
    return this.seen.size
  }
}

export const computeHmac = (secret: string, body: string): string =>
  createHmac("sha256", secret).update(body).digest("hex")

/** Constant-time equality of two equal-length hex strings. */
export const verifyHmac = (secret: string, body: string, signature: string): boolean => {
  const expected = computeHmac(secret, body)
  const a = Buffer.from(expected)
  const b = Buffer.from(signature)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export const verifyTimestamp = (
  receivedAt: number,
  now: number,
  windowMs = TIMESTAMP_WINDOW_MS,
): boolean => {
  if (!Number.isFinite(receivedAt)) return false
  return Math.abs(now - receivedAt) <= windowMs
}

export interface VerifyInput {
  readonly secret: string
  readonly body: string
  readonly signature: string
  readonly timestamp: number
  readonly nonce: string
  readonly now: number
  readonly store: NonceStore
}

export type VerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 401 | 408 | 409; readonly reason: string }

export const verify = (input: VerifyInput): VerifyResult => {
  if (!verifyHmac(input.secret, input.body, input.signature)) {
    return { ok: false, status: 401, reason: "invalid signature" }
  }
  if (!verifyTimestamp(input.timestamp, input.now)) {
    return { ok: false, status: 408, reason: "timestamp outside ±5min window" }
  }
  if (!input.store.consume(input.nonce, input.now)) {
    return { ok: false, status: 409, reason: "nonce replayed" }
  }
  return { ok: true }
}
