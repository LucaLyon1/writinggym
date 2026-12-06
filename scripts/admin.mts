/**
 * ProseLab account admin: look people up, link Whop identities, comp plans,
 * and provision Whop buyers who never reached the app.
 *
 *   npm run admin -- <command> [args] [--apply] [--force]
 *
 * Read-only unless --apply is passed; writes print exactly what they would do
 * first. Uses SUPABASE_* / WHOP_* / RESEND_* from .env.local, which may point at
 * production, so check the "target" line it prints.
 */

import nextEnv from '@next/env'

nextEnv.loadEnvConfig(process.cwd())

const { createClient } = await import('@supabase/supabase-js')
const { Whop } = await import('@whop/sdk')
const { findOrCreateUserForWhopMember, isWhopUserId, normalizeEmail } = await import('../lib/whop-user-link.ts')
const { createWhopUserLinkDeps, ensureProfile, resolveWhopMemberIdentity, sendWhopWelcomeEmail } =
  await import('../lib/whop-user-link-store.ts')
import type { Database } from '../types/database.types.ts'

const HELP = `Usage: npm run admin -- <command> [args] [--apply] [--force]

  lookup <who>                      Account, subscription and Whop link
  create <email> [--welcome]        Find or create an account (optionally email them)
  link-whop <who> <user_…>          Link an account to a Whop user (--force to re-point)
  unlink-whop <who>                 Remove an account's Whop link
  grant <who> <plan> [--days N]     Comp a plan (core, premium, …) with no billing behind it
  revoke <who>                      End a comped plan (--force to end a billed one locally)
  whop-sync <mber_…>                Provision/link the account for a Whop membership and sync it
  whop-orphans                      Active Whop memberships with no linked ProseLab account

<who> is an email, a ProseLab user id (uuid), or a Whop user id (user_…).
Nothing is written without --apply.`

const argv = process.argv.slice(2)
const flags = new Set(argv.filter((a) => a.startsWith('--')))
const args = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--days')
const apply = flags.has('--apply')
const force = flags.has('--force')
const daysIndex = argv.indexOf('--days')
const days = daysIndex >= 0 ? Number(argv[daysIndex + 1]) : null

const [command, ...rest] = args
if (!command || flags.has('--help')) {
  console.log(HELP)
  process.exit(command ? 0 : 1)
}

const url = process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !serviceKey) fail('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.')
const db = createClient<Database>(url!, serviceKey!, { auth: { persistSession: false } })
const linkDeps = createWhopUserLinkDeps(db)
const whop = () => {
  if (!process.env.WHOP_API_KEY) fail('WHOP_API_KEY must be set.')
  return new Whop({ apiKey: process.env.WHOP_API_KEY!, version: '2026-08-13' })
}

console.log(`target: ${new URL(url!).host}${apply ? '' : '  (dry run — add --apply to write)'}\n`)

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function willDo(description: string): boolean {
  console.log(`${apply ? '→' : 'would'} ${description}`)
  return apply
}

async function resolveUserId(who: string | undefined): Promise<string> {
  if (!who) fail('Missing <who>. Pass an email, user id or Whop user id.')
  if (/^[0-9a-f-]{36}$/i.test(who)) return who
  if (isWhopUserId(who)) {
    const id = await linkDeps.findUserIdByWhopUserId(who)
    return id ?? fail(`No ProseLab account is linked to ${who}.`)
  }
  const email = normalizeEmail(who) ?? fail(`"${who}" is not an email, uuid or user_… id.`)
  const id = await linkDeps.findUserIdByEmail(email)
  return id ?? fail(`No ProseLab account for ${email}. Use "create" first.`)
}

async function getSubscription(userId: string) {
  const { data, error } = await db
    .from('subscriptions')
    .select('plan_id, status, billing_provider, external_customer_id, external_subscription_id, stripe_customer_id, stripe_subscription_id, current_period_end, cancel_at_period_end')
    .eq('user_id', userId)
    .maybeSingle()
  if (error) throw error
  return data
}

const isBilled = (s: Awaited<ReturnType<typeof getSubscription>>) =>
  Boolean(s?.stripe_subscription_id || (s?.billing_provider === 'whop' && s?.external_subscription_id))

async function lookup(who: string | undefined) {
  const userId = await resolveUserId(who)
  const [{ data: auth }, { data: profile }, subscription, whopUserId] = await Promise.all([
    db.auth.admin.getUserById(userId),
    db.from('profiles').select('username, is_founding_member, total_passages_done, created_at').eq('id', userId).maybeSingle(),
    getSubscription(userId),
    linkDeps.findWhopUserIdForUser(userId),
  ])
  console.log(JSON.stringify({
    userId,
    email: auth.user?.email ?? null,
    signUpProviders: auth.user?.app_metadata?.providers ?? [],
    lastSignIn: auth.user?.last_sign_in_at ?? null,
    profile,
    subscription,
    whopUserId,
  }, null, 2))
}

