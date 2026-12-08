-- The site-wide notice banner, which used to live in Vercel Edge Config (not available on
-- Cloudflare). One row; admins edit `message` in the Supabase table editor. Empty or null hides the
-- banner. /api/notice reads it with the service role and is regenerated at most once a minute.
create table public.site_notice (
  id boolean primary key default true constraint site_notice_single_row check (id),
  message text
);

comment on table public.site_notice is
  'Banner shown at the top of every page. Edit message; empty or null hides it. Visible within a few minutes.';

-- Only the server reads it (service role, which bypasses RLS); the API has no access.
alter table public.site_notice enable row level security;
revoke all on table public.site_notice from anon, authenticated;

insert into public.site_notice (id, message) values (true, null);
