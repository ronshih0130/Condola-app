-- Validate after the FK replacement transaction has released its DDL locks.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.consents
  VALIDATE CONSTRAINT consents_user_id_fkey;

COMMIT;
