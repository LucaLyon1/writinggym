/**
 * Server-side billing analytics for PostHog, kept free of Next.js, Supabase
 * and `@/` imports so it can be unit tested with `node --test`.
 *
 * Every event gets a deterministic `uuid` and a provider `timestamp`. PostHog
 * de-duplicates events that share uuid, distinct id, event name and timestamp,
 * so a Whop webhook retry, or the webhook and the checkout receipt sync both
 * reporting the same payment, records one purchase rather than two.
 */
import { createHash } from 'node:crypto'

export type AppPlanId = 'core' | 'premium'
export type BillingInterval = 'monthly' | 'yearly'

export interface ServerAnalyticsEvent {
  distinctId: string
  event: string
  properties: Record<string, unknown>
  uuid: string
  timestamp?: Date
}

/** The subset of a Whop payment the purchase events read. */
export interface PurchasePaymentLike {
  id: string
  total?: number | null
  usd_total?: number | null
  subtotal?: number | null
  currency?: string | null
  billing_reason?: string | null
  paid_at?: string | null
  created_at?: string | null
  membership?: { id: string } | null
  plan?: { id: string } | null
  promo_code?: { id: string; code?: string | null } | null
}

/** Stable RFC 4122-shaped UUID derived from a seed (so retries map to one event). */
export function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32).split('')
  hex[12] = '5' // version nibble
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16) // variant bits
  const s = hex.join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
}

function toDate(value: string | null | undefined): Date | undefined {
  if (!value) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100
}

export function isRenewalPayment(billingReason: string | null | undefined): boolean {
  return billingReason === 'subscription_cycle'
}

/**
 * `purchase_completed` for every successful Whop payment (first purchase and
 * renewals), plus `subscription_renewed` for renewals. Amounts are in major
 * currency units, as Whop reports them. `revenue`/`$revenue` carry the amount
 * so PostHog revenue analytics and insights can sum it directly.
 */
export function buildPurchaseEvents(input: {
  userId: string
  payment: PurchasePaymentLike
  appPlanId: AppPlanId | null
  interval: BillingInterval | null
  source: 'whop_webhook' | 'checkout_sync'
}): ServerAnalyticsEvent[] {
  const { userId, payment, appPlanId, interval, source } = input
  const amount =
    typeof payment.total === 'number' ? payment.total
    : typeof payment.subtotal === 'number' ? payment.subtotal
    : null
  const currency = (payment.currency ?? 'usd').toUpperCase()
  const isRenewal = isRenewalPayment(payment.billing_reason)
  const timestamp = toDate(payment.paid_at) ?? toDate(payment.created_at)

  const properties: Record<string, unknown> = {
    provider: 'whop',
    source,
    plan_id: appPlanId,
    whop_plan_id: payment.plan?.id ?? null,
    whop_payment_id: payment.id,
    whop_membership_id: payment.membership?.id ?? null,
    interval,
    billing_reason: payment.billing_reason ?? null,
    is_renewal: isRenewal,
    promo_code_id: payment.promo_code?.id ?? null,
    promo_code: payment.promo_code?.code ?? null,
    amount: amount === null ? null : roundMoney(amount),
    currency,
    revenue: amount === null ? null : roundMoney(amount),
    $revenue: amount === null ? null : roundMoney(amount),
    amount_usd: typeof payment.usd_total === 'number' ? roundMoney(payment.usd_total) : null,
    $set: {
      ...(appPlanId ? { plan_tier: appPlanId } : {}),
      ...(interval ? { billing_interval: interval } : {}),
      subscription_status: 'active',
      is_paying_customer: true,
    },
  }

  const events: ServerAnalyticsEvent[] = [
    {
      distinctId: userId,
      event: 'purchase_completed',
      properties,
      uuid: deterministicUuid(`purchase_completed:${payment.id}`),
      timestamp,
    },
  ]
  if (isRenewal) {
    const renewalProperties = { ...properties }
    delete renewalProperties.$set
    events.push({
      distinctId: userId,
      event: 'subscription_renewed',
      properties: renewalProperties,
      uuid: deterministicUuid(`subscription_renewed:${payment.id}`),
      timestamp,
    })
  }
  return events
}

export interface MembershipChangeInput {
  userId: string
  webhookEventId: string
  type: 'membership.activated' | 'membership.deactivated' | 'membership.cancel_at_period_end_changed'
  appPlanId: AppPlanId
  whopPlanId: string
  membershipId: string
  status: string
  cancelAtPeriodEnd: boolean
  interval: BillingInterval | null
  occurredAt?: string | null
}

/**
 * Lifecycle events from Whop membership webhooks. Keeps the existing
 * `subscription_activated`/`subscription_started`/`subscription_updated`
 * names so current insights carry on working, and adds explicit
 * cancellation events.
 */
