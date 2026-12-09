'use client'

import { useEffect } from 'react'
import posthog from 'posthog-js'

/**
 * Client-side funnel step for the Stripe return page. The purchase itself is
 * recorded server-side by the Stripe webhook (`purchase_completed`); this only
 * marks that the buyer made it back, once per checkout session, so the funnel
 * still shows the step if the webhook is slow.
 */
export function CheckoutSuccessTracker({
  sessionId,
  planId,
  billingCycle,
}: {
  sessionId: string
  planId: string | null
  billingCycle: string | null
}) {
  useEffect(() => {
    const key = `checkout_success_viewed:${sessionId}`
    try {
      if (window.sessionStorage.getItem(key)) return
      window.sessionStorage.setItem(key, '1')
    } catch {
      // Storage unavailable (private mode): fall through and capture once per mount.
    }
    posthog.capture('checkout_success_viewed', {
      provider: 'stripe',
      plan_id: planId,
      interval: billingCycle,
      stripe_session_id: sessionId,
    })
  }, [sessionId, planId, billingCycle])

  return null
}
