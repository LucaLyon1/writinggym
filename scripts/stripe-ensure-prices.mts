/**
 * Make sure Stripe has a recurring price for every in-app plan, keyed by the
 * `stripeLookupKey` in lib/billing-plans.ts (what /api/stripe/checkout looks up).
 *
 *   npm run stripe:prices            # read-only plan
 *   npm run stripe:prices -- --apply # create anything missing
 *
 * Idempotent: existing lookup keys are left alone, products are reused by
 * metadata.app_plan_id. Runs against whichever STRIPE_SECRET_KEY is loaded
 * (test vs live is printed first).
 *
 * Checkout uses Stripe managed payments, which rejects products without a tax
 * code, so products get STRIPE_PRODUCT_TAX_CODE (default txcd_10103000, SaaS
 * for personal use, as on the original ProseLab Core product).
 */

import nextEnv from '@next/env'
import Stripe from 'stripe'
import { BILLING_PLANS } from '../lib/billing-plans.ts'

nextEnv.loadEnvConfig(process.cwd())

const apply = process.argv.includes('--apply')
const key = process.env.STRIPE_SECRET_KEY
if (!key) {
  console.error('STRIPE_SECRET_KEY is not set.')
  process.exit(1)
}

const stripe = new Stripe(key)
const mode = key.startsWith('sk_live') || key.startsWith('rk_live') ? 'LIVE' : 'test'
console.log(`Stripe ${mode} mode — ${apply ? 'applying' : 'dry run (pass --apply to create)'}\n`)

const TAX_CODE = process.env.STRIPE_PRODUCT_TAX_CODE ?? 'txcd_10103000'
const PRODUCT_NAMES: Record<string, string> = { core: 'ProseLab Core', premium: 'ProseLab Premium' }
const productCache = new Map<string, string>()

async function findOrCreateProduct(appPlanId: string): Promise<string | null> {
  if (productCache.has(appPlanId)) return productCache.get(appPlanId)!
  const found = await stripe.products.search({
    query: `metadata['app_plan_id']:'${appPlanId}' AND active:'true'`,
    limit: 1,
  })
  let id = found.data[0]?.id ?? null
  if (!id && apply) {
    const product = await stripe.products.create({
      name: PRODUCT_NAMES[appPlanId] ?? `ProseLab ${appPlanId}`,
      tax_code: TAX_CODE,
      metadata: { app_plan_id: appPlanId },
    })
    id = product.id
    console.log(`  created product ${product.name} (${id})`)
  }
  if (id) productCache.set(appPlanId, id)
  return id
}

let missing = 0
for (const plan of Object.values(BILLING_PLANS)) {
  const existing = await stripe.prices.list({
    lookup_keys: [plan.stripeLookupKey],
    expand: ['data.product'],
    limit: 1,
  })
  const price = existing.data[0]
  const cents = Math.round(plan.priceUsd * 100)
  const interval = plan.billingCycle === 'monthly' ? 'month' : 'year'

  if (price) {
    const drift = price.unit_amount !== cents || price.recurring?.interval !== interval
    console.log(
      `${drift ? '⚠' : '✓'} ${plan.stripeLookupKey}: ${price.id} ${price.unit_amount} ${price.currency}/${price.recurring?.interval}` +
        (drift ? `  (expected ${cents} usd/${interval})` : '') +
        (price.active ? '' : '  [inactive]')
    )
    const product = price.product as Stripe.Product
    if (!product.tax_code) {
      console.log(`  ⚠ product ${product.name} (${product.id}) has no tax code; managed payments will reject it`)
      if (apply) {
        await stripe.products.update(product.id, { tax_code: TAX_CODE })
        console.log(`  set tax code ${TAX_CODE}`)
      }
    }
    continue
  }

  missing++
  console.log(`✗ ${plan.stripeLookupKey}: missing — ${cents} usd/${interval} on ${PRODUCT_NAMES[plan.appPlanId]}`)
  if (!apply) continue

  const product = await findOrCreateProduct(plan.appPlanId)
  const created = await stripe.prices.create({
    product: product!,
    currency: 'usd',
    unit_amount: cents,
    recurring: { interval },
    lookup_key: plan.stripeLookupKey,
    nickname: plan.label,
    metadata: { app_plan_id: plan.appPlanId, plan_key: plan.key },
  })
  console.log(`  created ${created.id}`)
}

if (!apply && missing) console.log(`\n${missing} price(s) missing. Re-run with --apply to create them.`)
