BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '60s';

-- MGT-190-AC1/6. Private paper, deposit and renewal tables are gateway-only.
-- Project one word, only to the service after staff admission: NULL (never offered),
-- 'money' (the only thing in the way is money already received; AC6 waits for Ron) or 'clear'.
CREATE OR REPLACE FUNCTION app.mgt190_cancel_state(p_org uuid, p_lease uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN
        l.deposit_settled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM public.payments WHERE org_id=p_org AND lease_id=p_lease)
        AND NOT EXISTS (SELECT 1 FROM public.ledger_transactions WHERE org_id=p_org AND lease_id=p_lease
                        AND kind IN ('deposit_received','payment','invoice'))
        AND NOT EXISTS (SELECT 1 FROM public.ledger_entries WHERE org_id=p_org AND lease_id=p_lease
                        AND account IN ('deposits_held','cash_clearing','tenant_credit'))
        -- A receipt voided as a mistake was never money received. Only the current revision counts.
        AND NOT EXISTS (SELECT 1 FROM app.deposit_receipt_heads h
                        JOIN app.deposit_receipts r ON r.org_id=h.org_id AND r.lease_id=h.lease_id AND r.id=h.current_revision_id
                        WHERE h.org_id=p_org AND h.lease_id=p_lease AND r.event_type<>'void')
        AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease
                        AND (deposit_held_minor>0 OR draft_deposit_minor>0))
        AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_versions WHERE org_id=p_org AND lease_id=p_lease
                        AND deposit_held_minor>0)
        AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_topups WHERE org_id=p_org AND lease_id=p_lease)
        AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_payments WHERE org_id=p_org AND lease_id=p_lease)
    THEN 'clear' ELSE 'money' END
    FROM public.leases l
    WHERE l.org_id=p_org AND l.id=p_lease AND l.status IN ('draft','pending_signature')
      AND l.signed_at IS NULL AND l.esign_status NOT IN ('fully_signed','imported')
      AND NOT EXISTS (SELECT 1 FROM public.lease_signatures WHERE org_id=p_org AND lease_id=p_lease
                      GROUP BY lease_id HAVING bool_and(status='signed'))
      AND NOT EXISTS (SELECT 1 FROM app.lease_paper_contracts WHERE org_id=p_org AND lease_id=p_lease)
      AND NOT EXISTS (SELECT 1 FROM public.esign_disposals WHERE org_id=p_org AND lease_id=p_lease)
      AND l.previous_lease_id IS NULL AND l.renewal_status='none'
      AND NOT EXISTS (SELECT 1 FROM public.leases WHERE org_id=p_org AND previous_lease_id=p_lease)
      AND NOT EXISTS (SELECT 1 FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease)
      AND NOT EXISTS (SELECT 1 FROM app.lease_renewal_term_revisions WHERE org_id=p_org AND lease_id=p_lease)
      AND NOT EXISTS (SELECT 1 FROM app.b071_renewal_handoffs WHERE org_id=p_org AND p_lease IN (lease_id,new_lease_id))
      AND NOT EXISTS (SELECT 1 FROM app.lease_renewal_receipts WHERE org_id=p_org AND p_lease IN (lease_id,new_lease_id))
      AND NOT EXISTS (SELECT 1 FROM app.lease_intent_staff_actions WHERE org_id=p_org AND kind='renewal_drafted'
                      AND p_lease IN (lease_id,source_record_id))
      AND NOT EXISTS (SELECT 1 FROM public.sample_marks s WHERE s.org_id=p_org AND
        ((s.entity_table='leases' AND s.entity_id=l.id) OR (s.entity_table='properties' AND s.entity_id=l.property_id)
          OR (s.entity_table='units' AND s.entity_id=l.unit_id) OR (s.entity_table='rooms' AND s.entity_id=l.target_room_id)))
$$;
REVOKE ALL ON FUNCTION app.mgt190_cancel_state(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt190_cancel_state(uuid,uuid) TO service_role;

-- AC8. fn_audit and fn_set_updated_at use the same transaction timestamp.
-- Untraced historical rows use their last write, never the contractual end.
CREATE OR REPLACE FUNCTION app.mgt190_cancelled_at(p_org uuid, p_lease uuid, fallback_at timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT a.occurred_at FROM public.audit_log a
    WHERE a.org_id=p_org AND a.table_name='leases' AND a.row_id=p_lease::text
      AND a.new_row->>'status'='cancelled' AND a.old_row->>'status' IS DISTINCT FROM 'cancelled'
    ORDER BY a.id DESC LIMIT 1), fallback_at)
