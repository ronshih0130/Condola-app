-- MGT-170-AC8: electricity that can't be taken over automatically, because the next lease starts inside its period, stays listed in
-- 退租結算, and staff add the tenant's part by hand. The line keeps its link to the registration, so one period is deducted once.
-- Signatures, rights and the automatic takeover (app.j32_postlease_offerable) stay as they are. The existing functions are patched
-- from their reviewed text and nothing changes if one of them differs. Undo: scripts/rollback/20261231235845_settlement_electricity_by_hand.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- The amount of a linked line was entered by staff, not taken from what it is linked to. Not only for electricity.
ALTER TABLE app.deposit_settlement_lines ADD COLUMN amount_by_hand boolean NOT NULL DEFAULT false;

-- What app.j32_postlease_offerable asks, and with p_by_hand also a period in which the next lease starts. All its other conditions stand.
CREATE FUNCTION app.j32_postlease_open(g app.j32_electricity_registrations,p_end date,p_by_hand boolean) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN NOT p_by_hand THEN app.j32_postlease_offerable(g,p_end)
 ELSE p_end IS NOT NULL AND g.period_start<=p_end AND g.amount_minor>0
 AND app.j32_registration_current(g) AND app.j32_registration_unbilled(g)
 AND NOT EXISTS (SELECT 1 FROM app.j32_electricity_registrations prior WHERE prior.org_id=g.org_id AND prior.id<>g.id
  AND app.j32_same_electricity_period(prior,g.allocation_line_id) AND app.j32_electricity_deducted(prior.org_id,prior.id))
 AND NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id=g.org_id
  AND il.allocation_line_id IS NOT NULL AND app.j32_same_electricity_period(g,il.allocation_line_id)) END
$$;
REVOKE ALL ON FUNCTION app.j32_postlease_open(app.j32_electricity_registrations,date,boolean) FROM PUBLIC,anon,authenticated,service_role;

DO $patch$
DECLARE fn regprocedure := 'app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '42d99852c29d748a09a6c2489eda1fb7' THEN RAISE EXCEPTION 'electricity by hand: app.j32_postlease_rows differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  'state',CASE WHEN p_draft IS NOT NULL THEN
    CASE WHEN EXISTS(SELECT 1 FROM app.deposit_settlement_lines x WHERE x.org_id=p_org AND x.settlement_id=p_settlement
     AND x.version_no=p_draft AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id) THEN 'added'
     ELSE 'unbilled' END$old$, $new$  'byHand',NOT app.j32_postlease_offerable(g,lease_end) AND (x.id IS NULL OR x.amount_by_hand OR NOT app.j32_electricity_deducted(g.org_id,g.id)),
  'allocationLineId',g.allocation_line_id,
  'deductedMinor',(SELECT sent.amount_minor::text FROM app.deposit_settlement_lines sent WHERE sent.org_id=p_org AND sent.settlement_id=p_settlement
   AND sent.version_no=p_sent AND sent.removed_at IS NULL AND sent.source_electricity_registration_id=g.id),
  'state',CASE WHEN p_draft IS NOT NULL THEN
    CASE WHEN x.id IS NOT NULL AND (x.amount_by_hand OR app.j32_postlease_offerable(g,lease_end) OR app.j32_electricity_deducted(g.org_id,g.id)) THEN 'added'
     ELSE 'unbilled' END$new$);
  amended := replace(amended, $old$ JOIN public.utility_allocation_lines al ON al.org_id=g.org_id AND al.id=g.allocation_line_id
 WHERE g.org_id=p_org AND g.lease_id=p_lease AND btrim(g.currency)=settlement_currency
  AND (app.j32_postlease_offerable(g,lease_end) OR$old$, $new$ JOIN public.utility_allocation_lines al ON al.org_id=g.org_id AND al.id=g.allocation_line_id
 LEFT JOIN app.deposit_settlement_lines x ON x.org_id=p_org AND x.settlement_id=p_settlement
  AND x.version_no=coalesce(p_draft,p_sent) AND x.removed_at IS NULL AND x.source_electricity_registration_id=g.id
 WHERE g.org_id=p_org AND g.lease_id=p_lease AND btrim(g.currency)=settlement_currency
  AND (app.j32_postlease_open(g,lease_end,true) OR$new$);
  IF md5(amended) <> 'a48177e6faa1e84a3f204d6261a389e6' THEN RAISE EXCEPTION 'electricity by hand: app.j32_postlease_rows was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '5b15f6a11ee83c5442f7e31cffc929b8' THEN RAISE EXCEPTION 'electricity by hand: app.b011_edit_draft differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'registration',p_line,'expectedRevision',p_expected_revision::text);$old$, $new$'registration',p_line,'expectedRevision',p_expected_revision::text)
   || CASE WHEN p_amount_minor IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('category',cat,'amount',p_amount_minor::text,'note',note) END;$new$);
  amended := replace(amended, $old$   source_lease_charge_id,source_electricity_registration_id,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,x.source_electricity_registration_id,$old$, $new$   source_lease_charge_id,source_electricity_registration_id,amount_by_hand,prior_amount_minor,created_by,version_no,copied_from_line_id)
  SELECT x.org_id,x.lease_id,x.settlement_id,x.seq,x.item_key,x.amount_minor,x.currency,x.reason,x.source_lease_charge_id,x.source_electricity_registration_id,x.amount_by_hand,$new$);
  amended := replace(amended, $old$   IF g.id IS NULL OR g.amount_minor<=0
    OR NOT coalesce(app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))),false)$old$, $new$   IF g.id IS NULL OR g.amount_minor<=0
    OR (p_amount_minor IS NOT NULL AND (p_amount_minor NOT BETWEEN 1 AND 1000000000000000 OR cat IS NULL
     OR char_length(cat) NOT BETWEEN 1 AND 180 OR char_length(note)>4000))
    OR NOT coalesce(app.j32_postlease_open(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org)),p_amount_minor IS NOT NULL),false)$new$);
  amended := replace(amended, $old$   cat:='電費';
   note:=to_char($old$, $new$   IF p_amount_minor IS NULL THEN
   cat:='電費';
   note:=to_char($new$);
  amended := replace(amended, $old$AND al.id=g.allocation_line_id))||' 度' END;
$old$, $new$AND al.id=g.allocation_line_id))||' 度' END;
   END IF;