export function buildMembershipEvents(input: MembershipChangeInput): ServerAnalyticsEvent[] {
  const properties: Record<string, unknown> = {
    provider: 'whop',
    plan_id: input.appPlanId,
    whop_plan_id: input.whopPlanId,
    whop_membership_id: input.membershipId,
    status: input.status,
    cancel_at_period_end: input.cancelAtPeriodEnd,
    interval: input.interval,
  }
  const timestamp = toDate(input.occurredAt)
  const make = (event: string, extra: Record<string, unknown> = {}): ServerAnalyticsEvent => ({
    distinctId: input.userId,
    event,
    properties: { ...properties, ...extra },
    uuid: deterministicUuid(`${event}:${input.webhookEventId}`),
    timestamp,
  })

  if (input.type === 'membership.activated') {
    return [make('subscription_activated'), make('subscription_started')]
  }
  const events = [make('subscription_updated')]
  if (input.type === 'membership.deactivated') {
    events.push(make('subscription_canceled', {
      reason: 'deactivated',
      $set: { subscription_status: input.status, is_paying_customer: false },
    }))
  } else if (input.cancelAtPeriodEnd) {
    events.push(make('subscription_cancel_scheduled', { $set: { subscription_status: 'canceling' } }))
  } else {
    events.push(make('subscription_cancel_reverted', { $set: { subscription_status: input.status } }))
  }
  return events
}

/* ------------------------------------------------------------------ */
/* Stripe                                                               */
/* ------------------------------------------------------------------ */

/** Currencies whose Stripe amounts are not in hundredths. */
const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
])
const THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND'])

/** Stripe reports minor units (cents); PostHog events use major units, like the Whop events. */
export function stripeMinorToMajor(amount: number | null | undefined, currency: string | null | undefined): number | null {
  if (typeof amount !== 'number' || Number.isNaN(amount)) return null
  const code = (currency ?? 'usd').toUpperCase()
  const divisor = ZERO_DECIMAL_CURRENCIES.has(code) ? 1 : THREE_DECIMAL_CURRENCIES.has(code) ? 1000 : 100
  return roundMoney(amount / divisor)
}

function stripeTimestamp(unixSeconds: number | null | undefined): Date | undefined {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds) || unixSeconds <= 0) return undefined
  return new Date(unixSeconds * 1000)
}

export function asAppPlan(value: string | null | undefined): AppPlanId | null {
  return value === 'core' || value === 'premium' ? value : null
}

export function asBillingInterval(value: string | null | undefined): BillingInterval | null {
  return value === 'monthly' || value === 'yearly' ? value : null
}

/** The subset of a Stripe Checkout Session the purchase events read. */
export interface StripeCheckoutSessionLike {
  id: string
  created?: number | null
  payment_status?: string | null
  amount_total?: number | null
  amount_subtotal?: number | null
  currency?: string | null
  invoice?: string | { id?: string } | null
  subscription?: string | { id?: string } | null
  total_details?: { amount_tax?: number | null } | null
  metadata?: Record<string, string> | null
}

/** A checkout is paid once Stripe has the money (async methods report `unpaid` first). */
export function isStripeCheckoutPaid(paymentStatus: string | null | undefined): boolean {
  return paymentStatus === 'paid' || paymentStatus === 'no_payment_required'
}

function idOf(value: string | { id?: string } | null | undefined): string | null {
  if (!value) return null
  return typeof value === 'string' ? value : value.id ?? null
}

/**
 * First purchase through Stripe Checkout. Same event name and property names
 * as the Whop `purchase_completed` (plan_id, interval, amount, currency,
 * revenue, provider, is_renewal) so existing insights keep working, with
 * `provider: 'stripe'`. Returns nothing until the session is paid, so an async
 * payment that later fails is never counted. The uuid is seeded by the session
 * id and the timestamp is the session's creation time, so webhook retries and
 * `async_payment_succeeded` after `completed` record one purchase.
 */
export function buildStripePurchaseEvents(input: {
  userId: string
  session: StripeCheckoutSessionLike
  appPlanId: AppPlanId | null
  interval: BillingInterval | null
}): ServerAnalyticsEvent[] {
  const { userId, session, appPlanId, interval } = input
  if (!isStripeCheckoutPaid(session.payment_status)) return []

  const currency = (session.currency ?? 'usd').toUpperCase()
  const amount = stripeMinorToMajor(session.amount_total, currency)
  const timestamp = stripeTimestamp(session.created)

  const properties: Record<string, unknown> = {
    provider: 'stripe',
    source: 'stripe_webhook',
    checkout_source: session.metadata?.source ?? null,
    plan_id: appPlanId,
    plan_key: session.metadata?.plan_key ?? null,
    stripe_session_id: session.id,
    stripe_invoice_id: idOf(session.invoice),
    stripe_subscription_id: idOf(session.subscription),
    interval,
    billing_reason: 'subscription_create',
    is_renewal: false,
    amount,
    currency,
    revenue: amount,
    $revenue: amount,
    amount_usd: currency === 'USD' ? amount : null,
    tax_amount: stripeMinorToMajor(session.total_details?.amount_tax, currency),
    $set: {
      ...(appPlanId ? { plan_tier: appPlanId } : {}),
      ...(interval ? { billing_interval: interval } : {}),
      subscription_status: 'active',
      is_paying_customer: true,
    },
  }

  return [{
    distinctId: userId,
    event: 'purchase_completed',
    properties,
    uuid: deterministicUuid(`purchase_completed:${session.id}`),
    timestamp,
  }]
}

