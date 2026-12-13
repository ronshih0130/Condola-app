-- CALC-1b / MGT-60-AC3: original statement's informational owner-direct rent.
-- Historical originals have no captured amount: NULL means unknown, not zero.
-- Not part of the closing CHECK, and no historical backfill or privilege changes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.owner_statements
  ADD COLUMN direct_rent_minor bigint CHECK (direct_rent_minor >= 0);
COMMIT;
