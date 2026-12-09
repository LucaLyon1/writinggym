export type BillingPlanKey =
  | 'core-monthly'
  | 'core-yearly'
  | 'premium-monthly'
  | 'premium-yearly'

export interface BillingPlanConfig {
  key: BillingPlanKey
  appPlanId: 'core' | 'premium'
  billingCycle: 'monthly' | 'yearly'
  label: string
  whopPlanId: string
  /** Stripe price lookup key (scripts/stripe-ensure-prices.mts creates these). */
  stripeLookupKey: string
  /** List price charged per billing period on Whop (USD), for pixel values. */
  priceUsd: number
}

export const BILLING_PLANS: Record<BillingPlanKey, BillingPlanConfig> = {
  'core-monthly': {
    key: 'core-monthly',
    appPlanId: 'core',
    billingCycle: 'monthly',
    label: 'ProseLab Core — Monthly',
    whopPlanId: 'plan_8DqqLDO3hxKAh',
    stripeLookupKey: 'core_monthly',
    priceUsd: 9.99,
  },
  'core-yearly': {
    key: 'core-yearly',
    appPlanId: 'core',
    billingCycle: 'yearly',
    label: 'ProseLab Core — Yearly',
    whopPlanId: 'plan_1E7RwuJBhlZBZ',
    stripeLookupKey: 'core_yearly',
    priceUsd: 99,
  },
  'premium-monthly': {
    key: 'premium-monthly',
    appPlanId: 'premium',
    billingCycle: 'monthly',
    label: 'ProseLab Premium — Monthly',
    whopPlanId: 'plan_LHuMredoSf6M1',
    stripeLookupKey: 'premium_monthly',
    priceUsd: 9.99,
  },
  'premium-yearly': {
    key: 'premium-yearly',
    appPlanId: 'premium',
    billingCycle: 'yearly',
    label: 'ProseLab Premium — Yearly',
    whopPlanId: 'plan_6J4pmbiBtZAD0',
    stripeLookupKey: 'premium_yearly',
    priceUsd: 99,
  },
}

export type CheckoutProvider = 'stripe' | 'whop'

/**
 * Which checkout new purchases go through. Stripe by default; set
 * NEXT_PUBLIC_BILLING_PROVIDER=whop to fall back to the Whop checkout (e.g. if
 * Stripe is down). Existing subscribers keep renewing on whichever provider
 * they bought through either way.
 */
export function getCheckoutProvider(
  value: string | undefined = process.env.NEXT_PUBLIC_BILLING_PROVIDER
): CheckoutProvider {
  return value?.trim().toLowerCase() === 'whop' ? 'whop' : 'stripe'
}

export function isBillingPlanKey(value: unknown): value is BillingPlanKey {
  return typeof value === 'string' && value in BILLING_PLANS
}

export function getBillingPlanByWhopId(whopPlanId: string): BillingPlanConfig | null {
  return Object.values(BILLING_PLANS).find((plan) => plan.whopPlanId === whopPlanId) ?? null
}

export function isConfiguredBillingPlan(plan: BillingPlanConfig): boolean {
  return !plan.whopPlanId.includes('PENDING')
}
