/**
 * Supabase/Whop/Resend-backed implementations for whop-user-link.ts.
 *
 * Takes its clients as arguments so the webhook (supabaseAdmin, getWhopClient)
 * and scripts/admin.mts (clients built from .env.local) share one code path.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Whop } from '@whop/sdk'
import type { Database } from '@/types/database.types'
import {
  isWhopUserId,
  normalizeEmail,
  type WhopMemberIdentity,
  type WhopUserLinkDeps,
} from '@/lib/whop-user-link'

type AdminClient = SupabaseClient<Database>

export function createWhopUserLinkDeps(db: AdminClient): WhopUserLinkDeps {
  return {
    async findUserIdByWhopUserId(whopUserId) {
      const { data, error } = await db
        .from('whop_user_links')
        .select('user_id')
        .eq('whop_user_id', whopUserId)
        .maybeSingle()
      if (error) throw error
      return data?.user_id ?? null
    },

    async findWhopUserIdForUser(userId) {
      const { data, error } = await db
        .from('whop_user_links')
        .select('whop_user_id')
        .eq('user_id', userId)
        .maybeSingle()
      if (error) throw error
      return data?.whop_user_id ?? null
    },

    async findUserIdByEmail(email) {
      const { data, error } = await db.rpc('find_user_id_by_email', { p_email: email })
      if (error) throw error
      return (data as string | null) ?? null
    },

    async createUser({ email, name }) {
      const { data, error } = await db.auth.admin.createUser({
        email,
        email_confirm: true,
        user_metadata: { ...(name ? { full_name: name } : {}), signup_source: 'whop' },
      })
      if (error || !data.user) throw error ?? new Error('createUser returned no user')
      await ensureProfile(db, data.user.id)
      return data.user.id
    },

    async saveLink({ userId, whopUserId, source }) {
      await ensureProfile(db, userId)
      const { error } = await db
        .from('whop_user_links')
        .upsert({ user_id: userId, whop_user_id: whopUserId, source }, { onConflict: 'user_id' })
      if (error) throw error
    },
  }
}

/** subscriptions and whop_user_links reference profiles, so make sure the row exists. */
export async function ensureProfile(db: AdminClient, userId: string) {
  const { error } = await db
    .from('profiles')
    .upsert({ id: userId }, { onConflict: 'id', ignoreDuplicates: true })
  if (error) throw error
}

/**
 * Whop only includes `user.email` on a membership when the key has
 * member:email:read, and some API versions omit `user` entirely. The member
 * record always carries the email, so fall back to it.
 */
export async function resolveWhopMemberIdentity(
  whop: Whop,
  membership: {
    id: string
    user?: { id: string; email?: string | null; name?: string | null } | null
    member?: { id: string } | null
  }
): Promise<WhopMemberIdentity | null> {
  let whopUserId = membership.user?.id ?? null
  let email = normalizeEmail(membership.user?.email)
  let name = membership.user?.name ?? null
  let memberId = membership.member?.id ?? null

  if (!whopUserId || !memberId) {
    const full = (await whop.memberships.retrieve(membership.id)) as unknown as {
      user_id?: string | null
      member_id?: string | null
      user?: { id?: string } | null
      member?: { id?: string } | null
    }
    whopUserId ??= full.user?.id ?? full.user_id ?? null
    memberId ??= full.member?.id ?? full.member_id ?? null
  }

  if (!email && memberId) {
    const member = (await whop.members.retrieve(memberId)) as unknown as {
      email?: string | null
      name?: string | null
      user?: { id?: string; name?: string | null } | null
    }
    email = normalizeEmail(member.email)
    name ??= member.name ?? member.user?.name ?? null
    whopUserId ??= member.user?.id ?? null
  }

  return isWhopUserId(whopUserId) ? { whopUserId, email, name } : null
}

function siteUrl() {
  return (
    process.env.NEXT_PUBLIC_SITE_URL ??
    process.env.SITE_URL ??
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')
  ).replace(/\/$/, '')
}

/**
 * Tell a Whop buyer we made them a ProseLab account. Sign-in stays on the
 * normal /login magic-link flow (PKCE), so no token is minted here.
 * Never throws: a failed email must not fail the webhook.
 */
export async function sendWhopWelcomeEmail(email: string): Promise<boolean> {
  const from = process.env.RESEND_FROM_EMAIL
  if (!process.env.RESEND_API_KEY || !from) {
    console.warn('[whop link] Welcome email skipped: RESEND_API_KEY / RESEND_FROM_EMAIL not set')
    return false
  }
  try {
    const { resend } = await import('@/lib/resend')
    const loginUrl = `${siteUrl()}/login`
    const { error } = await resend.emails.send({
      from,
      to: email,
      subject: 'Your ProseLab account is ready',
      text: [
        'Thanks for joining ProseLab through Whop.',
        '',
        `We've set up your account for ${email}. To get started, sign in here with this email address and we'll send you a one-time link:`,
        loginUrl,
        '',
        'See you inside,',
        'The ProseLab Team',
      ].join('\n'),
      html: `<p>Thanks for joining ProseLab through Whop.</p>
<p>We've set up your account for <strong>${escapeHtml(email)}</strong>. To get started, sign in with this email address and we'll send you a one-time link.</p>
<p><a href="${loginUrl}">Sign in to ProseLab</a></p>
<p>See you inside,<br>The ProseLab Team</p>`,
    })
    if (error) throw error
    return true
  } catch (error) {
    console.error('[whop link] Welcome email failed:', error)
    return false
  }
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}
