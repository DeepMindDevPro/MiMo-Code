import { Hono } from "hono"
import { describeRoute } from "hono-openapi"
import { Bus } from "@/bus"
import { ExternalTrigger } from "@/session/harness-events"
import { verify, NonceStore } from "@/session/webhook-security"

/**
 * T4: Webhook HTTP route (§4.6). Receives external triggers (git push, CI
 * failure, PR events), verifies the three-layer defense (HMAC + timestamp ±5min
 * + nonce single-use), then publishes ExternalTrigger → Bus → HarnessLoop
 * wakes the "webhook" agent.
 *
 * The nonce store is process-local (single-instance, R4). The secret comes
 * from `MIMOCODE_WEBHOOK_SECRET` (env); absent → 503.
 */

const store = new NonceStore()

export const WebhookRoutes = () =>
  new Hono().post(
    "/webhook",
    describeRoute({
      summary: "Receive an external trigger",
      description:
        "Verified webhook: HMAC-SHA256 signature, ±5min timestamp window, single-use nonce. On success publishes harness.external_trigger.",
      operationId: "webhook.trigger",
      responses: {
        200: { description: "Trigger accepted" },
        400: { description: "Invalid JSON body" },
        401: { description: "Invalid HMAC signature" },
        408: { description: "Timestamp outside ±5min window" },
        409: { description: "Nonce replayed" },
        503: { description: "Webhook secret not configured" },
      },
    }),
    async (c) => {
      const secret = process.env["MIMOCODE_WEBHOOK_SECRET"]
      if (!secret) return c.json({ error: "webhook secret not configured" }, 503)

      const body = await c.req.text()
      const signature = c.req.header("X-Webhook-Signature") ?? ""
      const timestamp = Number(c.req.header("X-Webhook-Timestamp") ?? NaN)
      const nonce = c.req.header("X-Webhook-Nonce") ?? ""

      const result = verify({ secret, body, signature, timestamp, nonce, now: Date.now(), store })
      if (!result.ok) return c.json({ error: result.reason }, result.status)

      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(body)
      } catch {
        return c.json({ error: "invalid JSON body" }, 400)
      }

      await Bus.publish(ExternalTrigger, { ...payload, receivedAt: timestamp } as never)
      return c.json({ ok: true }, 200)
    },
  )
