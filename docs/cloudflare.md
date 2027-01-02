# Deploying to Cloudflare Workers

The app can run on Cloudflare Workers through [OpenNext](https://opennext.js.org/cloudflare), alongside the existing Vercel deployment. Nothing here changes Vercel; the Worker only takes traffic once a custom domain points at it.

## How it fits together

- `npm run cf:build` runs `next build` and bundles the output into `.open-next/` (a Worker plus static assets).
- Static files (`/_next/static`, `public/`) are served by Cloudflare's asset layer without running the Worker, and aren't billed per request. Their headers come from `public/_headers`, not `next.config.ts`, so security headers added in one belong in the other too.
- ISR pages are stored in an R2 bucket, time-based revalidation runs through the `DOQueueHandler` Durable Object, and `revalidateTag`/`revalidatePath` timestamps go to a D1 database. See `open-next.config.ts` and `wrangler.jsonc`.
- The Worker runs in AWS us-east-2, next to Supabase (`placement` in `wrangler.jsonc`), since each page queries the database several times. If Supabase ever moves, change the region there.
- Each deploy populates the R2 cache and creates the D1 table (`opennextjs-cloudflare deploy`).

## Environments

| | Staging | Production |
|---|---|---|
| Deployed by | Every push to `main`, once the repository variable `STAGING_ENABLED` is `true` | Publishing a GitHub release |
| Worker | `hackdex-website-staging` | `hackdex-website-production` |
| Address | `staging.hackdex.app` | `hackdex-website-production.<account>.workers.dev` until the switch, then `hackdex.app` |
| Page cache (R2) / tag cache (D1) | `hackdex-staging-next-cache` / `hackdex-staging-next-tag-cache` | `hackdex-next-cache` / `hackdex-next-tag-cache` |
| Settings | GitHub Environment `staging` | GitHub Environment `production` |

`wrangler.jsonc` declares both, and it's the only place resource names are written. Each run of `.github/workflows/deploy_cloudflare.yaml`:

1. creates the environment's buckets and databases if they don't exist yet,
2. prepares the GitHub Environment's secrets for the Worker (all of them except the CI-only ones),
3. for a release, [migrates the production database](#database-migrations),
4. builds with the environment's `NEXT_PUBLIC_*` values and deploys, uploading the secrets with it. Wrangler creates the custom domain with its DNS record and certificate.

A deploy fails if one of the secrets in `secrets.required` is missing, instead of shipping a Worker that can't reach its storage. Staging and production need separate Supabase projects; otherwise staging writes to production data. That's why staging is off until `STAGING_ENABLED` is set: production can go live first, and staging follows once it has its own database.

## One-time setup

These are the only manual steps; everything else comes from the repository.

1. Upgrade the Cloudflare account to **Workers Paid** ($5/month). The free plan's 10 ms CPU limit per request is too low for server rendering.
2. Create an API token (My Profile → API Tokens) from the "Edit Cloudflare Workers" template, and add **Account → D1 → Edit** and **Account → Workers R2 Storage → Edit**. Limit it to this account and the `hackdex.app` zone.
3. In the GitHub repo settings, create the Environments `staging` and `production`. Optionally, require a reviewer for `production`. Give each:
   - **Secrets:**
     - `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, used by CI only
     - the Worker's runtime secrets, which are the same values Vercel has today:
       - required: `SUPABASE_SECRET_KEY`, `TURNSTILE_SECRET_KEY`, `S3_ENDPOINT`, `S3_USE_SSL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `PATCHES_BUCKET`, `COVERS_BUCKET`
       - optional: `S3_PORT`, `S3_REGION`, `PATCH_TOKEN_SECRET`, `PATCHES_DOWNLOAD_BASE_URL`, the `RESEND_*`/`EMAIL_*` values for email, and the `DISCORD_*` values for Discord
   - **Variables:** the `NEXT_PUBLIC_*` values (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_SITE_DOMAIN`, `NEXT_PUBLIC_HACK_COVERS_DOMAIN`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY`, `NEXT_PUBLIC_DOWNLOADS_MILESTONE`, and optionally `NEXT_PUBLIC_CF_ANALYTICS_TOKEN`, see [Analytics](#analytics))

   Values set at repository level apply to both environments unless an environment overrides them. The repository-level secrets `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD` and `SUPABASE_PROJECT_ID` are used by CI only, to [migrate the production database](#database-migrations).
4. Deploy staging (push to `main`, or **Actions → Deploy to Cloudflare Workers → Run workflow**), then production by publishing a release.

To change a secret, change it in the GitHub Environment and redeploy. Secrets removed there stay on the Worker until you delete them with `npx wrangler secret delete <NAME> --env <environment>`.

**Switching production from Vercel:** remove the DNS records of `hackdex.app` that point to Vercel, add the `routes` shown in the comment in `wrangler.jsonc` under `env.production`, and publish a release. A custom domain can't take over a hostname that still has a CNAME record.

`SUPABASE_SECRET_KEY` is needed at build time as well as runtime, because `/discover` and `/hack/[slug]` are prerendered from Supabase.

## Deploying

Deploy through the GitHub workflow, not from a laptop. OpenNext bakes `.env`, `.env.local` and `.env.production*` files into the bundle, so a local deploy would ship your local development values.

To try the Worker locally against your `.env.local`, run `npm run cf:preview`. It serves on http://localhost:8787.

## Database migrations

Publishing a release runs `supabase db push` against production after `npm test` and before the build, so new code and its schema changes go out together. Merging to `main` doesn't touch the database.

**Every migration has to work with the previous release's code.** The old site keeps serving while the new one builds, and if the build or deploy fails it stays up on the migrated database. Add columns and tables in one release, and drop or rename the old ones in a later release, once no running code uses them.

- **A migration fails:** the run stops and nothing is deployed. Migrations that ran before the failing one stay applied. Fix the failing file and publish a new release.
- **The build or deploy fails after the migration:** re-run the failed run. Migrations that are already applied are skipped.
- **Rolling back:** use **Actions → Deploy to Cloudflare Workers → Run workflow**, pick the older release's tag and `production`. Manual runs skip migrations, so the old code runs on the current database. Don't re-run the old release's own run: `supabase db push` fails when the database has migrations the checkout lacks.
  A run uses the workflow and scripts of the tag it runs on. `v2026.12.29` and older still copy the CI-only Supabase secrets to the Worker, so after rolling back to one of them, delete the copies:

  ```sh
  npx wrangler secret delete SUPABASE_ACCESS_TOKEN --env production
  npx wrangler secret delete SUPABASE_DB_PASSWORD --env production
  npx wrangler secret delete SUPABASE_PROJECT_ID --env production
  ```
- **Deploying unreleased code to production:** publish a release. A manual run would deploy it without its migrations.

Staging runs never migrate, because the `SUPABASE_*` CI secrets point at production. Staging needs its own migration step when it gets its own database.

Vercel still builds `main` on every push. Between a merge that adds a migration and the next release, that build can fail on the missing column or table.

## Analytics

Vercel and Cloudflare deployments can run side by side, each reporting to its own analytics (`src/components/SiteAnalytics.tsx`). Vercel keeps Vercel Analytics without any change. The Cloudflare build gets `NEXT_PUBLIC_HOSTING=cloudflare` from the deploy workflow, which drops Vercel Analytics there and uses Cloudflare Web Analytics instead:

1. Cloudflare dashboard → Web Analytics → Add a site, using the hostname the environment is served on. Choose the **manual** JS snippet setup, not automatic: the app adds the beacon itself, and a page must have only one.
2. Copy the token from the snippet and set it as the variable `NEXT_PUBLIC_CF_ANALYTICS_TOKEN` in that GitHub Environment. The next deploy adds the beacon.

The Vercel history stays in Vercel. Once the site has moved, `@vercel/analytics` can be removed.
