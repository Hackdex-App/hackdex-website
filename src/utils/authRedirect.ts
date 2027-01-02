/**
 * Where /auth/confirm sends the user after verifying the token: the `next` parameter, with its
 * own query string and hash, resolved against the site's origin. Paths without a leading slash
 * (the recovery email template uses `next=account/update-password`) still work. Anything that
 * would leave the site, like `//evil.example` or `https://evil.example`, falls back to `/account`.
 */
export function confirmRedirectUrl(rawNext: string | null, origin: string): URL {
  const fallback = new URL("/account", origin);
  if (!rawNext) return fallback;
  try {
    const url = new URL(rawNext.startsWith("/") ? rawNext : `/${rawNext}`, origin);
    return url.origin === fallback.origin ? url : fallback;
  } catch {
    return fallback;
  }
}
