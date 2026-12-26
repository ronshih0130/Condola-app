-- MGT-201-AC9/AC10. The form and the locked save use the same test for the first bill.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Only the capture owner can keep the first-period calculation in step with the rent.
DO $check$
BEGIN
  IF (SELECT pg_get_userbyid(proowner) FROM pg_catalog.pg_proc
      WHERE oid='app.b008_capture_first_period(uuid,boolean)'::regprocedure) IS DISTINCT FROM current_user THEN
    RAISE EXCEPTION 'MGT-201 requires the first-period capture owner';
  END IF;
END $check$;

CREATE FUNCTION app.mgt201_paper_bill(p_org uuid, p_lease uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE l record; i public.invoices; period date; why text;
BEGIN
  SELECT a.first_period_basis, a.start_date, (statement_timestamp() AT TIME ZONE p.timezone)::date AS today INTO l
    FROM public.leases a JOIN public.properties p ON p.org_id=a.org_id AND p.id=a.property_id
    WHERE a.org_id=p_org AND a.id=p_lease AND a.status='active' AND a.rent_frequency='monthly'
      AND a.esign_status IN ('fully_signed','not_sent')
      AND EXISTS (SELECT FROM app.lease_paper_contracts c WHERE c.org_id=p_org AND c.lease_id=p_lease);
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT * INTO i FROM public.invoices b WHERE b.org_id=p_org AND b.lease_id=p_lease AND b.status<>'void' LIMIT 1;
  IF NOT FOUND THEN RETURN '{"bill":null}'::jsonb; END IF;
  IF EXISTS (SELECT FROM public.invoices b WHERE b.org_id=p_org AND b.lease_id=p_lease AND b.status<>'void' AND b.id<>i.id) THEN
    RETURN '{"bill":{"state":"several"}}'::jsonb;
  END IF;

  period := date_trunc('month',coalesce(i.period_start,i.due_date)::timestamp)::date;
  IF i.paid_minor>0 OR EXISTS (SELECT FROM public.payment_allocations a JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id
      WHERE a.org_id=p_org AND a.invoice_id=i.id AND (p.status IN ('confirmed','reversed') OR p.confirmed_at IS NOT NULL)) THEN
    why := 'paid';
  ELSIF EXISTS (SELECT FROM public.payments p WHERE p.org_id=p_org AND p.lease_id=p_lease AND p.status='submitted') THEN
    why := 'reported';
  ELSIF i.deposit_settled_minor<>0 OR i.has_sent_deduction OR EXISTS (
      SELECT FROM app.deposit_settlement_lines x JOIN app.deposit_settlement_records h
        ON h.org_id=x.org_id AND h.lease_id=x.lease_id AND h.id=x.settlement_id
      WHERE x.org_id=p_org AND x.lease_id=p_lease AND x.source_invoice_id=i.id AND x.removed_at IS NULL
        AND (x.version_no=h.draft_version OR x.version_no<=h.sent_version)) THEN
    why := 'deducted';
  ELSIF EXISTS (SELECT FROM public.owner_statements s WHERE s.org_id=p_org AND s.id=i.owner_statement_id AND s.status='issued') THEN
    why := 'statement';
  ELSIF EXISTS (SELECT FROM public.month_closes m WHERE m.org_id=p_org AND m.period_month>=period) THEN
    why := 'closed';
  ELSIF i.source NOT IN ('move_in','recurring') OR i.einvoice_status IN ('issued','allowance_issued')
      OR EXISTS (SELECT FROM public.invoice_lines il WHERE il.org_id=p_org AND il.invoice_id=i.id AND il.charge_type NOT IN ('rent','deposit'))
      OR EXISTS (SELECT FROM public.payment_allocations a WHERE a.org_id=p_org AND a.invoice_id=i.id) THEN
    why := 'charges';
  ELSIF i.source='recurring' THEN
    why := 'preview';
  -- A stop requires a positive balance. A move-in bill can only be made for the starting month.
  ELSIF i.status<>'open' OR i.total_minor<=0 OR i.period_start IS NULL OR period<>date_trunc('month',l.start_date::timestamp)::date THEN
    why := 'charges';
  END IF;
  IF why IS NOT NULL THEN
    RETURN jsonb_build_object('bill',jsonb_build_object('state','kept','month',to_char(period,'YYYY-MM'),'why',why));
  END IF;
  RETURN jsonb_build_object('bill',jsonb_build_object('state','own','invoiceId',i.id,'month',to_char(period,'YYYY-MM'),
    'totalMinor',i.total_minor,'dueOn',l.today+7,'basis',l.first_period_basis,
    'depositPaidMinor',(SELECT d.paid FROM app.mgt224_first_bill_deposit(p_org,p_lease) d)));
END $$;
REVOKE ALL ON FUNCTION app.mgt201_paper_bill(uuid,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt201_paper_bill(uuid,uuid) TO service_role;

-- The caller holds owner months, monthly rent, payment reports, the lease, signing rows and the bill.
-- A refusal returns false before any write. A missing audit row or posting aborts the whole correction.
CREATE FUNCTION app.mgt201_correct_paper(p_org uuid, p_lease uuid, p_rent bigint, p_deposit bigint, p_months numeric,
  p_end date, p_due integer, p_override text, p_invoice uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor uuid := auth.uid(); request text := current_setting('app.request_id',true);
  v_reason text := current_setting('app.change_reason',true); paper jsonb; i public.invoices;
  stop_id uuid := gen_random_uuid(); marker text := 'MGT-201'; period date;
  stop_reason text := left(btrim(v_reason),500);
BEGIN
  IF p_org::text IS DISTINCT FROM current_setting('app.active_org_id',true) OR actor IS NULL
    OR coalesce(request,'') !~ '^mgt201:[0-9a-fA-F-]{36}:[0-9a-f]{64}(:warn)?$'
    OR char_length(btrim(coalesce(v_reason,''))) NOT BETWEEN 1 AND 2000
    OR NOT EXISTS (SELECT FROM public.organizations o
      JOIN public.organizations live ON live.id=coalesce(o.live_org_id,o.id) AND live.environment='live'
      JOIN public.org_members m ON m.org_id=live.id AND m.user_id=actor AND m.status='active' AND m.role='admin'
      WHERE o.id=p_org AND o.environment::text=current_setting('app.env',true) AND NOT app.b056_member_paused(m.org_id,actor)
        AND NOT (app.b017_enabled(m.org_id) AND EXISTS (SELECT FROM app.b017_assignments a
          WHERE a.org_id=m.org_id AND a.user_id=actor AND a.role_id IS NOT NULL))) THEN
    RAISE EXCEPTION 'MGT-201: correction unavailable' USING ERRCODE='42501';
  END IF;

  PERFORM 1 FROM public.leases WHERE org_id=p_org AND id=p_lease
    AND (p_invoice IS NULL OR (rent_amount_minor,deposit_amount_minor) IS DISTINCT FROM (p_rent,p_deposit)) FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_invoice IS NOT NULL THEN
    SELECT * INTO i FROM public.invoices WHERE org_id=p_org AND lease_id=p_lease AND id=p_invoice FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
  END IF;
  paper := app.mgt201_paper_bill(p_org,p_lease);
  IF paper IS NULL OR EXISTS (SELECT FROM public.esign_cases c JOIN public.esign_versions v ON v.case_id=c.id
       WHERE c.org_id=p_org AND c.lease_id=p_lease AND (v.status IN ('fully_signed','superseded') OR v.completed_at IS NOT NULL
         OR (v.status IN ('sent','partially_signed') AND coalesce(v.state->>'halted','')='' AND (v.sign_by IS NULL OR v.sign_by>clock_timestamp()))))
     OR EXISTS (SELECT FROM app.deposit_settlement_versions d WHERE d.org_id=p_org AND d.lease_id=p_lease)
     OR EXISTS (SELECT FROM public.leases n WHERE n.org_id=p_org AND n.previous_lease_id=p_lease) THEN
    RETURN false;
  END IF;
  IF p_invoice IS NOT NULL THEN
    IF paper #>> '{bill,invoiceId}' IS DISTINCT FROM p_invoice::text THEN RETURN false; END IF;
    IF NOT EXISTS (SELECT FROM public.ledger_transactions t WHERE t.org_id=p_org AND t.lease_id=p_lease
        AND t.id=i.ledger_transaction_id AND t.kind='invoice' AND t.source_table='invoices' AND t.source_id=i.id) THEN
      RAISE EXCEPTION 'MGT-201: missing first bill posting';
    END IF;
    -- Remove the old bill before the deposit stamp inspects the corrected agreement.
    -- The stop has its own command id. Staff who may read stops see the administrator's reason there; the bill's audit row and
    -- the reversal carry only the marker.
    PERFORM set_config('app.change_reason',marker,true);
    period := date_trunc('month',i.period_start::timestamp)::date;
    INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome,result)
      VALUES (p_org,actor,stop_id,p_lease,period,'void',encode(sha256(convert_to(stop_reason,'UTF8')),'hex'),ARRAY[i.id],'stopped',
        jsonb_build_object('status','stopped','kind','void','invoices',1,'amountMinor',i.balance_minor::text));
    INSERT INTO app.b124_invoice_stops(org_id,lease_id,invoice_id,bill_month,actor_id,request_id,kind,reason,amount_minor,currency,tx_id)
      VALUES (p_org,p_lease,i.id,period,actor,stop_id,'void',stop_reason,i.balance_minor,i.currency,txid_current());
    UPDATE public.invoices SET status='void', void_reason='b124:stopped', voided_at=clock_timestamp()
      WHERE org_id=p_org AND lease_id=p_lease AND id=i.id;
    PERFORM public.post_reversal(i.ledger_transaction_id,marker);
    PERFORM set_config('app.change_reason',v_reason,true);
  END IF;

  UPDATE public.leases SET rent_amount_minor=p_rent, deposit_amount_minor=p_deposit, deposit_months=p_months,
    end_date=p_end, due_day=p_due, updated_at=now(),
    first_period_basis=first_period_basis || jsonb_build_object('monthlyRentMinor',p_rent,'endDate',p_end),
    deposit_override_reason=CASE WHEN p_override IS NOT NULL THEN p_override ELSE deposit_override_reason END,
    deposit_overridden_by=CASE WHEN p_override IS NOT NULL THEN actor ELSE deposit_overridden_by END,
    deposit_overridden_at=CASE WHEN p_override IS NOT NULL THEN clock_timestamp() ELSE deposit_overridden_at END
    WHERE org_id=p_org AND id=p_lease;
  PERFORM set_config('app.change_reason','',true);
  IF NOT EXISTS (SELECT FROM public.audit_log a WHERE a.org_id=p_org AND a.table_name='leases' AND a.row_id=p_lease::text
      AND a.action='update' AND a.actor_user_id=actor AND a.request_id=request AND a.reason=v_reason
      AND a.xmin=pg_current_xact_id()::xid) THEN
    RAISE EXCEPTION 'MGT-201: missing correction' USING ERRCODE='42501';
  END IF;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION app.mgt201_correct_paper(uuid,uuid,bigint,bigint,numeric,date,integer,text,uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.mgt201_correct_paper(uuid,uuid,bigint,bigint,numeric,date,integer,text,uuid) TO service_role;
COMMIT;