async function create(emailArg: string | undefined) {
  const email = normalizeEmail(emailArg) ?? fail('create needs an email.')
  const existing = await linkDeps.findUserIdByEmail(email)
  if (existing) return console.log(`Account already exists: ${existing}`)
  if (!willDo(`create a confirmed account for ${email}${flags.has('--welcome') ? ' and send the welcome email' : ''}`)) return
  const userId = await linkDeps.createUser({ email, name: null })
  console.log(`created ${userId}`)
  if (flags.has('--welcome')) console.log(`welcome email ${(await sendWhopWelcomeEmail(email)) ? 'sent' : 'NOT sent'}`)
}

async function linkWhop(who: string | undefined, whopUserId: string | undefined) {
  if (!isWhopUserId(whopUserId)) fail('link-whop needs a Whop user id (user_…).')
  const userId = await resolveUserId(who)
  const [current, holder] = await Promise.all([
    linkDeps.findWhopUserIdForUser(userId),
    linkDeps.findUserIdByWhopUserId(whopUserId!),
  ])
  if (current === whopUserId) return console.log('Already linked.')
  if (holder && holder !== userId) fail(`${whopUserId} is already linked to ${holder}. Unlink it there first.`)
  if (current && !force) fail(`Account is linked to ${current}. Pass --force to re-point it.`)
  if (!willDo(`link ${userId} → ${whopUserId}${current ? ` (was ${current})` : ''}`)) return
  await linkDeps.saveLink({ userId, whopUserId: whopUserId!, source: 'admin' })
}

async function unlinkWhop(who: string | undefined) {
  const userId = await resolveUserId(who)
  const current = await linkDeps.findWhopUserIdForUser(userId)
  if (!current) return console.log('No Whop link.')
  if (!willDo(`remove link ${userId} → ${current}`)) return
  const { error } = await db.from('whop_user_links').delete().eq('user_id', userId)
  if (error) throw error
}

async function grant(who: string | undefined, planId: string | undefined) {
  if (!planId) fail('grant needs a plan id (e.g. core, premium).')
  const { data: plan } = await db.from('plans').select('id').eq('id', planId).maybeSingle()
  if (!plan) fail(`Unknown plan "${planId}".`)
  if (days !== null && !(days > 0)) fail('--days must be a positive number.')
  const userId = await resolveUserId(who)
  const existing = await getSubscription(userId)
  if (isBilled(existing) && ['active', 'trialing', 'past_due'].includes(existing!.status) && !force) {
    fail(`User has a live ${existing!.billing_provider} subscription (${existing!.plan_id}). Pass --force to replace it locally — they would still be billed.`)
  }
  const now = new Date()
  const end = days ? new Date(now.getTime() + days * 86_400_000).toISOString() : null
  if (!willDo(`comp ${planId} for ${userId}${end ? ` until ${end}` : ' with no end date'}`)) return
  await ensureProfile(db, userId)
  // Same shape as dev-auth comps: billing_provider 'stripe' with no external
  // ids, which the billing portal treats as "set up directly by ProseLab".
  const { error } = await db.from('subscriptions').upsert({
    user_id: userId,
    plan_id: planId,
    status: 'active',
    billing_provider: 'stripe',
    external_customer_id: null,
    external_subscription_id: null,
    external_plan_id: null,
    stripe_customer_id: null,
    stripe_subscription_id: null,
    stripe_price_id: null,
    manage_url: null,
    current_period_start: now.toISOString(),
    current_period_end: end,
    cancel_at_period_end: Boolean(end),
    canceled_at: null,
    provider_updated_at: now.toISOString(),
    updated_at: now.toISOString(),
  }, { onConflict: 'user_id' })
  if (error) throw error
}

async function revoke(who: string | undefined) {
  const userId = await resolveUserId(who)
  const existing = await getSubscription(userId)
  if (!existing) return console.log('No subscription row.')
  if (isBilled(existing) && !force) {
    fail(`This is a billed ${existing.billing_provider} subscription; cancel it in ${existing.billing_provider === 'whop' ? 'Whop' : 'Stripe'} so they stop paying (the webhook updates the app). --force ends it locally only.`)
  }
  if (!willDo(`set ${existing.plan_id} (${existing.status}) to canceled for ${userId}`)) return
  const now = new Date().toISOString()
  const { error } = await db.from('subscriptions')
    .update({ status: 'canceled', canceled_at: now, cancel_at_period_end: false, updated_at: now })
    .eq('user_id', userId)
  if (error) throw error
}

