-- J3 step 2 S2b (MGT-169-AC6 amended, Q7, Q13): registering electricity no longer issues a utility invoice when
-- full_bill_v1 is ON. Confirming a run (確認登記電費) records each tenant line as an immutable registration that the next
-- complete monthly bill consumes (S2a); the legacy invoice and ledger posting stays exactly as today when the flag is OFF.
-- One service-only gateway, app.j32_electricity_sync, called inside the existing utility transaction (as service_role,
-- pinned org/live/env/session tuple) in four modes:
--   confirm: flag ON → for every tenant line of the run, register it, keep a matching registration, or withdraw a stale
--            one; money already billed (a complete-bill line or a legacy posting) that would change, or move to another
--            lease, is refused (Q13: no silent credit). Flag OFF → the caller runs today's posting: unbilled
--            registrations of the run are withdrawn first, and lines a complete bill already billed are returned as
--            frozen (left out of today's posting) after the same no-change check.
--   release: before a correction rewrites the run's lines, withdraw its unbilled registrations so the lines can be
--            updated or removed; the next confirm registers the corrected amounts. Any flag state.
--   check:   right after the correction rewrote the lines (same transaction): refuse it if a billed registration's line
--            no longer matches, so a run is never left pending_repost with billed money changed. Any flag state.
--   void:    before a run is voided, withdraw its unbilled registrations; refused when any was already billed (Q10/Q13:
--            credits are outside this release). Any flag state.
-- A voided run accepts only void.
-- A withdrawal is recorded first (append-only, with the full registration), and only then may that registration row be
-- deleted, in the same transaction, while still unbilled. Lock: the run's utility-post:{run} key (the key S2a takes
-- for every run it bills), then the run's lines in id order.
-- New private table and gateway; one S1 trigger function is replaced (same signature, ACL and search path) to admit
-- exactly that recorded deletion. No grant, policy or data change elsewhere; no outbound.

CREATE TABLE app.j32_electricity_withdrawals (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  org_id uuid NOT NULL,
  registration_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  run_id uuid NOT NULL,
  allocation_line_id uuid NOT NULL,
  registration jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(registration) = 'object'),
  reason text NOT NULL CHECK (reason IN ('corrected', 'not_billable', 'released', 'run_void')),
  withdrawn_by uuid NOT NULL,
  tx_id bigint NOT NULL DEFAULT pg_catalog.txid_current(),
  withdrawn_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  CONSTRAINT j32_elec_wd_registration_key UNIQUE (org_id, registration_id)
);
CREATE INDEX j32_elec_wd_run_idx ON app.j32_electricity_withdrawals (org_id, run_id);
ALTER TABLE app.j32_electricity_withdrawals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.j32_electricity_withdrawals FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.j32_withdrawal_append_only() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'electricity withdrawals are append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER j32_electricity_withdrawals_append_only BEFORE UPDATE OR DELETE ON app.j32_electricity_withdrawals
  FOR EACH ROW EXECUTE FUNCTION app.j32_withdrawal_append_only();
CREATE TRIGGER j32_electricity_withdrawals_no_truncate BEFORE TRUNCATE ON app.j32_electricity_withdrawals
  FOR EACH STATEMENT EXECUTE FUNCTION app.j32_withdrawal_append_only();
REVOKE ALL ON FUNCTION app.j32_withdrawal_append_only() FROM PUBLIC, anon, authenticated, service_role;

-- S1's guard, replaced: still no UPDATE or TRUNCATE ever; a DELETE only for a registration withdrawn in this very
-- transaction and not consumed by any bill line.
CREATE OR REPLACE FUNCTION app.j32_registration_append_only() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND EXISTS (SELECT 1 FROM app.j32_electricity_withdrawals w
                  WHERE w.org_id = OLD.org_id AND w.registration_id = OLD.id AND w.tx_id = pg_catalog.txid_current())
     AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il
                      WHERE il.org_id = OLD.org_id AND il.allocation_line_id = OLD.allocation_line_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'electricity registrations are append-only' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION app.j32_registration_append_only() FROM PUBLIC, anon, authenticated, service_role;