/**
 * Lifecycle events for a new Stripe subscription. Keeps the names the saved
 * insights use (`subscription_activated`, `subscription_started`). Uuids are
 * seeded by the checkout session so the two checkout webhooks dedupe.
 */
export function buildStripeActivationEvents(input: {
  userId: string
  session: StripeCheckoutSessionLike
  appPlanId: AppPlanId | null
  interval: BillingInterval | null
  status: string
  stripeSubscriptionId: string
}): ServerAnalyticsEvent[] {
  const properties: Record<string, unknown> = {
    provider: 'stripe',
    plan_id: input.appPlanId,
    product: input.appPlanId,
    interval: input.interval,
    status: input.status,
    stripe_subscription_id: input.stripeSubscriptionId,
    stripe_session_id: input.session.id,
  }
  const timestamp = stripeTimestamp(input.session.created)
  const make = (event: string): ServerAnalyticsEvent => ({
    distinctId: input.userId,
    event,
    properties: { ...properties },
    uuid: deterministicUuid(`${event}:${input.session.id}`),
    timestamp,
  })
  return [make('subscription_activated'), make('subscription_started')]
}

/** The subset of a Stripe Invoice the renewal and failure events read. */
export interface StripeInvoiceLike {
  id?: string
  billing_reason?: string | null
  amount_paid?: number | null
  amount_due?: number | null
  currency?: string | null
  attempt_count?: number | null
  created?: number | null
  status_transitions?: { paid_at?: number | null } | null
}

/**
 * A paid renewal (`billing_reason: subscription_cycle`). The first invoice of
 * a subscription is `subscription_create` and is already counted from the
 * checkout session, plan-change invoices are `subscription_update`, so neither
 * can count as a second new purchase. Renewals send `purchase_completed` with
 * `is_renewal: true` (the Whop convention) plus `subscription_renewed`.
 * Zero-value invoices are ignored. Uuids are seeded by the invoice id.
 */
export function buildStripeRenewalEvents(input: {
  userId: string
  invoice: StripeInvoiceLike
  appPlanId: AppPlanId | null
  interval: BillingInterval | null
  stripeSubscriptionId: string
}): ServerAnalyticsEvent[] {
  const { userId, invoice, appPlanId, interval } = input
  if (!invoice.id || !isRenewalPayment(invoice.billing_reason)) return []
  if (typeof invoice.amount_paid !== 'number' || invoice.amount_paid <= 0) return []

  const currency = (invoice.currency ?? 'usd').toUpperCase()
  const amount = stripeMinorToMajor(invoice.amount_paid, currency)
  const timestamp = stripeTimestamp(invoice.status_transitions?.paid_at) ?? stripeTimestamp(invoice.created)

  const properties: Record<string, unknown> = {
    provider: 'stripe',
    source: 'stripe_webhook',
    plan_id: appPlanId,
    stripe_invoice_id: invoice.id,
    stripe_subscription_id: input.stripeSubscriptionId,
    interval,
    billing_reason: invoice.billing_reason ?? null,
    is_renewal: true,
    amount,
    currency,
    revenue: amount,
    $revenue: amount,
    amount_usd: currency === 'USD' ? amount : null,
  }
  const purchaseProperties = {
    ...properties,
    $set: {
      ...(appPlanId ? { plan_tier: appPlanId } : {}),
      ...(interval ? { billing_interval: interval } : {}),
      subscription_status: 'active',
      is_paying_customer: true,
    },
  }
  return [
    {
      distinctId: userId,
      event: 'purchase_completed',
      properties: purchaseProperties,
      uuid: deterministicUuid(`purchase_completed:${invoice.id}`),
      timestamp,
    },
    {
      distinctId: userId,
      event: 'subscription_renewed',
      properties,
      uuid: deterministicUuid(`subscription_renewed:${invoice.id}`),
      timestamp,
    },
  ]
}

