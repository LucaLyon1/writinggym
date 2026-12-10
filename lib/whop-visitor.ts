/**
 * The Whop Pixel's visitor id (`wuid_…`), read in the browser at the moment the
 * buyer starts a checkout.
 *
 * Why this exists: Whop Ads attributes conversions from Whop's own payment data,
 * so a purchase billed by Stripe is invisible to the pixel. To keep first-party
 * attribution we capture the pixel's visitor id here, carry it through the
 * Stripe Checkout session metadata, and post the conversion back to Whop from
 * the Stripe webhook (see `lib/whop-conversions.ts`).
 *
 * The pixel stores the id in a first-party cookie named `_wuid` and mirrors it
 * to `localStorage` under the same key. Read it when the visitor acts, not at
 * page load — the cookie is set when the pixel first runs.
 * https://docs.whop.com/developer/ads/events-api
 */

export const WHOP_VISITOR_STORAGE_KEY = '_wuid'

const WHOP_VISITOR_PREFIX = 'wuid_'
const MAX_VISITOR_ID_LENGTH = 96
const VISITOR_ID_PATTERN = /^wuid_[A-Za-z0-9_-]+$/

/**
 * Accept only well-formed pixel ids. Anything else (a truncated cookie, a value
 * someone typed in) must not travel into a Stripe metadata field or an API call.
 */
export function normalizeWhopVisitorId(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (trimmed.length > MAX_VISITOR_ID_LENGTH) return null
  if (!VISITOR_ID_PATTERN.test(trimmed)) return null
  return trimmed
}

function readCookie(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    if (part.slice(0, eq).trim() !== name) continue
    const raw = part.slice(eq + 1).trim()
    try {
      return decodeURIComponent(raw)
    } catch {
      return raw
    }
  }
  return null
}

/**
 * Cookie first (the pixel's source of truth), then the localStorage mirror.
 * Pure so it can be tested without a DOM.
 */
export function readWhopVisitorId(
  cookieHeader: string | null | undefined,
  storedValue?: string | null
): string | null {
  const fromCookie = readCookie(cookieHeader, WHOP_VISITOR_STORAGE_KEY)
  return (
    normalizeWhopVisitorId(fromCookie) ??
    normalizeWhopVisitorId(storedValue ?? null)
  )
}

/** Browser-only convenience wrapper; returns null on the server. */
export function getWhopVisitorId(): string | null {
  if (typeof document === 'undefined') return null
  let stored: string | null = null
  try {
    stored = window.localStorage.getItem(WHOP_VISITOR_STORAGE_KEY)
  } catch {
    // Safari private mode and friends: the cookie is still readable.
  }
  return readWhopVisitorId(document.cookie, stored)
}
