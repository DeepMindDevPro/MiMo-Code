import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { WebhookRoutes } from "@/server/routes/instance/webhook"
import { computeHmac } from "@/session/webhook-security"

const SECRET = "test-secret"
const BODY = JSON.stringify({ triggerType: "git_push", repository: "org/repo" })

const headers = (sig: string, ts: number, nonce: string) => ({
  "X-Webhook-Signature": sig,
  "X-Webhook-Timestamp": String(ts),
  "X-Webhook-Nonce": nonce,
})

describe("webhook route P0-U10 — status-code mapping", () => {
  beforeEach(() => {
    process.env["MIMOCODE_WEBHOOK_SECRET"] = SECRET
  })
  afterEach(() => {
    delete process.env["MIMOCODE_WEBHOOK_SECRET"]
  })

  test("bad signature → 401", async () => {
    const app = WebhookRoutes()
    const res = await app.request("/webhook", {
      method: "POST",
      headers: headers("bad-sig", Date.now(), "u10-401"),
      body: BODY,
    })
    expect(res.status).toBe(401)
  })

  test("stale timestamp → 408", async () => {
    const app = WebhookRoutes()
    const res = await app.request("/webhook", {
      method: "POST",
      headers: headers(computeHmac(SECRET, BODY), Date.now() - 10 * 60 * 1000, "u10-408"),
      body: BODY,
    })
    expect(res.status).toBe(408)
  })

  test("nonce replay → 409 (first call consumes, second rejected)", async () => {
    const app = WebhookRoutes()
    const h = headers(computeHmac(SECRET, BODY), Date.now(), "u10-replay")
    // first call: verify passes, nonce consumed (reaches Bus.publish which
    // may fail — Hono returns 500, but the nonce is already consumed by verify)
    await app.request("/webhook", { method: "POST", headers: h, body: BODY })
    // second call: same nonce → 409
    const r2 = await app.request("/webhook", { method: "POST", headers: h, body: BODY })
    expect(r2.status).toBe(409)
  })

  test("no secret configured → 503", async () => {
    delete process.env["MIMOCODE_WEBHOOK_SECRET"]
    const app = WebhookRoutes()
    const res = await app.request("/webhook", { method: "POST", body: BODY })
    expect(res.status).toBe(503)
  })

  test("invalid JSON body (after verify passes) → 400", async () => {
    const app = WebhookRoutes()
    const badBody = "not-json"
    const res = await app.request("/webhook", {
      method: "POST",
      headers: headers(computeHmac(SECRET, badBody), Date.now(), "u10-400"),
      body: badBody,
    })
    expect(res.status).toBe(400)
  })
})