$$;
REVOKE ALL ON FUNCTION app.mgt190_cancelled_at(uuid,uuid,timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- Based on Privacy E (20261231204500). B-071 can set status from a BEFORE
-- trigger on an esign_status-only write. Include that column in the event.
CREATE OR REPLACE FUNCTION public.esign_case_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  lease_end date;
  cancelled_at timestamptz;
BEGIN
  SELECT CASE WHEN status IN ('ended', 'terminated')
    THEN greatest(terminated_on, moved_out_on) END,
    CASE WHEN status = 'cancelled' THEN app.mgt190_cancelled_at(org_id, id, updated_at) END
    INTO STRICT lease_end, cancelled_at
    FROM public.leases WHERE org_id = NEW.org_id AND id = NEW.lease_id
    FOR SHARE;
  NEW.retention_until := CASE WHEN cancelled_at IS NOT NULL
    THEN ((cancelled_at AT TIME ZONE 'UTC') + interval '5 years') AT TIME ZONE 'UTC'
    WHEN lease_end IS NULL THEN 'infinity'::timestamptz
    ELSE (lease_end::timestamp + interval '5 years') AT TIME ZONE 'UTC' END;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.esign_lease_retention_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  actual_end date;
  previous_end date;
  horizon timestamptz;
  retained_case record;
BEGIN
  actual_end := CASE WHEN NEW.status IN ('ended', 'terminated')
    THEN greatest(NEW.terminated_on, NEW.moved_out_on) END;
  previous_end := CASE WHEN OLD.status IN ('ended', 'terminated')
    THEN greatest(OLD.terminated_on, OLD.moved_out_on) END;
  IF actual_end IS DISTINCT FROM previous_end OR
     (NEW.status = 'cancelled') IS DISTINCT FROM (OLD.status = 'cancelled') THEN
    horizon := CASE WHEN NEW.status = 'cancelled'
      THEN ((now() AT TIME ZONE 'UTC') + interval '5 years') AT TIME ZONE 'UTC'
      WHEN actual_end IS NULL THEN 'infinity'::timestamptz
      ELSE (actual_end::timestamp + interval '5 years') AT TIME ZONE 'UTC' END;

    FOR retained_case IN
      SELECT c.id, c.org_id FROM public.esign_cases c
      WHERE c.lease_id = OLD.id AND c.org_id = OLD.org_id
      ORDER BY c.id FOR UPDATE OF c
    LOOP
      IF actual_end IS NULL OR previous_end IS NULL THEN
        UPDATE public.esign_cases SET retention_until = horizon
        WHERE id = retained_case.id AND org_id = retained_case.org_id;
      ELSIF horizon > public.esign_effective_retention(retained_case.id) THEN
        INSERT INTO public.esign_retention_extensions(
          org_id, case_id, retention_until, lease_end_date
        ) VALUES (retained_case.org_id, retained_case.id, horizon, actual_end);
      END IF;
    END LOOP;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER esign_lease_retention ON public.leases;
CREATE TRIGGER esign_lease_retention AFTER UPDATE OF status, terminated_on, moved_out_on, esign_status ON public.leases
  FOR EACH ROW EXECUTE FUNCTION public.esign_lease_retention_guard();

REVOKE ALL ON FUNCTION public.esign_case_insert() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.esign_lease_retention_guard() FROM PUBLIC, anon, authenticated, service_role;

-- Only previously unbounded cases need a baseline. Hold the table lock
-- across the owner-only repair and restore the exact Privacy E guard.
LOCK TABLE public.esign_cases IN ACCESS EXCLUSIVE MODE;
DROP TRIGGER esign_case_retention_update ON public.esign_cases;
UPDATE public.esign_cases c
SET retention_until = ((app.mgt190_cancelled_at(l.org_id,l.id,l.updated_at) AT TIME ZONE 'UTC')
                       + interval '5 years') AT TIME ZONE 'UTC'
FROM public.leases l
WHERE l.org_id=c.org_id AND l.id=c.lease_id AND l.status='cancelled'
  AND c.retention_until='infinity'::timestamptz;
CREATE TRIGGER esign_case_retention_update BEFORE UPDATE ON public.esign_cases
  FOR EACH ROW EXECUTE FUNCTION public.esign_case_retention_update_guard();
COMMIT;
