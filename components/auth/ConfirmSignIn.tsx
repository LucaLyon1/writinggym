'use client'

import { useState } from 'react'
import Link from 'next/link'
import posthog from 'posthog-js'
import type { EmailOtpType } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { confirmCompletePath, expiredLinkPath } from '@/lib/auth-confirm'
import { AppFooter } from '@/components/AppFooter'

/**
 * "Continue signing in" interstitial. Nothing is verified until the button is
 * pressed, so link scanners that only load the page cannot use up the token.
 */
export function ConfirmSignIn({
  tokenHash,
  type,
  next,
}: {
  tokenHash: string | null
  type: EmailOtpType | null
  next: string
}) {
  const [pending, setPending] = useState(false)
  const hasToken = !!tokenHash && !!type

  async function handleConfirm() {
    if (!tokenHash || !type || pending) return
    setPending(true)

    try {
      posthog.capture('auth_link_confirm_clicked', { type, next })
    } catch {
      // Analytics must never block sign-in.
    }

    try {
      const supabase = createClient()
      const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type })
      if (error || !data.user) {
        window.location.assign(expiredLinkPath())
        return
      }
      // Full navigation so the server sees the new session cookies.
      window.location.assign(confirmCompletePath(next))
    } catch {
      window.location.assign(expiredLinkPath())
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <h1 className="auth-title">
          <span className="auth-logo-mark">✦</span> Sign in to Proselab
        </h1>
        {hasToken ? (
          <>
            <p className="auth-subtitle">
              Press the button below to finish signing in.
            </p>
            <button
              type="button"
              className="auth-submit"
              style={{ width: '100%' }}
              onClick={handleConfirm}
              disabled={pending}
            >
              {pending ? 'Signing you in…' : 'Continue signing in'}
            </button>
          </>
        ) : (
          <>
            <p className="auth-subtitle">
              This sign-in link is incomplete. Please request a fresh link and open the latest email.
            </p>
            <Link
              href={next !== '/' ? `/login?next=${encodeURIComponent(next)}` : '/login'}
              className="auth-submit"
              style={{ display: 'block', textAlign: 'center', textDecoration: 'none' }}
            >
              Back to sign in
            </Link>
          </>
        )}
      </div>
      <Link href="/" className="auth-back">
        ← Back to Proselab
      </Link>
      <AppFooter />
    </div>
  )
}
