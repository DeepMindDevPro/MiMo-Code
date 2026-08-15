import { describe, test, expect } from "bun:test"
import {
  NonceStore,
  computeHmac,
  verify,
  verifyHmac,
  verifyTimestamp,
  TIMESTAMP_WINDOW_MS,
} from "@/session/webhook-security"

const SECRET = "test-secret"
const BODY = `{"triggerType":"git_push","receivedAt":1000}`
const now = 1000

const good = (overrides: Partial<Parameters<typeof verify>[0]> = {}) =>
  verify({
    secret: SECRET,
    body: BODY,
    signature: computeHmac(SECRET, BODY),
    timestamp: now,
    nonce: "n1",
    now,
    store: new NonceStore(),
    ...overrides,
  })

describe("webhook-security P0 — three-layer defense", () => {
  test("P0-U7: HMAC tamper → 401; correct → ok", () => {
    expect(good().ok).toBe(true)
    // tampered body
    expect(good({ body: BODY + "x" }).ok).toBe(false)
    // wrong secret
    expect(good({ secret: "other" }).ok).toBe(false)
    // 20 signature variants all rejected
    let rejected = 0
    for (let i = 0; i < 20; i++) {
      if (!verifyHmac(SECRET, BODY, "0".repeat(64).slice(0, 63) + i.toString(16).slice(-1))) rejected++
    }
    expect(rejected).toBe(20)
  })

  test("P0-U8: timestamp ±5min window → 408 outside, ok inside", () => {
    const win = TIMESTAMP_WINDOW_MS
    // inside (both edges)
    expect(good({ timestamp: now + win, now }).ok).toBe(true)
    expect(good({ timestamp: now - win, now }).ok).toBe(true)
    // outside (just beyond)
    expect(good({ timestamp: now + win + 1, now }).ok).toBe(false)
    expect(good({ timestamp: now - win - 1, now }).ok).toBe(false)
    // non-finite
    expect(good({ timestamp: NaN, now }).ok).toBe(false)
  })

  test("P0-U9: nonce replay → 409; fresh → ok", () => {
    const store = new NonceStore()
    const first = good({ store, nonce: "nonce-a" })
    expect(first.ok).toBe(true)
    const replay = good({ store, nonce: "nonce-a" })
    expect(replay.ok).toBe(false)
    expect(replay.ok ? null : replay.status).toBe(409)
    // a different nonce is fresh
    expect(good({ store, nonce: "nonce-b" }).ok).toBe(true)
    // store TTL eviction frees a nonce for reuse (advance now + timestamp
    // together so the timestamp window doesn't trip before the nonce check)
    const later = now + 11 * 60 * 1000
    const reused = good({ store, nonce: "nonce-a", now: later, timestamp: later })
    expect(reused.ok).toBe(true)
  })
})
