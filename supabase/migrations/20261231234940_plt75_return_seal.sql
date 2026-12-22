-- PLT-75-AC7. No backfill. Existing RLS and service-only table grants cover the new column.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE app.b033_line_flows
 ADD COLUMN return_seal text CHECK (octet_length(return_seal) BETWEEN 80 AND 160);
COMMENT ON COLUMN app.b033_line_flows.return_seal IS
 'One-use encrypted tenant invitation for a phone browser change. No OAuth or sign-in proof.';

-- flow_hash indexes handles, not states. Only outstanding seals need a state lookup.
CREATE UNIQUE INDEX plt75_return_state ON app.b033_line_flows (state_hash)
 WHERE return_seal IS NOT NULL;

-- Also cover outstanding attempts completed by the previous Worker during rollback.
CREATE FUNCTION app.plt75_clear_return_seal() RETURNS trigger
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 NEW.return_seal := NULL;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION app.plt75_clear_return_seal() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER plt75_clear_return_seal BEFORE UPDATE OF verified_hash, consumed_at ON app.b033_line_flows
 FOR EACH ROW WHEN (NEW.return_seal IS NOT NULL AND (NEW.verified_hash IS NOT NULL OR NEW.consumed_at IS NOT NULL))
 EXECUTE FUNCTION app.plt75_clear_return_seal();

COMMIT;
