/**
 * Stripe checkout for the in-app plans (Core / Premium, monthly / yearly).
 *
 * Pure helpers: no Stripe or Supabase client here, so the route and tests
 * share them. The session metadata `product` is the app plan id, which the
 * Stripe webhook resolves through plans.stripe_lookup_key ('core' / 'premium').
 */

import type Stripe from 'stripe'
import type { BillingPlanConfig } from '@/lib/billing-plans'

/** Plans that cost nothing; holding one must not block buying a real plan. */
const UNPAID_PLAN_IDS = new Set(['free', 'trial'])
const LIVE_STATUSES = new Set(['active', 'trialing', 'past_due'])

/**
 * `subscriptions` has one row per user, so a second paid checkout would leave
 * the first subscription billing with nothing pointing at it. Block it and
 * send the buyer to "Manage billing" instead.
 */
export function hasLivePaidSubscription(
  row: { plan_id: string | null; status: string | null } | null
): boolean {
  if (!row?.plan_id || UNPAID_PLAN_IDS.has(row.plan_id)) return false
  return LIVE_STATUSES.has(row.status ?? '')
}

export interface StripeCheckoutInput {
  plan: BillingPlanConfig
  priceId: string
  siteUrl: string
  userId: string
  email: string | null
  /** Reuse the buyer's Stripe customer so cards and invoices stay together. */
  stripeCustomerId: string | null
  source?: string
  /**
   * The Whop Pixel visitor id, so the completed purchase can be reported back to
   * Whop Ads from the webhook (lib/whop-conversions.ts). Absent when the pixel
   * never ran — the sale is still recorded, it just can't be attributed.
   */
  whopVisitorId?: string | null
  /** Page the checkout started from; carries the UTMs and ad click ids. */
  landingUrl?: string | null
}

export function buildStripeCheckoutSession(
  input: StripeCheckoutInput
): Stripe.Checkout.SessionCreateParams {
  const site = input.siteUrl.replace(/\/$/, '')
  const metadata: Record<string, string> = {
    product: input.plan.appPlanId,
    plan_key: input.plan.key,
    billing_cycle: input.plan.billingCycle,
    user_id: input.userId,
    source: input.source ?? 'pricing_page',
  }
  // Stripe metadata is string-only and capped, so only carry what exists.
  if (input.whopVisitorId) metadata.whop_wuid = input.whopVisitorId.slice(0, 200)
  if (input.landingUrl) metadata.landing_url = input.landingUrl.slice(0, 500)

  const params: Stripe.Checkout.SessionCreateParams = {
    mode: 'subscription',
    line_items: [{ price: input.priceId, quantity: 1 }],
    allow_promotion_codes: true,
    client_reference_id: input.userId,
    success_url: `${site}/pricing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${site}/pricing?canceled=true`,
    metadata,
    subscription_data: { metadata },
  }

  if (input.stripeCustomerId) {
    params.customer = input.stripeCustomerId
  } else if (input.email) {
    params.customer_email = input.email
  }

  return params
}
