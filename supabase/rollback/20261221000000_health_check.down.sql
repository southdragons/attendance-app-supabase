-- Rollback for 20261221000000_health_check.sql
-- Removes only the monitoring RPC. RESTRICT (never CASCADE): fails instead of dropping anything else.
-- Existing tables, RLS policies and privileges are untouched.
drop function if exists public.health_check() restrict;
