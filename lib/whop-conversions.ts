/**
 * Report Stripe purchases back to Whop as pixel events.
 *
 * Whop Ads attributes conversions from Whop's own payment data, so once
 * checkout moves to Stripe its pixel stops seeing purchases and the ad
 * reporting goes blind. The Events API is the documented server-side
 * counterpart: `POST /events` accepts the same events the pixel sends, tied to
 * the visitor via `user.anonymous_id`.
 * https://docs.whop.com/developer/ads/events-api
 *
 * Rules this module follows:
 * - Best effort, never throws. A conversion report must not fail a webhook that
 *   has already taken someone's money (same contract as the Loops/Resend sync).
 * - One event id per Stripe Checkout session, so Whop's `(event_name, event_id)`
 *   dedupe makes retries harmless.
 * - Only Stripe sales are reported. Whop checkout records its own purchases, so
 *   sending `purchase` for those would double count (see lib/whop-pixel.ts).
 */

import type Stripe from 'stripe'

const DEFAULT_ENDPOINT = 'https://api.whop.com/api/v1/events'
const DEFAULT_TIMEOUT_MS = 5000
const PURCHASE_EVENT_NAME = 'purchase'

export interface WhopEventPayload {
  account_id: string
  event_name: string
  event_id?: string
  event_time?: string
  url?: string
  value?: number
  currency?: string
  action_source?: string
  user?: {
    anonymous_id?: string
    email?: string
    external_id?: string
  }
}

export interface WhopPurchaseInput {
  /** Stripe object id the conversion came from — also the dedupe key. */
  eventId: string
  /** Amount in major units (dollars, not cents). */
  value?: number | null
  /** ISO 4217 code; Whop wants it lowercased. */
  currency?: string | null
  /** The pixel's `wuid_…`; without it the event lands unattributed. */
  whopVisitorId?: string | null
  email?: string | null
  /** Our account id, so Whop can stitch later events to the same person. */
  externalUserId?: string | null
  /** Page the buyer checked out from, carrying the UTMs/click ids. */
  url?: string | null
  occurredAt?: string | Date | null
}

export interface WhopEventResult {
  status: 'sent' | 'skipped' | 'failed'
  reason?: string
  statusCode?: number
}

function isoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function compact<T extends object>(value: T): T {
  const out = {} as Record<string, unknown>
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined || entry === '') continue
    out[key] = entry
  }
  return out as T
}

export function buildWhopPurchaseEvent(
  input: WhopPurchaseInput,
  accountId: string
): WhopEventPayload {
  const user = compact({
    anonymous_id: input.whopVisitorId ?? undefined,
    email: input.email ?? undefined,
    external_id: input.externalUserId ?? undefined,
  })

  return compact({
    account_id: accountId,
    event_name: PURCHASE_EVENT_NAME,
    event_id: input.eventId,
    event_time: isoOrNull(input.occurredAt) ?? undefined,
    url: input.url ?? undefined,
    value: typeof input.value === 'number' && Number.isFinite(input.value) ? input.value : undefined,
    currency: input.currency ? input.currency.toLowerCase() : undefined,
    action_source: 'website',
    user: Object.keys(user).length > 0 ? user : undefined,
  })
}

/**
 * Map a completed Stripe Checkout session to a conversion. Returns null when
 * there is nothing to report (not a subscription sale, no amount).
 */
export function conversionFromCheckoutSession(
  session: Stripe.Checkout.Session
): WhopPurchaseInput | null {
  if (session.mode !== 'subscription') return null
  const amount = typeof session.amount_total === 'number' ? session.amount_total : null
  if (amount === null) return null

  const email = session.customer_details?.email ?? session.customer_email ?? null

  return {
    eventId: session.id,
    value: amount / 100,
    currency: session.currency ?? 'usd',
    whopVisitorId: session.metadata?.whop_wuid ?? null,
    email,
    externalUserId: session.client_reference_id ?? session.metadata?.user_id ?? null,
    url: session.metadata?.landing_url ?? null,
    occurredAt: session.created ? new Date(session.created * 1000) : null,
  }
}

export interface WhopEventDeps {
  fetchImpl?: typeof fetch
  endpoint?: string
  apiKey?: string
  accountId?: string
  timeoutMs?: number
}

/**
 * Post one conversion to Whop. Returns a result instead of throwing so callers
 * can log and carry on; callers should not `await` this on a hot path unless
 * they want the 5s worst case.
 */
export async function sendWhopPurchaseEvent(
  input: WhopPurchaseInput,
  deps: WhopEventDeps = {}
): Promise<WhopEventResult> {
  const apiKey = deps.apiKey ?? process.env.WHOP_API_KEY
  const accountId = deps.accountId ?? process.env.WHOP_ACCOUNT_ID
  if (!apiKey || !accountId) {
    return { status: 'skipped', reason: 'whop_events_not_configured' }
  }

  const payload = buildWhopPurchaseEvent(input, accountId)
  const doFetch = deps.fetchImpl ?? fetch
  const endpoint = deps.endpoint ?? DEFAULT_ENDPOINT

  try {
    const response = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        // Retries of the same session must not count twice.
        'Idempotency-Key': input.eventId.slice(0, 255),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    })

    if (response.ok) return { status: 'sent', statusCode: response.status }
    // Whop returns 409 when (event_name, event_id) was already recorded.
    if (response.status === 409) {
      return { status: 'skipped', reason: 'duplicate', statusCode: 409 }
    }
    return { status: 'failed', reason: `http_${response.status}`, statusCode: response.status }
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'unknown_error'
    return { status: 'failed', reason }
  }
}
