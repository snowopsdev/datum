import { trackTask } from '../lib/queueActivity'
import { createHmac, timingSafeEqual } from 'node:crypto'

import type { TaskConfig } from 'payload'

import { resolveWebhookSettings } from '../lib/webhookSettings'

type WebhookDeliverTask = {
  input: { event: string; body: Record<string, unknown> }
  output: { delivered: boolean; status: number | null }
}

/**
 * Matches Hygraph's documented delivery contract (3s timeout, 5 attempts
 * total) so a slow or flapping receiver neither blocks the queue nor loses
 * events silently: after the retries run out the job stays visible as failed.
 */
export const DELIVERY_TIMEOUT_MS = 3_000
export const DELIVERY_RETRIES = 4

export const SIGNATURE_HEADER = 'x-datum-signature'
export const TIMESTAMP_HEADER = 'x-datum-timestamp'
export const EVENT_HEADER = 'x-datum-event'

/**
 * The timestamp is inside the signed material so a captured delivery cannot be
 * replayed later with a fresh-looking header; the receiver checks freshness
 * against the same timestamp it verifies.
 */
export function signWebhookBody(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`
}

/** Receiver-side check, constant-time. Used by the revalidate route and tests. */
export function verifyWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
  signature: string,
): boolean {
  const expected = Buffer.from(signWebhookBody(secret, timestamp, rawBody))
  const received = Buffer.from(signature)
  return expected.length === received.length && timingSafeEqual(expected, received)
}

/**
 * A delivery error with the destination and the secret taken out.
 *
 * The message is persisted on the job row. The URL may carry a token in its
 * query string and `fetch` quotes it back ("Failed to parse URL from ..."), so
 * the URL is removed as configured, as `URL` normalises it, and as a bare query
 * string, longest first so a partial match cannot leave the rest behind.
 */
export function redactDeliveryError(message: string, url: string, secret: string): string {
  // An empty string would match between every character and shred the message.
  const forms = new Set<string>(url ? [url] : [])
  if (url)
    try {
      const parsed = new URL(url)
      forms.add(parsed.href)
      if (parsed.search.length > 1) forms.add(parsed.search)
    } catch {
      // Unparseable is the case fetch quotes verbatim; the raw string covers it.
      const query = url.indexOf('?')
      if (query >= 0 && query < url.length - 1) forms.add(url.slice(query))
    }
  let redacted = message
  for (const form of [...forms].sort((a, b) => b.length - a.length)) {
    redacted = redacted.replaceAll(form, '[webhook url]')
  }
  if (secret) redacted = redacted.replaceAll(secret, '[redacted]')
  return redacted.slice(0, 300)
}

/**
 * The error's message plus its cause's. Node's `fetch` reports every network
 * failure as a bare "fetch failed" and puts what happened (`ECONNREFUSED`, a
 * TLS failure, a DNS miss) on `cause`, which is the part an operator needs.
 */
function deliveryErrorMessage(error: Error): string {
  const cause = error.cause
  const detail = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  return detail ? `${error.message}: ${detail}` : error.message
}

export const WebhookDeliverTask: TaskConfig<WebhookDeliverTask> = {
  slug: 'webhook-deliver',
  ...trackTask('webhooks', 'webhook-deliver'),
  label: 'Webhook delivery',
  retries: DELIVERY_RETRIES,
  inputSchema: [
    { name: 'event', type: 'text', required: true },
    { name: 'body', type: 'json', required: true },
  ],
  outputSchema: [
    { name: 'delivered', type: 'checkbox', required: true },
    { name: 'status', type: 'json' },
  ],
  async handler({ input, req }) {
    // Settings are re-resolved at delivery time, not enqueue time, so flipping
    // the kill switch also silences deliveries already sitting in the queue.
    const doc = await req.payload.findGlobal({ slug: 'webhook-settings', depth: 0 })
    const settings = resolveWebhookSettings(doc, process.env)
    if (!settings.enabled || !settings.url || !settings.secret) {
      return { output: { delivered: false, status: null } }
    }

    const rawBody = JSON.stringify(input.body)
    const timestamp = String(Date.now())
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS)
    try {
      const response = await fetch(settings.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [SIGNATURE_HEADER]: signWebhookBody(settings.secret, timestamp, rawBody),
          [TIMESTAMP_HEADER]: timestamp,
          [EVENT_HEADER]: input.event,
        },
        body: rawBody,
        signal: controller.signal,
        // A redirect would resend the signed POST somewhere nobody configured
        // (or quietly turn it into a GET); a 3xx is a failed delivery instead.
        redirect: 'manual',
      })
      // Nothing reads the receiver's reply; release the connection now rather
      // than leaving the body for garbage collection.
      await response.body?.cancel().catch(() => {})
      if (!response.ok) {
        throw new Error(`webhook endpoint answered ${response.status} for "${input.event}"`)
      }
      return { output: { delivered: true, status: response.status } }
    } catch (error) {
      // Throwing hands the job back to the queue for its remaining retries, and
      // the message is persisted on the job row. The URL may carry a token in
      // its query string and fetch quotes it back ("Failed to parse URL from
      // ..."), so it is redacted along with the secret.
      const reason =
        error instanceof Error && error.name === 'AbortError'
          ? `timed out after ${DELIVERY_TIMEOUT_MS}ms`
          : error instanceof Error
            ? redactDeliveryError(deliveryErrorMessage(error), settings.url, settings.secret)
            : 'delivery failed'
      throw new Error(`webhook delivery for "${input.event}" failed: ${reason}`)
    } finally {
      clearTimeout(timer)
    }
  },
}
