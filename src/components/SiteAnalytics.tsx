import { Analytics } from "@vercel/analytics/react";

/**
 * Page-view analytics for whichever platform serves the site, so Vercel and Cloudflare can run side
 * by side until the switch. Vercel Analytics stays the default, so the Vercel deployment needs no new
 * setting. The Cloudflare deploy workflow sets NEXT_PUBLIC_HOSTING=cloudflare at build time (inlined,
 * so pages the Worker regenerates later see it too); there `/_vercel/insights` doesn't exist, and
 * Cloudflare Web Analytics is used once NEXT_PUBLIC_CF_ANALYTICS_TOKEN is set.
 */
export default function SiteAnalytics() {
  if (process.env.NEXT_PUBLIC_HOSTING !== "cloudflare") return <Analytics />;

  const token = process.env.NEXT_PUBLIC_CF_ANALYTICS_TOKEN;
  if (!token) return null;
  // The manual snippet from Cloudflare's docs. Choose manual setup for the site in the dashboard:
  // automatic injection would add a second beacon.
  return (
    <script
      type="module"
      src="https://static.cloudflareinsights.com/beacon.min.js"
      data-cf-beacon={JSON.stringify({ token })}
    />
  );
}
