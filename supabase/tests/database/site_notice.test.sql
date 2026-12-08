-- The site notice is server-only: the API roles can't read or change it, and it stays one row.
-- Run with: supabase test db
begin;

create extension if not exists pgtap with schema extensions;

select plan(7);

select is((select count(*)::int from public.site_notice), 1, 'the migration creates the one row');

select throws_ok(
  $$ insert into public.site_notice (id, message) values (false, 'second') $$,
  '23514', null, 'a second row is rejected'
);

update public.site_notice set message = 'Maintenance tonight';

select is(
  (select message from public.site_notice),
  'Maintenance tonight',
  'the service role sees the message'
);

set local role anon;
select throws_ok($$ select message from public.site_notice $$, '42501', null, 'anon cannot read');
select throws_ok($$ update public.site_notice set message = 'x' $$, '42501', null, 'anon cannot update');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"aaaaaaaa-0000-4000-8000-000000000001","role":"authenticated"}', true);
select throws_ok($$ select message from public.site_notice $$, '42501', null, 'signed-in users cannot read');
select throws_ok($$ update public.site_notice set message = 'x' $$, '42501', null, 'signed-in users cannot update');

select * from finish();
rollback;