/**
 * Lifecycle events from Stripe subscription and invoice webhooks other than
 * the purchase itself. Uuids are seeded by the Stripe event id (or, for
 * cancellation, the subscription id) so redelivery cannot double count.
 */
export function buildStripeLifecycleEvent(input: {
  kind: 'canceled' | 'cancel_scheduled' | 'cancel_reverted' | 'payment_failed'
  userId: string
  stripeSubscriptionId: string
  stripeEventId: string
  appPlanId?: AppPlanId | null
  invoice?: StripeInvoiceLike
  occurredAt?: number | null
}): ServerAnalyticsEvent {
  const base: Record<string, unknown> = {
    provider: 'stripe',
    plan_id: input.appPlanId ?? null,
    stripe_subscription_id: input.stripeSubscriptionId,
  }
  const timestamp = stripeTimestamp(input.occurredAt)
  switch (input.kind) {
    case 'canceled':
      return {
        distinctId: input.userId,
        event: 'subscription_canceled',
        properties: { ...base, reason: 'deleted', $set: { subscription_status: 'canceled', is_paying_customer: false } },
        uuid: deterministicUuid(`subscription_canceled:${input.stripeSubscriptionId}`),
        timestamp,
      }
    case 'cancel_scheduled':
      return {
        distinctId: input.userId,
        event: 'subscription_cancel_scheduled',
        properties: { ...base, $set: { subscription_status: 'canceling' } },
        uuid: deterministicUuid(`subscription_cancel_scheduled:${input.stripeEventId}`),
        timestamp,
      }
    case 'cancel_reverted':
      return {
        distinctId: input.userId,
        event: 'subscription_cancel_reverted',
        properties: { ...base, $set: { subscription_status: 'active' } },
        uuid: deterministicUuid(`subscription_cancel_reverted:${input.stripeEventId}`),
        timestamp,
      }
    case 'payment_failed': {
      const currency = (input.invoice?.currency ?? 'usd').toUpperCase()
      return {
        distinctId: input.userId,
        event: 'invoice_payment_failed',
        properties: {
          ...base,
          stripe_invoice_id: input.invoice?.id ?? null,
          billing_reason: input.invoice?.billing_reason ?? null,
          attempt_count: input.invoice?.attempt_count ?? null,
          amount_due: stripeMinorToMajor(input.invoice?.amount_due, currency),
          currency,
          $set: { subscription_status: 'past_due' },
        },
        uuid: deterministicUuid(`invoice_payment_failed:${input.stripeEventId}`),
        timestamp,
      }
    }
  }
}

export interface CaptureClient {
  capture(event: ServerAnalyticsEvent): void
  shutdown(timeoutMs?: number): Promise<void>
}

/**
 * Send events and flush before the serverless function returns. Never throws:
 * analytics must not fail a billing webhook or the checkout sync.
 */
export async function sendServerEvents(
  events: ServerAnalyticsEvent[],
  createClient: () => CaptureClient | null,
  options: { shutdownTimeoutMs?: number; logger?: Pick<Console, 'error' | 'warn'> } = {}
): Promise<boolean> {
  if (events.length === 0) return true
  const logger = options.logger ?? console
  let client: CaptureClient | null = null
  try {
    client = createClient()
    if (!client) {
      logger.warn('[posthog] Server key is not configured; skipping', events.map((e) => e.event))
      return false
    }
    for (const event of events) client.capture(event)
  } catch (error) {
    logger.error('[posthog] Failed to capture server events:', error)
  }
  if (!client) return false
  try {
    await client.shutdown(options.shutdownTimeoutMs ?? 3000)
    return true
  } catch (error) {
    logger.error('[posthog] Failed to flush server events:', error)
    return false
  }
}

export interface PurchaseIdentity {
  userId: string | null
  appPlanId: AppPlanId | null
}

/**
 * Work out who paid. The first checkout carries `supabase_user_id` in the
 * payment metadata; Whop renewals may not, so fall back to our own
 * subscription row for the membership.
 */
export async function resolvePurchaseIdentity(
  input: {
    metadataUserId: string | null
    metadataPlanId: string | null
    configuredPlanId: AppPlanId | null
    membershipId: string | null
  },
  lookupByMembership: (membershipId: string) => Promise<{ user_id: string; plan_id: string } | null>
): Promise<PurchaseIdentity> {
  const asPlan = (value: string | null | undefined): AppPlanId | null =>
    value === 'core' || value === 'premium' ? value : null

  let userId = input.metadataUserId
  let appPlanId = asPlan(input.metadataPlanId) ?? input.configuredPlanId

  if ((!userId || !appPlanId) && input.membershipId) {
    const row = await lookupByMembership(input.membershipId)
    if (row) {
      userId = userId ?? row.user_id
      appPlanId = appPlanId ?? asPlan(row.plan_id)
    }
  }
  return { userId, appPlanId }
}