async function whopSync(membershipId: string | undefined) {
  if (!membershipId?.startsWith('mber_')) fail('whop-sync needs a Whop membership id (mber_…).')
  const client = whop()
  const membership = await client.memberships.retrieve(membershipId!)
  const { normalizeWhopMembership } = await import('../lib/whop-subscription-sync.ts')
  const { getBillingPlanByWhopId } = await import('../lib/billing-plans.ts')
  const normalized = normalizeWhopMembership(membership)
  const appPlanId = getBillingPlanByWhopId(normalized.planId)?.appPlanId
  const identity = await resolveWhopMemberIdentity(client, membership as never)
  if (!identity) fail('Could not read the Whop user behind this membership.')
  console.log(`membership ${normalized.id}: ${normalized.status}, plan ${normalized.planId} → ${appPlanId ?? 'unknown'}, ${identity!.whopUserId} <${identity!.email ?? 'no email'}>`)

  let userId = await linkDeps.findUserIdByWhopUserId(identity!.whopUserId)
  if (!userId && identity!.email) userId = await linkDeps.findUserIdByEmail(identity!.email)
  if (!apply) {
    console.log(userId ? `would link ${identity!.whopUserId} to existing ${userId}` : `would create an account for ${identity!.email} and email them`)
    if (appPlanId) console.log(`would sync the ${appPlanId} subscription (unless a live non-Whop subscription exists)`)
    return
  }

  const outcome = await findOrCreateUserForWhopMember(identity!, linkDeps, 'admin')
  if (outcome.userId === null) fail(`Could not resolve an account: ${outcome.reason}`)
  console.log(`→ account ${outcome.userId} (${outcome.matchedBy}${outcome.linked ? ', linked' : ', NOT linked: account has another Whop link'})`)
  if (outcome.matchedBy === 'created' && identity!.email) {
    console.log(`welcome email ${(await sendWhopWelcomeEmail(identity!.email)) ? 'sent' : 'NOT sent'}`)
  }
  if (!appPlanId) return console.log('Membership is not for a ProseLab plan; subscription left alone.')

  const { canWhopOverwriteSubscription } = await import('../lib/whop-user-link.ts')
  const existing = await getSubscription(outcome.userId)
  if (!canWhopOverwriteSubscription(existing) && !force) {
    return console.log(`Left the live ${existing!.billing_provider} subscription alone (--force to overwrite).`)
  }
  const { syncWhopSubscription } = await import('../lib/whop-subscription-sync.ts')
  await syncWhopSubscription({
    userId: outcome.userId,
    planId: appPlanId,
    status: normalized.status,
    membershipId: normalized.id,
    customerId: normalized.customerId,
    externalPlanId: normalized.planId,
    manageUrl: normalized.manageUrl,
    currentPeriodStart: normalized.currentPeriodStart,
    currentPeriodEnd: normalized.currentPeriodEnd,
    cancelAtPeriodEnd: normalized.cancelAtPeriodEnd,
    canceledAt: normalized.canceledAt,
    providerUpdatedAt: normalized.providerUpdatedAt,
  })
  console.log('→ subscription synced')
}

async function whopOrphans() {
  const client = whop()
  const { isAllowedWhopProductId } = await import('../lib/whop.ts')
  let checked = 0
  let orphans = 0
  for await (const raw of client.memberships.list({ company_id: process.env.WHOP_ACCOUNT_ID ?? 'biz_tGIL6R2J3Z0k5p', statuses: ['active', 'trialing'] } as never)) {
    const m = raw as unknown as { id: string; status: string; user_id?: string; user?: { id: string }; product_id?: string; product?: { id: string } }
    const productId = m.product?.id ?? m.product_id
    if (!isAllowedWhopProductId(productId)) continue
    checked++
    const whopUserId = m.user?.id ?? m.user_id
    if (whopUserId && (await linkDeps.findUserIdByWhopUserId(whopUserId))) continue
    const { data: sub } = await db.from('subscriptions').select('user_id').eq('external_subscription_id', m.id).maybeSingle()
    if (sub) continue
    orphans++
    console.log(`${m.id}  ${m.status}  ${whopUserId ?? '?'}  → npm run admin -- whop-sync ${m.id}`)
  }
  console.log(`\n${orphans} of ${checked} active ProseLab memberships have no linked account.`)
}

const commands: Record<string, () => Promise<unknown>> = {
  lookup: () => lookup(rest[0]),
  create: () => create(rest[0]),
  'link-whop': () => linkWhop(rest[0], rest[1]),
  'unlink-whop': () => unlinkWhop(rest[0]),
  grant: () => grant(rest[0], rest[1]),
  revoke: () => revoke(rest[0]),
  'whop-sync': () => whopSync(rest[0]),
  'whop-orphans': () => whopOrphans(),
}

const run = commands[command] ?? (() => fail(`Unknown command "${command}".\n\n${HELP}`))
try {
  await run()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}
