/**
 * Shared helpers for paywall and checkout analytics, kept free of React and
 * PostHog imports so they can be unit tested.
 */

export type PaywallSource = 'free_user_gate' | 'post_trial_paywall'
export type CheckoutSource = PaywallSource | 'pricing_page'

/**
 * The app area a hard paywall blocked, taken from the first path segment
 * (e.g. `/extract/woolf` → `extract`). The home page reports `home`.
 */
export function paywallFeatureFromPath(pathname: string | null | undefined): string {
  const segment = (pathname ?? '').split('/').filter(Boolean)[0]
  return segment ? segment.toLowerCase() : 'home'
}

/**
 * Routes where FreeUserGate does not render, even for a free (lapsed-trial)
 * user: auth and checkout flows, plus drills, which stay free for everyone.
 */
export function isFreeUserGateExcludedPath(pathname: string | null | undefined): boolean {
  const path = pathname ?? ''
  return (
    path.startsWith('/pricing') ||
    path.startsWith('/checkout') ||
    path.startsWith('/login') ||
    path.startsWith('/signup') ||
    path === '/' ||
    path.startsWith('/drills')
  )
}

/**
 * Whether this overlay should send the canonical `paywall_shown` event.
 *
 * After a trial ends, both FreeUserGate and PostTrialPaywall mount on gated
 * routes such as /profile, /exercises and /extract. The gate sits on top
 * (z-index 9999 vs 1100), so only it should fire. The post-trial paywall
 * still fires on routes where the gate is hidden, such as home and drills.
 * It must not fire for someone who already has a paid plan, or on checkout
 * routes such as /checkout/complete, where the post-trial overlay can still
 * mount for a moment after payment before the layout refreshes.
 * Each event keeps its existing properties (source, pathname, feature, …).
 */
export function shouldCapturePaywallShown(
  source: PaywallSource,
  pathname: string | null | undefined,
  options?: { isPaying?: boolean },
): boolean {
  if (options?.isPaying) return false
  if ((pathname ?? '').startsWith('/checkout')) return false
  if (source === 'post_trial_paywall' && !isFreeUserGateExcludedPath(pathname)) {
    return false
  }
  return true
}

/**
 * Whop's legacy checkout returned `?receipt=pay_…`; Whop Elements returns
 * `?receipt_id=pay_…&payment_id=pay_…`. Accept all three so the checkout
 * complete page can reconcile the purchase either way.
 */
export function whopReceiptIdFromParams(params: {
  receipt?: string | string[]
  receipt_id?: string | string[]
  payment_id?: string | string[]
}): string | undefined {
  for (const value of [params.receipt, params.receipt_id, params.payment_id]) {
    const candidate = Array.isArray(value) ? value[0] : value
    if (typeof candidate === 'string' && /^pay_[A-Za-z0-9]+$/.test(candidate)) {
      return candidate
    }
  }
  return undefined
}
