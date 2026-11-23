-- B-117 R8-REPORT-EDIT (TEN-53-AC8, AC9a–c; Ron 2026-11-21): two payment_status values for a tenant's own
-- pending report that the tenant replaced (修改) or withdrew (撤回).
-- Nothing in this file uses the new values: PostgreSQL refuses to use an enum value in the transaction that
-- added it, so every constraint, trigger and function naming them is in 20261121230001 (same pattern as
-- 20261118120000_b123_plan_tier_standard.sql). No backfill, default, grant, policy or flag change.
ALTER TYPE public.payment_status ADD VALUE IF NOT EXISTS 'withdrawn';
ALTER TYPE public.payment_status ADD VALUE IF NOT EXISTS 'replaced';