-- Withdraw one unbilled registration: the record first, then the row.
CREATE FUNCTION app.j32_electricity_withdraw(p_registration uuid, p_reason text, p_actor uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE g app.j32_electricity_registrations%ROWTYPE;
BEGIN
  SELECT * INTO STRICT g FROM app.j32_electricity_registrations r WHERE r.id = p_registration FOR UPDATE;
  INSERT INTO app.j32_electricity_withdrawals(org_id, registration_id, lease_id, run_id, allocation_line_id, registration, reason, withdrawn_by)
    VALUES (g.org_id, g.id, g.lease_id, g.run_id, g.allocation_line_id, pg_catalog.to_jsonb(g), p_reason, p_actor);
  DELETE FROM app.j32_electricity_registrations r WHERE r.id = g.id;
END $$;

/*
 * The service-only gateway. P-ADM / P-MGR with effective leases.edit (the utility actions' own authority), pinned
 * org/env/live tuple, a live session that is the signed-in user, an active unpaused member.
 */
CREATE FUNCTION app.j32_electricity_sync(p_org uuid, p_live uuid, p_env text, p_session uuid, p_run uuid, p_mode text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor uuid; v_role text; v_run record; l record; g app.j32_electricity_registrations%ROWTYPE;
  v_registered integer := 0; v_withdrawn integer := 0; v_kept integer := 0; v_billed bigint; v_calc jsonb; v_frozen jsonb;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('confirm', 'release', 'void', 'check') OR p_run IS NULL THEN
    RAISE EXCEPTION 'errors.invalid' USING ERRCODE = '22023';
  END IF;
  PERFORM app.b011_scope(p_org, p_live, p_env);
  SELECT s.user_id INTO v_actor FROM public.auth_sessions s WHERE s.id = p_session;
  IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() OR app.b056_member_paused(p_org, v_actor) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  v_role := app.b011_recheck(p_live, p_session, v_actor);
  IF v_role IS NULL OR v_role NOT IN ('admin', 'manager') OR NOT coalesce('leases.edit' = ANY(app.b017_effective(p_live, v_actor)), false) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('utility-post:' || p_run::text));
  SELECT r.id, r.status::text AS status, r.period_start, r.period_end, pg_catalog.btrim(r.currency) AS currency,
         r.rate_minor_per_unit AS rate
    INTO v_run FROM public.utility_allocation_runs r WHERE r.org_id = p_org AND r.id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'errors.notFound' USING ERRCODE = 'P0002'; END IF;
  -- A voided run is never registered or released again (its void already withdrew what was unbilled).
  IF v_run.status = 'void' AND p_mode <> 'void' THEN RAISE EXCEPTION 'errors.utilityState' USING ERRCODE = 'P0001'; END IF;

  IF p_mode = 'check' OR (p_mode = 'confirm' AND NOT app.j32_flag_on(p_org, 'full_bill_v1')) THEN
    -- check: a correction has just rewritten the lines (after its release); a billed registration whose line no longer
    -- matches refuses the correction there, so the run is never left pending_repost with billed money changed (Q13).
    -- Flag OFF (or turned OFF again): today's posting, for every line not registered while ON. Per registration of this run:
    -- * unbilled: withdrawn ('released'), so today's posting bills the line once and a later void works as today;
    -- * billed by a complete bill: stays under the complete-bill rule (Q13). The line must still be the same tenant's
    --   billable 電費 at the billed amount, else errors.utilityState; it is returned as frozen and the legacy loop leaves it
    --   alone (its posted description differs from the complete bill's 「電費」, so it would reverse and repost it).
    v_frozen := '[]'::jsonb;
    FOR l IN
      SELECT rg.id AS reg_id, rg.lease_id AS reg_lease, al.id, al.lease_id, al.amount_minor, al.bearer::text AS bearer,
             m.utility::text AS utility, coalesce(room.electricity_method, u.electricity_method)::text AS method
        FROM app.j32_electricity_registrations rg
        JOIN public.utility_allocation_lines al ON al.org_id = rg.org_id AND al.id = rg.allocation_line_id
        JOIN public.utility_allocation_runs r ON r.org_id = al.org_id AND r.id = al.run_id
        JOIN public.meters m ON m.org_id = r.org_id AND m.id = r.meter_id
        JOIN public.units u ON u.org_id = m.org_id AND u.id = m.unit_id
        LEFT JOIN public.rooms room ON room.org_id = al.org_id AND room.id = al.room_id
       WHERE rg.org_id = p_org AND rg.run_id = p_run
       ORDER BY al.id
         FOR UPDATE OF rg, al
    LOOP
      SELECT pg_catalog.sum(bl.amount_minor) INTO v_billed FROM public.invoice_lines bl WHERE bl.org_id = p_org AND bl.allocation_line_id = l.id;
      IF v_billed IS NULL THEN
        IF p_mode = 'check' THEN CONTINUE; END IF;
        PERFORM app.j32_electricity_withdraw(l.reg_id, 'released', v_actor);
        v_withdrawn := v_withdrawn + 1;
        CONTINUE;
      END IF;
      IF l.lease_id IS DISTINCT FROM l.reg_lease OR v_billed IS DISTINCT FROM
         (CASE WHEN l.lease_id IS NOT NULL AND l.bearer = 'tenant' AND l.utility = 'electricity'
                    AND l.method IN ('submeter', 'by_reading', 'even') THEN l.amount_minor ELSE 0 END) THEN
        RAISE EXCEPTION 'errors.utilityState' USING ERRCODE = 'P0001';
      END IF;
      v_frozen := v_frozen || pg_catalog.jsonb_build_array(l.id::text);
    END LOOP;
    RETURN pg_catalog.jsonb_build_object('status', CASE p_mode WHEN 'check' THEN 'check' ELSE 'off' END, 'frozen', v_frozen,
      'withdrawn', v_withdrawn);
  END IF;

  IF p_mode IN ('release', 'void') THEN
    FOR g IN SELECT r.* FROM app.j32_electricity_registrations r WHERE r.org_id = p_org AND r.run_id = p_run ORDER BY r.id FOR UPDATE LOOP
      IF EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = p_org AND il.allocation_line_id = g.allocation_line_id) THEN
        -- Billed money stays; a void would need a credit (outside this release). A correction may proceed: its confirm
        -- refuses any change to billed money.
        IF p_mode = 'void' THEN RAISE EXCEPTION 'errors.utilityState' USING ERRCODE = 'P0001'; END IF;
        v_kept := v_kept + 1;
      ELSE
        PERFORM app.j32_electricity_withdraw(g.id, CASE p_mode WHEN 'void' THEN 'run_void' ELSE 'released' END, v_actor);
        v_withdrawn := v_withdrawn + 1;
      END IF;
    END LOOP;
    RETURN pg_catalog.jsonb_build_object('status', p_mode, 'withdrawn', v_withdrawn, 'kept', v_kept);
  END IF;

  -- confirm, flag ON. Each line of the run, in id order, locked.
  FOR l IN
    SELECT al.id, al.lease_id, al.amount_minor, al.bearer::text AS bearer, al.allocated_usage, al.posted_amount_minor,
           (al.posted_invoice_id IS NOT NULL OR al.posted_ledger_transaction_id IS NOT NULL) AS legacy,
           m.utility::text AS utility, coalesce(room.electricity_method, u.electricity_method)::text AS method
      FROM public.utility_allocation_lines al
      JOIN public.utility_allocation_runs r ON r.org_id = al.org_id AND r.id = al.run_id
      JOIN public.meters m ON m.org_id = r.org_id AND m.id = r.meter_id
      JOIN public.units u ON u.org_id = m.org_id AND u.id = m.unit_id
      LEFT JOIN public.rooms room ON room.org_id = al.org_id AND room.id = al.room_id
     WHERE al.org_id = p_org AND al.run_id = p_run
     ORDER BY al.id
       FOR UPDATE OF al
  LOOP
    SELECT r.* INTO g FROM app.j32_electricity_registrations r WHERE r.org_id = p_org AND r.allocation_line_id = l.id FOR UPDATE;
    -- Already billed (a complete-bill line, or a legacy utility posting): unchanged is fine; a change is refused.
    SELECT pg_catalog.sum(il.amount_minor) INTO v_billed FROM public.invoice_lines il WHERE il.org_id = p_org AND il.allocation_line_id = l.id;
    IF v_billed IS NOT NULL OR l.legacy THEN
      -- The billed registration must still be this line's tenant (a correction may move a line to another lease).
      IF (g.id IS NOT NULL AND g.lease_id IS DISTINCT FROM l.lease_id) OR coalesce(v_billed, l.posted_amount_minor) IS DISTINCT FROM
         (CASE WHEN l.lease_id IS NOT NULL AND l.bearer = 'tenant' AND l.utility = 'electricity'
                    AND l.method IN ('submeter', 'by_reading', 'even') THEN l.amount_minor ELSE 0 END) THEN
        RAISE EXCEPTION 'errors.utilityState' USING ERRCODE = 'P0001';
      END IF;
      v_kept := v_kept + 1;
      CONTINUE;
    END IF;
    -- Unbilled. Billable: a tenant-borne electricity line with a postable method and an amount above zero (a zero line
    -- is not posted today either).
    IF l.lease_id IS NULL OR l.bearer <> 'tenant' OR l.utility <> 'electricity'
       OR l.method IS NULL OR l.method NOT IN ('submeter', 'by_reading', 'even') OR l.amount_minor <= 0 THEN
      IF g.id IS NOT NULL THEN
        PERFORM app.j32_electricity_withdraw(g.id, 'not_billable', v_actor);
        v_withdrawn := v_withdrawn + 1;
      END IF;
      CONTINUE;
    END IF;
    IF g.id IS NOT NULL AND g.lease_id = l.lease_id AND g.amount_minor = l.amount_minor AND g.period_start = v_run.period_start
       AND g.period_end = v_run.period_end AND pg_catalog.btrim(g.currency) = v_run.currency THEN
      v_kept := v_kept + 1;
      CONTINUE;
    END IF;
    IF g.id IS NOT NULL THEN
      PERFORM app.j32_electricity_withdraw(g.id, 'corrected', v_actor);
      v_withdrawn := v_withdrawn + 1;
    END IF;
    v_calc := pg_catalog.jsonb_build_object('kwh', pg_catalog.trim_scale(l.allocated_usage)::text, 'method', l.method,
      'shared', l.method = 'even');
    IF v_run.rate IS NOT NULL AND v_run.rate = pg_catalog.trunc(v_run.rate) THEN
      v_calc := v_calc || pg_catalog.jsonb_build_object('unitPriceMinor', pg_catalog.trunc(v_run.rate)::bigint::text);
    END IF;
    INSERT INTO app.j32_electricity_registrations(org_id, lease_id, run_id, allocation_line_id, period_start, period_end,
        amount_minor, currency, calculation, registered_by)
      VALUES (p_org, l.lease_id, p_run, l.id, v_run.period_start, v_run.period_end, l.amount_minor, v_run.currency, v_calc, v_actor);
    v_registered := v_registered + 1;
  END LOOP;
  RETURN pg_catalog.jsonb_build_object('status', 'registered', 'registered', v_registered, 'withdrawn', v_withdrawn, 'kept', v_kept);
END $$;

REVOKE ALL ON FUNCTION app.j32_electricity_withdraw(uuid, text, uuid),
  app.j32_electricity_sync(uuid, uuid, text, uuid, uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.j32_electricity_sync(uuid, uuid, text, uuid, uuid, text) TO service_role;
