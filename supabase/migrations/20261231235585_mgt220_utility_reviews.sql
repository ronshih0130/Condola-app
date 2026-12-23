-- MGT-220-AC2: 「試算」 for a month that is already registered changes nothing. What was typed and what the page showed is kept here,
-- beside the registration, until 確認登記電費 uses it. No names: the page reads those from the leases.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE app.utility_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  run_id uuid NOT NULL,
  -- The registration as it was: another one meanwhile means that the page showed something else.
  base text NOT NULL,
  typed jsonb NOT NULL CHECK (jsonb_typeof(typed) = 'object'),
  shown jsonb NOT NULL CHECK (jsonb_typeof(shown) = 'object'),
  reviewed_by uuid NOT NULL,
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, run_id) REFERENCES public.utility_allocation_runs(org_id, id) ON DELETE CASCADE
);
CREATE INDEX utility_reviews_run ON app.utility_reviews (org_id, run_id);
ALTER TABLE app.utility_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE app.utility_reviews FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON TABLE app.utility_reviews TO service_role;
COMMIT;
