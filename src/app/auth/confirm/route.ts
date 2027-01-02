import { type EmailOtpType } from '@supabase/supabase-js'
import { type NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/utils/supabase/server'
import { confirmRedirectUrl } from '@/utils/authRedirect'

// Creating a handler to a GET request to route /auth/confirm
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url)
  const token_hash = searchParams.get('token_hash')
  const type = searchParams.get('type') as EmailOtpType | null
  // Redirect target from `next`, keeping its own query string (e.g. /hack/x?edit=1). Other
  // parameters of this link are passed on; the secret token and `type` never are.
  const redirectTo = confirmRedirectUrl(searchParams.get('next'), request.nextUrl.origin)
  for (const [key, value] of searchParams) {
    if (!['token_hash', 'type', 'next'].includes(key) && !redirectTo.searchParams.has(key)) {
      redirectTo.searchParams.set(key, value)
    }
  }

  if (token_hash && type) {
    const supabase = await createClient()

    const { error } = await supabase.auth.verifyOtp({
      type,
      token_hash,
    })
    if (error) {
      const login = new URL('/login', request.nextUrl.origin)
      login.searchParams.set('error', error.code || 'UNKNOWN_ERROR')
      return NextResponse.redirect(login)
    } else {
      return NextResponse.redirect(redirectTo)
    }
  }

  // No token: back to the login page, without any of this link's parameters
  return NextResponse.redirect(new URL('/login', request.nextUrl.origin))
}
