-- MGT-185a part 1. Record the fact even while disabled. A rent bill can
-- end the first-bill warning but cannot settle an unanswered deposit.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.leases ADD COLUMN deposit_hold text CHECK (deposit_hold IN ('pending','covered','billed'));

-- Same two strict org + platform predicates as the full preview gateway.
CREATE FUNCTION app.mgt185a_enabled(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT app.j32_flag_on(p_org,'full_bill_v1') AND app.j32_flag_on(p_org,'billing_previews')
$$;
REVOKE ALL ON FUNCTION app.mgt185a_enabled(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION app.mgt185a_renewal(l public.leases) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT l.previous_lease_id IS NOT NULL OR EXISTS (
    SELECT FROM public.leases p
    JOIN public.organizations o ON o.id=p.org_id
    JOIN public.lease_parties a ON a.org_id=p.org_id AND a.lease_id=p.id AND a.role='primary'
    JOIN public.contacts ca ON ca.org_id=a.org_id AND ca.id=a.contact_id
    JOIN public.lease_parties b ON b.org_id=p.org_id AND b.lease_id=l.id AND b.role='primary'
    JOIN public.contacts cb ON cb.org_id=b.org_id AND cb.id=b.contact_id
    WHERE p.org_id=l.org_id AND p.unit_id=l.unit_id AND p.id!=l.id
      AND p.target_room_id IS NOT DISTINCT FROM l.target_room_id
      AND p.start_date<l.start_date AND p.status!='cancelled'
      AND (p.signed_at IS NOT NULL OR p.esign_status IN ('fully_signed','imported')
        OR EXISTS (SELECT FROM app.lease_paper_contracts pc WHERE pc.org_id=p.org_id AND pc.lease_id=p.id AND pc.voided_at IS NULL)
        OR EXISTS (SELECT FROM public.lease_signed_pdfs pdf WHERE pdf.org_id=p.org_id AND pdf.lease_id=p.id))
      -- Active past the contractual end without departure evidence is holdover.
      AND l.start_date <= coalesce(p.moved_out_on,p.terminated_on,
        CASE WHEN p.status='active' AND p.end_date < (transaction_timestamp() AT TIME ZONE o.timezone)::date
          THEN 'infinity'::date ELSE p.end_date END, 'infinity'::date) + 30
      AND (ca.id=cb.id OR nullif(ca.phone_e164,'')=cb.phone_e164
        OR nullif(lower(btrim(ca.display_name)),'')=lower(btrim(cb.display_name))))
$$;
REVOKE ALL ON FUNCTION app.mgt185a_renewal(public.leases) FROM PUBLIC, anon, authenticated, service_role;

-- The one classification for historical bills and subsequent invoice/line
-- changes. A utility-only invoice is history, but not a first bill.
CREATE FUNCTION app.mgt185a_bill(l public.leases) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN bool_or(il.charge_type='deposit') THEN 'deposit'
              WHEN bool_or(i.source='move_in' OR il.charge_type='rent') THEN 'billed'
              WHEN count(*)>0 THEN 'other' END
  FROM public.invoices i LEFT JOIN public.invoice_lines il
    ON il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type IN ('rent','deposit')
  WHERE i.org_id=l.org_id AND i.lease_id=l.id AND i.status!='void'
$$;
REVOKE ALL ON FUNCTION app.mgt185a_bill(public.leases) FROM PUBLIC, anon, authenticated, service_role;

-- A rent-only first bill can also arrive while the switches are off.
-- Utility-only history is a reason to hold an ordinary lease at cutover
-- only. A new lease still gets its normal first complete bill.
CREATE FUNCTION app.mgt185a_unanswered(l public.leases, cutover boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT l.deposit_amount_minor>0
    AND CASE app.mgt185a_bill(l) WHEN 'billed' THEN true WHEN 'other' THEN cutover ELSE false END
    AND NOT EXISTS (SELECT FROM app.deposit_receipts r WHERE r.org_id=l.org_id AND r.lease_id=l.id)
$$;
REVOKE ALL ON FUNCTION app.mgt185a_unanswered(public.leases,boolean) FROM PUBLIC, anon, authenticated, service_role;

-- Only current, compatible receipt heads count. Keep listing an unpaid
-- deposit after rent; remove a zero/covered deposit once rent is billed.
CREATE FUNCTION app.mgt185a_coverage(l public.leases) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH receipts AS (
    SELECT bool_and(r.currency=l.currency AND r.minor_unit=2)
      AND sum(r.amount_minor)>=l.deposit_amount_minor AS covered
    FROM app.deposit_receipt_heads h JOIN app.deposit_receipts r
      ON (r.org_id,r.lease_id,r.receipt_id,r.id)=(h.org_id,h.lease_id,h.receipt_id,h.current_revision_id)
    WHERE h.org_id=l.org_id AND h.lease_id=l.id AND r.event_type='receipt'
  )
  SELECT CASE WHEN bill='deposit' THEN 'billed'
              WHEN l.deposit_amount_minor>0 AND covered IS NOT TRUE THEN 'pending'
              WHEN bill='billed' THEN 'billed' ELSE 'covered' END
  FROM receipts, app.mgt185a_bill(l) AS bill
$$;
REVOKE ALL ON FUNCTION app.mgt185a_coverage(public.leases) FROM PUBLIC, anon, authenticated, service_role;

-- Ordinary pre-cutover leases with no live invoice still get their first
-- deposit. A prior bill without a deposit or a receipt needs staff review,
-- even if the lease started on or after its entry day.
UPDATE public.leases l SET deposit_hold=app.mgt185a_coverage(l)
FROM public.organizations o
WHERE o.id=l.org_id AND (
  ((l.start_date<(l.created_at AT TIME ZONE o.timezone)::date OR app.mgt185a_renewal(l))
    AND app.mgt185a_coverage(l)!='billed')
  OR app.mgt185a_unanswered(l,true)
);

CREATE FUNCTION app.mgt185a_stamp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE held boolean;
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT NEW.start_date < (transaction_timestamp() AT TIME ZONE o.timezone)::date
      OR NEW.previous_lease_id IS NOT NULL INTO STRICT held FROM public.organizations o WHERE o.id=NEW.org_id;
  ELSE
    held := OLD.deposit_hold IS NOT NULL;
    IF NOT held AND (app.mgt185a_renewal(NEW) OR app.mgt185a_unanswered(NEW,false)) THEN
      -- Serialize classification with both monthly writers. Do not wait while
      -- holding the lease row (the writers acquire these locks in reverse order).
      IF NOT pg_try_advisory_xact_lock(hashtext(NEW.org_id::text),hashtext('monthly-rent:'||NEW.id::text)) THEN
        RAISE EXCEPTION 'Concurrent lease billing' USING ERRCODE='40001';
      END IF;
      -- A later link must also stop promotion of an already prepared draft.
      held := true;
    END IF;
  END IF;
  -- Discard all caller input, including a forged 'billed' state.
  NEW.deposit_hold := CASE WHEN held THEN app.mgt185a_coverage(NEW) END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mgt185a_stamp() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER mgt185a_stamp BEFORE INSERT OR UPDATE OF deposit_hold,previous_lease_id,target_room_id,target_unit_id,
  start_date,deposit_amount_minor,currency ON public.leases FOR EACH ROW EXECUTE FUNCTION app.mgt185a_stamp();

-- Parties follow their leases (including bulk imports). Receipt correction and
-- void change the current head. Never write a receipt or change agreed terms.
CREATE FUNCTION app.mgt185a_refresh() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='lease_parties' THEN
    UPDATE public.leases l SET deposit_hold=l.deposit_hold WHERE l.org_id=NEW.org_id AND l.id=NEW.lease_id
      AND l.deposit_hold IS NULL AND app.mgt185a_renewal(l);
  ELSIF TG_TABLE_NAME='invoice_lines' THEN
    UPDATE public.leases l SET deposit_hold=l.deposit_hold FROM public.invoices i
    WHERE i.id IN (OLD.invoice_id,NEW.invoice_id) AND i.org_id=l.org_id AND i.lease_id=l.id
      AND CASE WHEN l.deposit_hold IS NULL THEN app.mgt185a_unanswered(l,false)
               ELSE l.deposit_hold IS DISTINCT FROM app.mgt185a_coverage(l) END;
  ELSE
    UPDATE public.leases l SET deposit_hold=l.deposit_hold
    WHERE (l.org_id,l.id) IN ((OLD.org_id,OLD.lease_id),(NEW.org_id,NEW.lease_id))
      AND CASE WHEN l.deposit_hold IS NULL THEN app.mgt185a_unanswered(l,false)
               ELSE l.deposit_hold IS DISTINCT FROM app.mgt185a_coverage(l) END;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION app.mgt185a_refresh() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER mgt185a_party AFTER INSERT OR UPDATE OF role,contact_id,lease_id ON public.lease_parties
  FOR EACH ROW WHEN (NEW.role='primary') EXECUTE FUNCTION app.mgt185a_refresh();
CREATE TRIGGER mgt185a_receipt AFTER INSERT OR UPDATE ON app.deposit_receipt_heads
  FOR EACH ROW EXECUTE FUNCTION app.mgt185a_refresh();

-- Wait for all the lines. An ordinary first bill can insert rent before
-- deposit in the same transaction. The deposit guards below stay immediate.
CREATE CONSTRAINT TRIGGER mgt185a_issued AFTER INSERT OR UPDATE OF status,lease_id,source OR DELETE ON public.invoices
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.mgt185a_refresh();
CREATE CONSTRAINT TRIGGER mgt185a_lines AFTER INSERT OR UPDATE OF charge_type,invoice_id OR DELETE ON public.invoice_lines
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.mgt185a_refresh();

-- A stale writer must roll back the whole bill, not silently lose a line while
-- still booking the full receivable. Also cover a draft or a reassigned bill.
CREATE FUNCTION app.mgt185a_guard_bill() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE target uuid; stopped boolean; held boolean;
BEGIN
  IF NOT app.mgt185a_enabled(NEW.org_id) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='invoice_lines' THEN
    -- Repairing an existing line in place cannot add a deposit. A transfer,
    -- conversion or increase must pass the guard on the destination bill.
    IF TG_OP='UPDATE' AND OLD.charge_type='deposit' AND NEW.amount_minor<=OLD.amount_minor
      AND (OLD.org_id,OLD.invoice_id)=(NEW.org_id,NEW.invoice_id) THEN RETURN NEW; END IF;
    -- B-124 locks both terminal states. Read status under the same parent
    -- lock as the lease id so restoring historical lines cannot issue a bill.
    SELECT i.lease_id, i.status IN ('void','written_off') INTO STRICT target, stopped FROM public.invoices i
      WHERE i.org_id=NEW.org_id AND i.id=NEW.invoice_id FOR UPDATE;
    IF stopped THEN RETURN NEW; END IF;
  ELSE
    -- Payments and status recalculation of an already issued bill remain legal.
    IF TG_OP='UPDATE' AND (OLD.status=NEW.status OR OLD.status NOT IN ('draft','void','written_off'))
      AND (OLD.org_id,OLD.lease_id,OLD.source)=(NEW.org_id,NEW.lease_id,NEW.source) THEN RETURN NEW; END IF;
    IF NEW.source!='move_in' AND NOT EXISTS (SELECT FROM public.invoice_lines il
      WHERE il.org_id=NEW.org_id AND il.invoice_id=NEW.id AND il.charge_type='deposit') THEN RETURN NEW; END IF;
    target := NEW.lease_id;
  END IF;
  SELECT l.deposit_hold IS NOT NULL INTO STRICT held FROM public.leases l
    WHERE l.org_id=NEW.org_id AND l.id=target FOR SHARE;
  IF held THEN RAISE EXCEPTION 'Deposit hold' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mgt185a_guard_bill() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER mgt185a_line BEFORE INSERT OR UPDATE ON public.invoice_lines
  FOR EACH ROW WHEN (NEW.charge_type='deposit') EXECUTE FUNCTION app.mgt185a_guard_bill();
CREATE TRIGGER mgt185a_invoice BEFORE INSERT OR UPDATE OF status,lease_id,org_id,source ON public.invoices
  FOR EACH ROW WHEN (NEW.status NOT IN ('void','written_off')) EXECUTE FUNCTION app.mgt185a_guard_bill();

-- The existing parent lock runs first. No new version (including replacements)
-- can start on a held lease. A sent version can still collect signatures.
CREATE FUNCTION app.mgt185a_signing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP='INSERT' OR (OLD.status='draft' AND NEW.status='sent') THEN
    IF EXISTS (SELECT FROM public.esign_cases c JOIN public.leases l ON l.org_id=c.org_id AND l.id=c.lease_id
      WHERE c.id=NEW.case_id AND app.mgt185a_enabled(l.org_id) AND l.deposit_hold IS NOT NULL) THEN
      RAISE EXCEPTION 'Held lease requires paper' USING ERRCODE='23514';
    END IF;
  ELSIF OLD.status IN ('sent','partially_signed') AND NEW.status='fully_signed' THEN
    -- Already sent at cutover. Require the matching final signer, creator and
    -- no-charge audit before activating. The normal B-001 trigger still requires
    -- its full invoice proof for any lease left pending, including missing proof.
    UPDATE public.leases l SET status='active',esign_status='fully_signed',signed_at=coalesce(l.signed_at,now())
    FROM public.esign_cases c
    WHERE c.id=NEW.case_id AND l.org_id=c.org_id AND l.id=c.lease_id AND app.mgt185a_enabled(l.org_id) AND l.deposit_hold IS NOT NULL
      AND l.status IN ('draft','pending_signature') AND l.esign_status!='imported'
      AND NOT EXISTS (SELECT FROM public.invoices i WHERE i.org_id=l.org_id AND i.lease_id=l.id
                      AND i.source='move_in' AND i.status IN ('draft','open','partially_paid','paid','written_off'))
      AND EXISTS (SELECT FROM public.esign_signature_images s
        WHERE s.version_id=NEW.id AND s.signer_id=auth.uid() AND s.xmin=pg_current_xact_id()::xid)
      AND EXISTS (SELECT FROM public.audit_log a WHERE a.org_id=l.org_id AND a.actor_user_id=auth.uid() AND a.xmin=pg_current_xact_id()::xid
        AND a.table_name='leases' AND a.row_id=l.id::text AND a.event_type='esign_lease_activated'
        AND a.new_row @> jsonb_build_object('case_id',c.id,'version_id',NEW.id,'case_creator_id',c.created_by,
          'invoice_id',NULL,'no_amount_due',true,'deposit_held',true));
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.mgt185a_signing() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER mgt185a_signing BEFORE INSERT OR UPDATE OF status ON public.esign_versions
  FOR EACH ROW EXECUTE FUNCTION app.mgt185a_signing();

-- Both full-bill planners must omit the amount BEFORE overflow checks. Use
-- the existing receipt branch (zero received means pending). Preserve the
-- reviewed definitions, including all MGT-170 rules, ACLs and search paths.
DO $patch$
DECLARE fn regprocedure; body text; amended text;
BEGIN
  fn := 'app.j32_full_bill_plan(uuid,uuid,date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)!='c2f3fe6088c9efd4929588c3e1af065b' THEN RAISE EXCEPTION 'scalar planner drift'; END IF;
  amended := replace(body, 'ELSIF v_receipt_rows = 0 THEN', 'ELSIF v_receipt_rows = 0 AND (l.deposit_hold IS NULL OR NOT app.mgt185a_enabled(p_org)) THEN');
  IF amended=body THEN RAISE EXCEPTION 'scalar deposit branch missing'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);

  fn := 'app.j32_full_bill_plans(uuid,uuid[],date,date)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)!='1819d4ea9fbbd5764584758d69c59799' THEN RAISE EXCEPTION 'batch planner drift'; END IF;
  amended := replace(body, 'WHEN rh.lease_id IS NULL THEN ''charge_deposit''',
    'WHEN rh.lease_id IS NULL AND NOT EXISTS (SELECT FROM public.leases x
                  WHERE x.org_id=l.org_id AND x.id=l.id AND x.deposit_hold IS NOT NULL AND app.mgt185a_enabled(p_org)) THEN ''charge_deposit''');
  IF amended=body THEN RAISE EXCEPTION 'batch deposit branch missing'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);

  fn := 'app.j32_plan_row(uuid,date,uuid,uuid,text,text,text,text,text,date,date,boolean,date,date,jsonb,numeric,uuid[],boolean,uuid,date,text)'::regprocedure;
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid=fn;
  IF md5(body)!='45af54890812eaec2edf80f532c5411f' THEN RAISE EXCEPTION 'plan row drift'; END IF;
END $patch$;

CREATE OR REPLACE FUNCTION app.j32_plan_row(p_org uuid, p_month date, p_lease uuid, p_property uuid, p_place text, p_tenant text, p_state text,
  p_reason text, p_currency text, p_start date, p_end date, p_first boolean, p_move_out date, p_due date, p_parts jsonb,
  p_total numeric, p_invoices uuid[], p_past_end boolean, p_payer uuid, p_move_in date, p_env text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE body jsonb;
BEGIN
  body := pg_catalog.jsonb_build_object('planVersion', 'full-bill-v1', 'orgId', p_org, 'environment', p_env, 'month', p_month, 'leaseId', p_lease, 'propertyId', p_property,
    'place', p_place, 'tenant', p_tenant, 'payerId', p_payer, 'state', p_state, 'reason', p_reason, 'currency', pg_catalog.btrim(p_currency),
    'periodStart', p_start, 'periodEnd', p_end, 'firstBill', p_first, 'moveInDate', p_move_in,
    'moveOutDate', p_move_out, 'dueDate', p_due, 'pastEndDate', p_past_end, 'parts', p_parts,
    'totalMinor', CASE WHEN p_state = 'unsupported' OR p_total IS NULL THEN NULL ELSE p_total::text END,
    'existingInvoiceIds', CASE WHEN p_invoices IS NULL THEN '[]'::jsonb ELSE pg_catalog.to_jsonb(p_invoices) END);
  -- Bind even a zero or covered hold to the digest. Ordinary JSON stays byte-identical.
  IF p_state='ready' AND EXISTS (SELECT FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease AND l.deposit_hold IS NOT NULL AND app.mgt185a_enabled(p_org)) THEN
    body := body || jsonb_build_object('depositHeld', true);
  END IF;
  RETURN body || pg_catalog.jsonb_build_object('digest', CASE WHEN p_state = 'ready'
    THEN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(body::text, 'UTF8')), 'hex') END);
END $$;

COMMIT;
