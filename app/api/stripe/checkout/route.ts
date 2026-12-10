import { NextResponse } from 'next/server'
import Stripe from 'stripe'
import { createClient } from '@/lib/supabase/server'
import { BILLING_PLANS, isBillingPlanKey } from '@/lib/billing-plans'
import { buildStripeCheckoutSession, hasLivePaidSubscription } from '@/lib/stripe-checkout'
import { normalizeWhopVisitorId } from '@/lib/whop-visitor'

/**
 * Start a Stripe Checkout for one of the in-app plans.
 *
 * Mirrors the legacy /api/create-checkout-session (which the landing site may
 * still call) in using Stripe managed payments; set STRIPE_MANAGED_PAYMENTS=0
 * to fall back to automatic tax instead.
 */
const useManagedPayments = process.env.STRIPE_MANAGED_PAYMENTS !== '0'

/** Private-preview API version that unlocks managed payments (not in the SDK's types). */
const MANAGED_PAYMENTS_API_VERSION =
  '2026-01-28.clover; managed_payments_preview=v1' as unknown as Stripe.StripeConfig['apiVersion']

function stripeClient() {
  return new Stripe(
    process.env.STRIPE_SECRET_KEY!,
    useManagedPayments ? { apiVersion: MANAGED_PAYMENTS_API_VERSION } : {}
  )
}

function siteUrl(request: Request) {
  return (
    process.env.NEXT_PUBLIC_SITE_URL ??
    process.env.SITE_URL ??
    new URL(request.url).origin
  )
}

export async function POST(request: Request) {
  if (!process.env.STRIPE_SECRET_KEY) {
    return NextResponse.json({ error: 'Billing is not configured.' }, { status: 500 })
  }

  const body = (await request.json().catch(() => ({}))) as {
    planKey?: unknown
    source?: unknown
    whopVisitorId?: unknown
    pageUrl?: unknown
  }
  if (!isBillingPlanKey(body.planKey)) {
    return NextResponse.json({ error: 'Unknown plan.' }, { status: 400 })
  }
  const plan = BILLING_PLANS[body.planKey]

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) {
    const next = `/pricing?checkout=${encodeURIComponent(plan.key)}`
    return NextResponse.json(
      { error: 'Sign in to subscribe.', signup: `/signup?next=${encodeURIComponent(next)}` },
      { status: 401 }
    )
  }

  const { data: existing } = await supabase
    .from('subscriptions')
    .select('plan_id, status, stripe_customer_id')
    .eq('user_id', user.id)
    .maybeSingle()

  if (hasLivePaidSubscription(existing)) {
    return NextResponse.json(
      {
        error: 'You already have an active plan. Change or cancel it from Manage billing in your settings.',
        manage: '/profile/settings',
      },
      { status: 409 }
    )
  }

  try {
    const stripe = stripeClient()
    const prices = await stripe.prices.list({ lookup_keys: [plan.stripeLookupKey], active: true, limit: 1 })
    const price = prices.data[0]
    if (!price) {
      console.error('[stripe checkout] No active price for lookup key', plan.stripeLookupKey)
      return NextResponse.json({ error: 'This plan is not available right now.' }, { status: 503 })
    }

    const params = buildStripeCheckoutSession({
      plan,
      priceId: price.id,
      siteUrl: siteUrl(request),
      userId: user.id,
      email: user.email ?? null,
      stripeCustomerId: existing?.stripe_customer_id ?? null,
      source: typeof body.source === 'string' ? body.source.slice(0, 64) : undefined,
      // Carried into session metadata so the webhook can report the purchase to
      // Whop Ads; both are re-validated here rather than trusted from the client.
      whopVisitorId: normalizeWhopVisitorId(
        typeof body.whopVisitorId === 'string' ? body.whopVisitorId : null
      ),
      landingUrl:
        typeof body.pageUrl === 'string' && body.pageUrl.startsWith('http')
          ? body.pageUrl.slice(0, 500)
          : null,
    })
    if (useManagedPayments) {
      // @ts-expect-error – managed_payments is in private preview
      params.managed_payments = { enabled: true }
    } else {
      params.automatic_tax = { enabled: true }
    }

    const session = await stripe.checkout.sessions.create(params)
    if (!session.url) throw new Error('Stripe returned a session without a URL')
    return NextResponse.json({ url: session.url })
  } catch (error) {
    console.error('[stripe checkout] Failed to create session:', error)
    return NextResponse.json(
      { error: 'We couldn’t start checkout just now. Please try again.' },
      { status: 500 }
    )
  }
}
