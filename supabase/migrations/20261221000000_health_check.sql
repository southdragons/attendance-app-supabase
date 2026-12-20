-- =============================================================
-- South Dragons: availability-monitoring RPC for the daily GitHub Actions job.
-- Purpose: monitoring only. It does NOT guarantee that a Free-plan project is never paused.
-- * Callable with the publishable (anon) key. No service_role, no DB password.
-- * SECURITY INVOKER and reads no table rows: to_regclass() only checks that the table
--   exists (no table privileges needed). Returns exactly ok / database / checkedAt.
-- * Writes nothing. Touches no existing table, RLS policy or privilege.
-- =============================================================
create or replace function public.health_check()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'ok', true,
    'database', to_regclass('public.attendance') is not null,
    'checkedAt', now()
  );
$$;

-- Least privilege: only the publishable (anon) key needs it.
revoke execute on function public.health_check() from public, authenticated;
grant execute on function public.health_check() to anon;