$new$);
  amended := replace(amended, $old$    source_electricity_registration_id,created_by,version_no)
   VALUES(p_org,p_lease,h.id,next_seq,cat,g.amount_minor,h.currency,note,g.id,a.actor,v)$old$, $new$    source_electricity_registration_id,amount_by_hand,created_by,version_no)
   VALUES(p_org,p_lease,h.id,next_seq,cat,coalesce(p_amount_minor,g.amount_minor),h.currency,note,g.id,p_amount_minor IS NOT NULL,a.actor,v)$new$);
  amended := replace(amended, $old$'amountMinor',g.amount_minor::text,'note',note,'version',v,'revision',rev,'sourceElectricityRegistrationId',g.id);$old$, $new$'amountMinor',coalesce(p_amount_minor,g.amount_minor)::text,'note',note,'version',v,'revision',rev,'sourceElectricityRegistrationId',g.id);$new$);
  amended := replace(amended, $old$reason=note, source_lease_charge_id=p_source_charge,
$old$, $new$reason=note, source_lease_charge_id=p_source_charge,
     amount_by_hand=ln.amount_by_hand OR (ln.source_electricity_registration_id IS NOT NULL AND ln.amount_minor<>p_amount_minor),
$new$);
  IF md5(amended) <> 'b694fd2af6b61746985c69e100549695' THEN RAISE EXCEPTION 'electricity by hand: app.b011_edit_draft was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '48f1349883b8e2df5acf8d186141b07b' THEN RAISE EXCEPTION 'electricity by hand: app.b011_send differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$NOT coalesce(app.j32_postlease_offerable(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))),false)$old$, $new$NOT coalesce(app.j32_postlease_open(g,app.j32_postlease_end(p_org,p_lease,
       (SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org)),x.amount_by_hand),false)$new$);
  IF md5(amended) <> '83fa9626249830246cb8cda29786d712' THEN RAISE EXCEPTION 'electricity by hand: app.b011_send was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
