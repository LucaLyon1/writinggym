import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type Stripe from 'stripe'
import {
  buildWhopPurchaseEvent,
  conversionFromCheckoutSession,
  sendWhopPurchaseEvent,
  type WhopPurchaseInput,
} from './whop-conversions.ts'

const accountId = 'biz_test123'

function session(overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
  return {
    id: 'cs_test_abc',
    object: 'checkout.session',
    mode: 'subscription',
    amount_total: 7900,
    currency: 'usd',
    created: 1_796_800_000,
    client_reference_id: 'user-uuid',
    customer_details: { email: 'writer@example.com' },
    customer_email: null,
    metadata: { product: 'premium', user_id: 'user-uuid', whop_wuid: 'wuid_k3j9x2m1p8q' },
    ...overrides,
  } as unknown as Stripe.Checkout.Session
}

describe('buildWhopPurchaseEvent', () => {
  test('maps a Stripe sale to the documented Events API shape', () => {
    const payload = buildWhopPurchaseEvent(
      {
        eventId: 'cs_test_abc',
        value: 79,
        currency: 'USD',
        whopVisitorId: 'wuid_k3j9x2m1p8q',
        email: 'writer@example.com',
        externalUserId: 'user-uuid',
        url: 'https://app.proselab.io/pricing?utm_source=meta',
        occurredAt: '2026-12-01T10:00:00.000Z',
      },
      accountId
    )

    assert.equal(payload.account_id, accountId)
    assert.equal(payload.event_name, 'purchase')
    // The session id is the dedupe key: Whop counts (event_name, event_id) once.
    assert.equal(payload.event_id, 'cs_test_abc')
    assert.equal(payload.value, 79)
    // Whop's currency enum is lowercase.
    assert.equal(payload.currency, 'usd')
    assert.equal(payload.url, 'https://app.proselab.io/pricing?utm_source=meta')
    assert.equal(payload.action_source, 'website')
    assert.deepEqual(payload.user, {
      anonymous_id: 'wuid_k3j9x2m1p8q',
      email: 'writer@example.com',
      external_id: 'user-uuid',
    })
  })

  test('drops empty fields instead of sending nulls', () => {
    const payload = buildWhopPurchaseEvent({ eventId: 'cs_test_abc' }, accountId)
    // action_source is always set; everything optional must be absent, not null.
    assert.deepEqual(Object.keys(payload).sort(), [
      'account_id',
      'action_source',
      'event_id',
      'event_name',
    ])
    assert.equal('user' in payload, false)
    assert.equal('value' in payload, false)
    assert.equal('url' in payload, false)
  })

  test('still reports a sale with no visitor id (email + external id only)', () => {
    const payload = buildWhopPurchaseEvent(
      { eventId: 'cs_test_abc', value: 9.99, whopVisitorId: null, email: 'a@b.co' },
      accountId
    )
    assert.deepEqual(payload.user, { email: 'a@b.co' })
  })
})

describe('conversionFromCheckoutSession', () => {
  test('converts cents to major units and pulls the visitor id out of metadata', () => {
    const conversion = conversionFromCheckoutSession(session())
    assert.ok(conversion)
    assert.equal(conversion.eventId, 'cs_test_abc')
    assert.equal(conversion.value, 79)
    assert.equal(conversion.currency, 'usd')
    assert.equal(conversion.whopVisitorId, 'wuid_k3j9x2m1p8q')
    assert.equal(conversion.email, 'writer@example.com')
    assert.equal(conversion.externalUserId, 'user-uuid')
    assert.deepEqual(conversion.occurredAt, new Date(1_796_800_000 * 1000))
  })

  test('ignores non-subscription sessions', () => {
    assert.equal(conversionFromCheckoutSession(session({ mode: 'payment' })), null)
  })

  test('returns null when Stripe did not report an amount', () => {
    assert.equal(conversionFromCheckoutSession(session({ amount_total: null })), null)
  })

  test('tolerates a session with no metadata at all', () => {
    const conversion = conversionFromCheckoutSession(
      session({ metadata: null, client_reference_id: null, customer_details: null })
    )
    assert.ok(conversion)
    assert.equal(conversion.whopVisitorId, null)
    assert.equal(conversion.email, null)
    assert.equal(conversion.url, null)
  })
})

describe('sendWhopPurchaseEvent', () => {
  const input: WhopPurchaseInput = {
    eventId: 'cs_test_abc',
    value: 79,
    currency: 'usd',
    whopVisitorId: 'wuid_k3j9x2m1p8q',
    email: 'writer@example.com',
    externalUserId: 'user-uuid',
    url: 'https://app.proselab.io/pricing',
  }

  test('skips without throwing when Whop events are not configured', async () => {
    const previousKey = process.env.WHOP_API_KEY
    const previousAccount = process.env.WHOP_ACCOUNT_ID
    delete process.env.WHOP_API_KEY
    delete process.env.WHOP_ACCOUNT_ID
    let called = false
    const result = await sendWhopPurchaseEvent(input, {
      fetchImpl: async () => {
        called = true
        return new Response('{}', { status: 200 })
      },
    })
    if (previousKey !== undefined) process.env.WHOP_API_KEY = previousKey
    if (previousAccount !== undefined) process.env.WHOP_ACCOUNT_ID = previousAccount

    assert.deepEqual(result, { status: 'skipped', reason: 'whop_events_not_configured' })
    assert.equal(called, false)
  })

  test('posts the event with bearer auth and an idempotency key', async () => {
    let seen: { url: string; init: RequestInit } | null = null
    const result = await sendWhopPurchaseEvent(input, {
      apiKey: 'test_key',
      accountId,
      endpoint: 'https://example.test/events',
      fetchImpl: async (url, init) => {
        seen = { url: String(url), init: init as RequestInit }
        return new Response('{"id":"evnt_1"}', { status: 200 })
      },
    })

    assert.deepEqual(result, { status: 'sent', statusCode: 200 })
    assert.ok(seen)
    const { url, init } = seen as { url: string; init: RequestInit }
    assert.equal(url, 'https://example.test/events')
    assert.equal(init.method, 'POST')
    const headers = init.headers as Record<string, string>
    assert.equal(headers.Authorization, 'Bearer test_key')
    assert.equal(headers['Idempotency-Key'], 'cs_test_abc')
    const body = JSON.parse(String(init.body))
    assert.equal(body.event_name, 'purchase')
    assert.equal(body.user.anonymous_id, 'wuid_k3j9x2m1p8q')
  })

  test('treats a 409 as an already-recorded duplicate, not a failure', async () => {
    const result = await sendWhopPurchaseEvent(input, {
      apiKey: 'test_key',
      accountId,
      fetchImpl: async () => new Response('{"detail":"conflict"}', { status: 409 }),
    })
    assert.deepEqual(result, { status: 'skipped', reason: 'duplicate', statusCode: 409 })
  })

  test('reports a failed status instead of throwing', async () => {
    const result = await sendWhopPurchaseEvent(input, {
      apiKey: 'test_key',
      accountId,
      fetchImpl: async () => new Response('nope', { status: 500 }),
    })
    assert.deepEqual(result, { status: 'failed', reason: 'http_500', statusCode: 500 })
  })

  test('swallows network errors', async () => {
    const result = await sendWhopPurchaseEvent(input, {
      apiKey: 'test_key',
      accountId,
      fetchImpl: async () => {
        throw new Error('ECONNRESET')
      },
    })
    assert.deepEqual(result, { status: 'failed', reason: 'ECONNRESET' })
  })
})
