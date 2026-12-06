import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { BILLING_PLANS, getCheckoutProvider } from './billing-plans.ts'
import { buildStripeCheckoutSession, hasLivePaidSubscription } from './stripe-checkout.ts'

const base = {
  plan: BILLING_PLANS['premium-yearly'],
  priceId: 'price_123',
  siteUrl: 'https://proselab.io/',
  userId: 'user-uuid',
  email: 'writer@example.com',
  stripeCustomerId: null,
}

describe('buildStripeCheckoutSession', () => {
  test('creates a subscription checkout the webhook can map back to the app plan', () => {
    const params = buildStripeCheckoutSession(base)
    assert.equal(params.mode, 'subscription')
    assert.deepEqual(params.line_items, [{ price: 'price_123', quantity: 1 }])
    assert.equal(params.client_reference_id, 'user-uuid')
    // stripe-webhook resolvePlanId('premium') → plans.stripe_lookup_key
    assert.equal(params.metadata?.product, 'premium')
    assert.equal(params.subscription_data?.metadata?.product, 'premium')
    assert.equal(params.metadata?.plan_key, 'premium-yearly')
  })

  test('returns to the existing success and pricing pages without a double slash', () => {
    const params = buildStripeCheckoutSession(base)
    assert.equal(params.success_url, 'https://proselab.io/pricing/success?session_id={CHECKOUT_SESSION_ID}')
    assert.equal(params.cancel_url, 'https://proselab.io/pricing?canceled=true')
  })

  test('reuses an existing Stripe customer instead of prefilling the email', () => {
    const params = buildStripeCheckoutSession({ ...base, stripeCustomerId: 'cus_1' })
    assert.equal(params.customer, 'cus_1')
    assert.equal(params.customer_email, undefined)
  })

  test('prefills the email for first-time buyers', () => {
    const params = buildStripeCheckoutSession(base)
    assert.equal(params.customer, undefined)
    assert.equal(params.customer_email, 'writer@example.com')
  })
})

describe('hasLivePaidSubscription', () => {
  test('blocks a second checkout while a paid plan is live', () => {
    for (const status of ['active', 'trialing', 'past_due']) {
      assert.equal(hasLivePaidSubscription({ plan_id: 'core', status }), true, status)
    }
  })

  test('lets free, trial, ended and missing subscriptions buy', () => {
    assert.equal(hasLivePaidSubscription(null), false)
    assert.equal(hasLivePaidSubscription({ plan_id: 'trial', status: 'trialing' }), false)
    assert.equal(hasLivePaidSubscription({ plan_id: 'free', status: 'active' }), false)
    assert.equal(hasLivePaidSubscription({ plan_id: 'premium', status: 'canceled' }), false)
  })
})

describe('getCheckoutProvider', () => {
  test('defaults to Stripe and only switches to Whop when asked', () => {
    assert.equal(getCheckoutProvider(undefined), 'stripe')
    assert.equal(getCheckoutProvider(''), 'stripe')
    assert.equal(getCheckoutProvider('stripe'), 'stripe')
    assert.equal(getCheckoutProvider(' WHOP '), 'whop')
  })
})

describe('BILLING_PLANS', () => {
  test('every plan has a unique Stripe lookup key', () => {
    const keys = Object.values(BILLING_PLANS).map((p) => p.stripeLookupKey)
    assert.equal(new Set(keys).size, keys.length)
  })
})
