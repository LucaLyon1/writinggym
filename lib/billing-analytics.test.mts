import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  buildMembershipEvents,
  buildPurchaseEvents,
  buildStripeActivationEvents,
  buildStripeLifecycleEvent,
  buildStripePurchaseEvents,
  buildStripeRenewalEvents,
  stripeMinorToMajor,
  deterministicUuid,
  resolvePurchaseIdentity,
  sendServerEvents,
  type CaptureClient,
  type ServerAnalyticsEvent,
} from './billing-analytics.ts'

const payment = {
  id: 'pay_abc123',
  total: 9.99,
  usd_total: 9.99,
  subtotal: 9.99,
  currency: 'usd',
  billing_reason: 'subscription_create',
  paid_at: '2026-11-20T20:57:00.000Z',
  created_at: '2026-11-20T20:56:00.000Z',
  membership: { id: 'mem_1' },
  plan: { id: 'plan_LHuMredoSf6M1' },
  promo_code: null,
}

const silent = { error: () => {}, warn: () => {} }

describe('deterministicUuid', () => {
  test('is stable, UUID-shaped and seed-specific', () => {
    const a = deterministicUuid('purchase_completed:pay_abc123')
    assert.equal(a, deterministicUuid('purchase_completed:pay_abc123'))
    assert.notEqual(a, deterministicUuid('purchase_completed:pay_other'))
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('buildPurchaseEvents', () => {
  test('first purchase sends one purchase_completed with revenue properties', () => {
    const events = buildPurchaseEvents({
      userId: 'user-1', payment, appPlanId: 'premium', interval: 'monthly', source: 'whop_webhook',
    })
    assert.equal(events.length, 1)
    const [e] = events
    assert.equal(e.event, 'purchase_completed')
    assert.equal(e.distinctId, 'user-1')
    assert.equal(e.timestamp?.toISOString(), payment.paid_at)
    assert.equal(e.uuid, deterministicUuid('purchase_completed:pay_abc123'))
    assert.equal(e.properties.plan_id, 'premium')
    assert.equal(e.properties.whop_plan_id, 'plan_LHuMredoSf6M1')
    assert.equal(e.properties.amount, 9.99)
    assert.equal(e.properties.revenue, 9.99)
    assert.equal(e.properties.$revenue, 9.99)
    assert.equal(e.properties.currency, 'USD')
    assert.equal(e.properties.interval, 'monthly')
    assert.equal(e.properties.is_renewal, false)
    assert.equal(e.properties.promo_code_id, null)
    assert.equal(e.properties.promo_code, null)
    assert.deepEqual(e.properties.$set, {
      plan_tier: 'premium', billing_interval: 'monthly', subscription_status: 'active', is_paying_customer: true,
    })
  })

  test('includes the promo code string when Whop sends one', () => {
    const [e] = buildPurchaseEvents({
      userId: 'user-1',
      payment: {
        ...payment,
        promo_code: { id: 'promo_8pmfVJuJ3fiP', code: 'BLACKFRIDAY26' },
      },
      appPlanId: 'premium',
      interval: 'yearly',
      source: 'whop_webhook',
    })
    assert.equal(e.properties.promo_code_id, 'promo_8pmfVJuJ3fiP')
    assert.equal(e.properties.promo_code, 'BLACKFRIDAY26')
  })

  test('webhook and checkout sync produce the same uuid and timestamp (PostHog de-dupes)', () => {
    const a = buildPurchaseEvents({ userId: 'u', payment, appPlanId: 'premium', interval: 'monthly', source: 'whop_webhook' })[0]
    const b = buildPurchaseEvents({ userId: 'u', payment, appPlanId: 'premium', interval: 'monthly', source: 'checkout_sync' })[0]
    assert.equal(a.uuid, b.uuid)
    assert.equal(a.timestamp?.getTime(), b.timestamp?.getTime())
  })

  test('renewal also sends subscription_renewed', () => {
    const events = buildPurchaseEvents({
      userId: 'u', payment: { ...payment, billing_reason: 'subscription_cycle' },
      appPlanId: 'premium', interval: 'monthly', source: 'whop_webhook',
    })
    assert.deepEqual(events.map((e) => e.event), ['purchase_completed', 'subscription_renewed'])
    assert.equal(events[0].properties.is_renewal, true)
    assert.equal(events[1].properties.$set, undefined)
    assert.equal(events[1].properties.revenue, 9.99)
  })

  test('tolerates missing totals and timestamps', () => {
    const [e] = buildPurchaseEvents({
      userId: 'u',
      payment: { id: 'pay_x', total: null, subtotal: null, currency: null, paid_at: null, created_at: 'bad' },
      appPlanId: null, interval: null, source: 'whop_webhook',
    })
    assert.equal(e.properties.amount, null)
    assert.equal(e.properties.revenue, null)
    assert.equal(e.properties.currency, 'USD')
    assert.equal(e.timestamp, undefined)
  })
})

describe('buildMembershipEvents', () => {
  const base = {
    userId: 'u', webhookEventId: 'msg_1', appPlanId: 'premium' as const, whopPlanId: 'plan_LHuMredoSf6M1',
    membershipId: 'mem_1', status: 'active', cancelAtPeriodEnd: false, interval: 'monthly' as const,
    occurredAt: '2026-11-20T21:00:00.000Z',
  }
  test('activation keeps the existing event names', () => {
    const events = buildMembershipEvents({ ...base, type: 'membership.activated' })
    assert.deepEqual(events.map((e) => e.event), ['subscription_activated', 'subscription_started'])
  })
  test('deactivation adds subscription_canceled', () => {
    const events = buildMembershipEvents({ ...base, type: 'membership.deactivated', status: 'expired' })
    assert.deepEqual(events.map((e) => e.event), ['subscription_updated', 'subscription_canceled'])
  })
  test('cancel at period end on/off', () => {
    const on = buildMembershipEvents({ ...base, type: 'membership.cancel_at_period_end_changed', cancelAtPeriodEnd: true })
    const off = buildMembershipEvents({ ...base, type: 'membership.cancel_at_period_end_changed', cancelAtPeriodEnd: false })
    assert.equal(on[1].event, 'subscription_cancel_scheduled')
    assert.equal(off[1].event, 'subscription_cancel_reverted')
  })
  test('uuids are stable per webhook event', () => {
    const a = buildMembershipEvents({ ...base, type: 'membership.activated' })
    const b = buildMembershipEvents({ ...base, type: 'membership.activated' })
    assert.deepEqual(a.map((e) => e.uuid), b.map((e) => e.uuid))
    assert.notEqual(a[0].uuid, a[1].uuid)
  })
})

describe('resolvePurchaseIdentity', () => {
  test('uses payment metadata without a lookup', async () => {
    let called = false
    const id = await resolvePurchaseIdentity(
      { metadataUserId: 'u1', metadataPlanId: 'premium', configuredPlanId: null, membershipId: 'mem_1' },
      async () => { called = true; return null }
    )
    assert.deepEqual(id, { userId: 'u1', appPlanId: 'premium' })
    assert.equal(called, false)
  })
  test('falls back to the subscription row for renewals without metadata', async () => {
    const id = await resolvePurchaseIdentity(
      { metadataUserId: null, metadataPlanId: null, configuredPlanId: null, membershipId: 'mem_1' },
      async (m) => (m === 'mem_1' ? { user_id: 'u2', plan_id: 'premium' } : null)
    )
    assert.deepEqual(id, { userId: 'u2', appPlanId: 'premium' })
  })
  test('returns no user when nothing matches', async () => {
    const id = await resolvePurchaseIdentity(
      { metadataUserId: null, metadataPlanId: null, configuredPlanId: 'core', membershipId: null },
      async () => null
    )
    assert.deepEqual(id, { userId: null, appPlanId: 'core' })
  })
})

describe('sendServerEvents', () => {
  const event: ServerAnalyticsEvent = { distinctId: 'u', event: 'purchase_completed', properties: {}, uuid: 'x' }

  test('captures every event and flushes', async () => {
    const captured: string[] = []
    let flushed = 0
    const client: CaptureClient = {
      capture: (e) => { captured.push(e.event) },
      shutdown: async (ms) => { flushed = ms ?? -1 },
    }
    const ok = await sendServerEvents([event, { ...event, event: 'subscription_renewed' }], () => client, { logger: silent })
    assert.equal(ok, true)
    assert.deepEqual(captured, ['purchase_completed', 'subscription_renewed'])
    assert.equal(flushed, 3000)
  })

  test('never throws when the client, capture or flush fails', async () => {
    assert.equal(await sendServerEvents([event], () => { throw new Error('boom') }, { logger: silent }), false)
    let flushed = false
    assert.equal(await sendServerEvents([event], () => ({
      capture: () => { throw new Error('capture') },
      shutdown: async () => { flushed = true },
    }), { logger: silent }), true)
    assert.equal(flushed, true)
    assert.equal(await sendServerEvents([event], () => ({
      capture: () => {},
      shutdown: async () => { throw new Error('network') },
    }), { logger: silent }), false)
  })

  test('skips when no key is configured', async () => {
    assert.equal(await sendServerEvents([event], () => null, { logger: silent }), false)
  })
})

const stripeSession = {
  id: 'cs_live_abc',
  created: 1796830000,
  payment_status: 'paid',
  amount_total: 9900,
  currency: 'usd',
  invoice: 'in_first',
  subscription: 'sub_1',
  total_details: { amount_tax: 0 },
  metadata: { product: 'premium', plan_key: 'premium-yearly', billing_cycle: 'yearly', source: 'free_user_gate' },
}

describe('stripeMinorToMajor', () => {
  test('converts cents, zero-decimal and three-decimal currencies', () => {
    assert.equal(stripeMinorToMajor(999, 'usd'), 9.99)
    assert.equal(stripeMinorToMajor(9900, 'USD'), 99)
    assert.equal(stripeMinorToMajor(500, 'jpy'), 500)
    assert.equal(stripeMinorToMajor(1500, 'kwd'), 1.5)
    assert.equal(stripeMinorToMajor(null, 'usd'), null)
  })
})

describe('buildStripePurchaseEvents', () => {
  const input = { userId: 'user-1', session: stripeSession, appPlanId: 'premium' as const, interval: 'yearly' as const }

  test('first purchase matches the Whop purchase_completed shape with provider stripe', () => {
    const [event, ...rest] = buildStripePurchaseEvents(input)
    assert.equal(rest.length, 0)
    assert.equal(event.event, 'purchase_completed')
    assert.equal(event.distinctId, 'user-1')
    const p = event.properties
    assert.equal(p.provider, 'stripe')
    assert.equal(p.plan_id, 'premium')
    assert.equal(p.interval, 'yearly')
    assert.equal(p.amount, 99)
    assert.equal(p.revenue, 99)
    assert.equal(p.$revenue, 99)
    assert.equal(p.currency, 'USD')
    assert.equal(p.is_renewal, false)
    assert.equal(p.billing_reason, 'subscription_create')
    assert.equal(p.stripe_invoice_id, 'in_first')
    assert.equal(p.stripe_subscription_id, 'sub_1')
    assert.deepEqual(p.$set, {
      plan_tier: 'premium',
      billing_interval: 'yearly',
      subscription_status: 'active',
      is_paying_customer: true,
    })
    assert.equal(event.timestamp?.toISOString(), new Date(1796830000 * 1000).toISOString())
  })

  test('retries and async_payment_succeeded share one uuid and timestamp', () => {
    const [a] = buildStripePurchaseEvents(input)
    const [b] = buildStripePurchaseEvents({ ...input, session: { ...stripeSession } })
    assert.equal(a.uuid, b.uuid)
    assert.equal(a.timestamp?.getTime(), b.timestamp?.getTime())
  })

  test('an unpaid (async) checkout is not counted as a purchase yet', () => {
    assert.deepEqual(buildStripePurchaseEvents({ ...input, session: { ...stripeSession, payment_status: 'unpaid' } }), [])
  })

  test('tolerates missing metadata and totals', () => {
    const [event] = buildStripePurchaseEvents({
      userId: 'u',
      session: { id: 'cs_x', payment_status: 'paid' },
      appPlanId: null,
      interval: null,
    })
    assert.equal(event.properties.amount, null)
    assert.equal(event.properties.currency, 'USD')
    assert.equal(event.timestamp, undefined)
  })
})

describe('buildStripeActivationEvents', () => {
  test('keeps the existing activation names, with a stable uuid per session', () => {
    const args = {
      userId: 'user-1',
      session: stripeSession,
      appPlanId: 'premium' as const,
      interval: 'yearly' as const,
      status: 'active',
      stripeSubscriptionId: 'sub_1',
    }
    const events = buildStripeActivationEvents(args)
    assert.deepEqual(events.map((e) => e.event), ['subscription_activated', 'subscription_started'])
    assert.ok(events.every((e) => e.properties.provider === 'stripe' && e.distinctId === 'user-1'))
    assert.notEqual(events[0].uuid, events[1].uuid)
    assert.equal(events[0].uuid, buildStripeActivationEvents(args)[0].uuid)
  })
})

describe('buildStripeRenewalEvents', () => {
  const invoice = {
    id: 'in_renewal',
    billing_reason: 'subscription_cycle',
    amount_paid: 999,
    currency: 'usd',
    status_transitions: { paid_at: 1799430000 },
  }
  const input = { userId: 'user-1', invoice, appPlanId: 'core' as const, interval: 'monthly' as const, stripeSubscriptionId: 'sub_1' }

  test('a renewal sends purchase_completed with is_renewal plus subscription_renewed', () => {
    const events = buildStripeRenewalEvents(input)
    assert.deepEqual(events.map((e) => e.event), ['purchase_completed', 'subscription_renewed'])
    assert.equal(events[0].properties.is_renewal, true)
    assert.equal(events[0].properties.amount, 9.99)
    assert.equal(events[0].properties.provider, 'stripe')
    assert.equal(events[1].properties.$set, undefined)
  })

  test('the first invoice and plan changes cannot double count as a new purchase', () => {
    for (const billing_reason of ['subscription_create', 'subscription_update', 'manual', null]) {
      assert.deepEqual(buildStripeRenewalEvents({ ...input, invoice: { ...invoice, billing_reason } }), [])
    }
  })

  test('zero-value renewals are ignored and redelivery keeps the uuid', () => {
    assert.deepEqual(buildStripeRenewalEvents({ ...input, invoice: { ...invoice, amount_paid: 0 } }), [])
    assert.equal(buildStripeRenewalEvents(input)[0].uuid, buildStripeRenewalEvents(input)[0].uuid)
  })

  test('the renewal uuid differs from the checkout purchase uuid', () => {
    const [first] = buildStripePurchaseEvents({ userId: 'user-1', session: stripeSession, appPlanId: 'premium', interval: 'yearly' })
    assert.notEqual(first.uuid, buildStripeRenewalEvents(input)[0].uuid)
  })
})

describe('buildStripeLifecycleEvent', () => {
  const base = { userId: 'user-1', stripeSubscriptionId: 'sub_1', stripeEventId: 'evt_1', appPlanId: 'core' as const }

  test('cancellation keeps the subscription_canceled name and marks the person as not paying', () => {
    const event = buildStripeLifecycleEvent({ ...base, kind: 'canceled' })
    assert.equal(event.event, 'subscription_canceled')
    assert.equal(event.properties.provider, 'stripe')
    assert.deepEqual(event.properties.$set, { subscription_status: 'canceled', is_paying_customer: false })
    // Seeded by subscription id: a second delete event cannot double count.
    assert.equal(event.uuid, buildStripeLifecycleEvent({ ...base, stripeEventId: 'evt_2', kind: 'canceled' }).uuid)
  })

  test('cancel scheduled / reverted use Whop event names and per-event uuids', () => {
    const scheduled = buildStripeLifecycleEvent({ ...base, kind: 'cancel_scheduled' })
    const reverted = buildStripeLifecycleEvent({ ...base, kind: 'cancel_reverted' })
    assert.equal(scheduled.event, 'subscription_cancel_scheduled')
    assert.equal(reverted.event, 'subscription_cancel_reverted')
    assert.notEqual(scheduled.uuid, reverted.uuid)
  })

  test('payment failure carries the invoice and is not a purchase', () => {
    const event = buildStripeLifecycleEvent({
      ...base,
      kind: 'payment_failed',
      invoice: { id: 'in_2', billing_reason: 'subscription_cycle', amount_due: 999, currency: 'usd', attempt_count: 2 },
    })
    assert.equal(event.event, 'invoice_payment_failed')
    assert.equal(event.properties.amount_due, 9.99)
    assert.equal(event.properties.attempt_count, 2)
    assert.equal(event.properties.revenue, undefined)
  })
})
