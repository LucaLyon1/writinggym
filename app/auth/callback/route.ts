import { createClient } from '@/lib/supabase/server'
import { isNewlyCreatedAuthUser } from '@/lib/auth-new-user'
import { AUTH_CONFIRM_MARKER_PARAM, AUTH_CONFIRM_MARKER_VALUE } from '@/lib/auth-confirm'
import { addContactToAudience } from '@/lib/resend'
import { generateUsernameFromEmail } from '@/lib/username'
import { getPostHogClient } from '@/lib/posthog-server'
import { after, NextResponse } from 'next/server'
import type { User } from '@supabase/supabase-js'

export async function GET(request: Request) {
  const requestUrl = new URL(request.url)
  const code = requestUrl.searchParams.get('code')
  const rawNext = requestUrl.searchParams.get('next') ?? '/'
  const next = rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/'
  const fromSignup = requestUrl.searchParams.get('whop_from') === 'signup'
  const fromConfirm =
    requestUrl.searchParams.get(AUTH_CONFIRM_MARKER_PARAM) === AUTH_CONFIRM_MARKER_VALUE

  if (!code) {
    // Email links confirmed on /auth/confirm arrive here already signed in
    // (verifyOtp ran in the browser). Finish exactly as a code exchange would.
    if (fromConfirm) {
      const supabase = await createClient()
      const {
        data: { user },
      } = await supabase.auth.getUser()
      if (user) {
        return finishSignIn(supabase, user, next, fromSignup, requestUrl.origin)
      }
    }
    return NextResponse.redirect(new URL(next, requestUrl.origin))
  }

  const supabase = await createClient()
  const { data, error } = await supabase.auth.exchangeCodeForSession(code)

  if (error || !data.user) {
    return NextResponse.redirect(new URL(next, requestUrl.origin))
  }
  return finishSignIn(supabase, data.user, next, fromSignup, requestUrl.origin)
}

async function finishSignIn(
  supabase: Awaited<ReturnType<typeof createClient>>,
  user: User,
  next: string,
  fromSignup: boolean,
  origin: string
) {
  const email = user.email ?? ''

  // Older accounts often have no username; only a freshly created auth user
  // is a genuine signup.
  const isNewUser = isNewlyCreatedAuthUser(user.created_at)

  // The browser counts this redirect in the landing page's first paint, so the
  // profile and analytics work runs after the response.
  after(async () => {
    const { data: profile } = await supabase
      .from('profiles')
      .select('username')
      .eq('id', user.id)
      .maybeSingle()

    let username = profile?.username ?? null

    if (!username && email) {
      username = generateUsernameFromEmail(email)
      await supabase.from('profiles').update({ username }).eq('id', user.id)
    }

    if (isNewUser && email) {
      await addContactToAudience(email)

      const posthog = getPostHogClient()
      posthog.identify({ distinctId: user.id, properties: { email, username } })
      const signupProperties = { email, username, method: 'magic_link_or_oauth' as const }
      posthog.capture({
        distinctId: user.id,
        event: 'user_signed_up',
        properties: signupProperties,
      })
      posthog.capture({
        distinctId: user.id,
        event: 'signed_up',
        properties: signupProperties,
      })
      await posthog.shutdown()
    } else if (email) {
      const posthog = getPostHogClient()
      posthog.identify({ distinctId: user.id, properties: { email } })
      posthog.capture({
        distinctId: user.id,
        event: 'user_logged_in',
        properties: { email, method: 'magic_link_or_oauth' },
      })
      await posthog.shutdown()
    }
  })

  const redirectUrl = new URL(next, origin)
  if (isNewUser) {
    redirectUrl.searchParams.set('welcome', '1')
    redirectUrl.searchParams.set('whop_registration', '1')
    // Lead only for Google (etc.) new signups that started on the signup form.
    if (fromSignup) {
      redirectUrl.searchParams.set('whop_lead', '1')
    }
  }
  return NextResponse.redirect(redirectUrl)
}
