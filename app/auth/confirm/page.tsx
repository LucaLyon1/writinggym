import type { Metadata } from 'next'
import { ConfirmSignIn } from '@/components/auth/ConfirmSignIn'
import { parseConfirmOtpType, resolveConfirmNext } from '@/lib/auth-confirm'

export const metadata: Metadata = {
  title: 'Continue signing in | ProseLab',
  robots: { index: false, follow: false },
}

/**
 * Landing page for email sign-in links. Deliberately does not verify the token
 * on load, so email link scanners that prefetch the URL cannot use it up.
 */
export default async function ConfirmPage({
  searchParams,
}: {
  searchParams: Promise<{
    token_hash?: string
    type?: string
    next?: string
    redirect?: string
    redirect_to?: string
  }>
}) {
  const params = await searchParams
  const tokenHash = params.token_hash?.trim() || null
  const type = parseConfirmOtpType(params.type?.trim())
  const next = resolveConfirmNext({
    next: params.next,
    redirect: params.redirect ?? params.redirect_to,
  })

  return <ConfirmSignIn tokenHash={tokenHash} type={type} next={next} />
}
