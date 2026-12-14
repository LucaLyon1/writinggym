import type { EmailOtpType } from '@supabase/supabase-js'

/**
 * Helpers for the /auth/confirm interstitial that email sign-in links land on.
 *
 * Email security scanners (Outlook Safe Links, Gmail and others) prefetch links
 * in incoming mail. When the email links straight to Supabase's /auth/v1/verify,
 * that prefetch uses up the one-time token, and the person who clicks later
 * lands back with `otp_expired`. Linking to /auth/confirm instead means a plain
 * page load does nothing; the token is only verified when the person presses
 * the button.
 */

/** Query param the confirm page adds when it sends someone to the callback route. */
export const AUTH_CONFIRM_MARKER_PARAM = 'via'
export const AUTH_CONFIRM_MARKER_VALUE = 'confirm'

/** Only email sign-in link types are accepted; recovery and email change keep their own flows. */
const CONFIRM_OTP_TYPES: readonly EmailOtpType[] = ['email', 'magiclink', 'signup']

export function parseConfirmOtpType(raw: string | null | undefined): EmailOtpType | null {
  if (!raw) return null
  return (CONFIRM_OTP_TYPES as readonly string[]).includes(raw) ? (raw as EmailOtpType) : null
}

function isSafeRelativePath(value: string): boolean {
  return value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\')
}

/**
 * Work out where to send someone after confirming.
 *
 * `next` wins when it is a safe relative path. Otherwise `redirect` (or
 * `redirect_to`) may be the emailRedirectTo the app passed to signInWithOtp,
 * e.g. `https://proselab.io/auth/callback?next=/drills`, so the `next` inside
 * it is used. Anything else falls back to '/'.
 */
export function resolveConfirmNext(params: {
  next?: string | null
  redirect?: string | null
}): string {
  const next = params.next?.trim()
  if (next && isSafeRelativePath(next)) return next

  const redirect = params.redirect?.trim()
  if (redirect) {
    if (isSafeRelativePath(redirect)) {
      const inner = new URL(redirect, 'http://local').searchParams.get('next')
      if (inner && isSafeRelativePath(inner)) return inner
      // A relative redirect that is not an auth route is itself the destination.
      const path = new URL(redirect, 'http://local').pathname
      if (!path.startsWith('/auth/')) return redirect
    } else {
      try {
        const url = new URL(redirect)
        const inner = url.searchParams.get('next')
        if (inner && isSafeRelativePath(inner)) return inner
      } catch {
        // Not a URL; ignore it.
      }
    }
  }
  return '/'
}

/** Relative URL of the existing callback route, which finishes sign-in (profile, analytics, welcome params). */
export function confirmCompletePath(next: string): string {
  const params = new URLSearchParams()
  if (next !== '/') params.set('next', next)
  params.set(AUTH_CONFIRM_MARKER_PARAM, AUTH_CONFIRM_MARKER_VALUE)
  return `/auth/callback?${params.toString()}`
}

/**
 * Same URL shape Supabase uses when it bounces an expired or used email link
 * (Site URL with the error in the query or hash), so the existing
 * AuthLinkErrorHandler shows the expired-link notice and offers a fresh link.
 * Always the home page, which is public, so the notice is not lost in a
 * middleware redirect to /signup.
 */
export function expiredLinkPath(): string {
  const params = new URLSearchParams()
  params.set('error', 'access_denied')
  params.set('error_code', 'otp_expired')
  params.set('error_description', 'Email link is invalid or has expired')
  return `/?${params.toString()}`
}
