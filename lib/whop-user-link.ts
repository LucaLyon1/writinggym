/**
 * Find or create the ProseLab account behind a Whop member.
 *
 * Whop memberships that start outside the in-app checkout (someone buys from
 * the Whop store page, or is added by hand on Whop) carry no
 * `supabase_user_id`. Rather than dropping them, resolve the account:
 *
 *   1. an existing whop_user_links row for this Whop user,
 *   2. otherwise a ProseLab account with the same email,
 *   3. otherwise a brand-new account (the caller sends a welcome email),
 *
 * and record the link so community chat and future webhooks find them.
 *
 * Pure: every side effect goes through `WhopUserLinkDeps`, so tests and the
 * admin script can supply their own. The Supabase-backed deps live in
 * whop-user-link-store.ts.
 */

export type WhopLinkSource = 'checkout' | 'webhook' | 'admin' | 'backfill'

export interface WhopMemberIdentity {
  whopUserId: string
  email: string | null
  name: string | null
}

export interface WhopUserLinkDeps {
  findUserIdByWhopUserId(whopUserId: string): Promise<string | null>
  findWhopUserIdForUser(userId: string): Promise<string | null>
  findUserIdByEmail(email: string): Promise<string | null>
  /** Create a confirmed account (and its profile row); return its id. */
  createUser(input: { email: string; name: string | null }): Promise<string>
  saveLink(input: { userId: string; whopUserId: string; source: WhopLinkSource }): Promise<void>
}

export type WhopUserLinkOutcome =
  | {
      userId: string
      matchedBy: 'whop_user_id' | 'email' | 'created'
      /** False when the account is already linked to a different Whop user. */
      linked: boolean
    }
  | { userId: null; reason: 'no_email' | 'invalid_whop_user_id' }

export function isWhopUserId(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^user_[A-Za-z0-9]+$/.test(value)
}

export function normalizeEmail(value: string | null | undefined): string | null {
  const email = value?.trim().toLowerCase()
  return email && email.includes('@') ? email : null
}

export async function findOrCreateUserForWhopMember(
  member: WhopMemberIdentity,
  deps: WhopUserLinkDeps,
  source: WhopLinkSource = 'webhook'
): Promise<WhopUserLinkOutcome> {
  if (!isWhopUserId(member.whopUserId)) {
    return { userId: null, reason: 'invalid_whop_user_id' }
  }

  const linkedUserId = await deps.findUserIdByWhopUserId(member.whopUserId)
  if (linkedUserId) return { userId: linkedUserId, matchedBy: 'whop_user_id', linked: true }

  const email = normalizeEmail(member.email)
  if (!email) return { userId: null, reason: 'no_email' }

  const existingUserId = await deps.findUserIdByEmail(email)
  if (existingUserId) {
    const linked = await linkWhopUser(existingUserId, member.whopUserId, deps, source)
    return { userId: existingUserId, matchedBy: 'email', linked }
  }

  const createdUserId = await deps.createUser({ email, name: member.name })
  const linked = await linkWhopUser(createdUserId, member.whopUserId, deps, source)
  return { userId: createdUserId, matchedBy: 'created', linked }
}

/**
 * Record userId ↔ whopUserId unless the account already points at a different
 * Whop user (never silently re-point an identity; an admin can do that).
 * Returns whether the link is in place afterwards.
 */
export async function linkWhopUser(
  userId: string,
  whopUserId: string,
  deps: Pick<WhopUserLinkDeps, 'findWhopUserIdForUser' | 'saveLink'>,
  source: WhopLinkSource
): Promise<boolean> {
  if (!isWhopUserId(whopUserId)) return false
  const current = await deps.findWhopUserIdForUser(userId)
  if (current === whopUserId) return true
  if (current) return false
  await deps.saveLink({ userId, whopUserId, source })
  return true
}

/** Statuses under which an existing subscription row is still giving access. */
const LIVE_STATUSES = new Set(['active', 'trialing', 'past_due'])

/**
 * `subscriptions` has one row per user. A Whop webhook must not overwrite a
 * live subscription billed elsewhere (e.g. Stripe), or the subscriber would
 * lose their real billing record. Whop rows, dead rows and no row are fine.
 */
export function canWhopOverwriteSubscription(
  existing: { billing_provider: string | null; status: string | null } | null
): boolean {
  if (!existing) return true
  if (existing.billing_provider === 'whop') return true
  return !LIVE_STATUSES.has(existing.status ?? '')
}
