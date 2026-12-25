-- MGT-236 (Ron 2026-12-24, order A): what a sent deposit settlement takes counts in the owner's report by itself, when the company holds the
-- deposit. Rent as rent with the management fee, electricity, other charges and costs the owner bore without it, what the company bore not at
-- all. When the money doesn't cover every deduction, the rent comes first, then the owner's other lines, the company's own last.
-- Nothing is written to payments or the ledger. Entries are only added; which report took how much stands beside them, so an entry waits
-- until an issued report really holds it, also when the app version before this one issues a report in between.
-- A version sent by that app version answers none of the new questions (owner_known stays false) and counts nothing by itself (AC9).
-- The changed functions are patched from their reviewed text; nothing changes if one of them differs.
-- Undo: scripts/rollback/20261231235860_deposit_in_owner_report.sql
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- AC3: what a typed deduction is for. AC11: who holds the deposit now, when the receipts don't say it.
ALTER TABLE app.deposit_settlement_lines
  ADD COLUMN owner_part text CONSTRAINT b011_line_owner_part CHECK (owner_part IN ('rent','owner','company')),
  ADD COLUMN owner_share jsonb; -- of a bill, when the version is sent: which part of its charges the deduction paid
ALTER TABLE app.deposit_settlement_records
  ADD COLUMN keeper_answer text CONSTRAINT b011_keeper_answer CHECK (keeper_answer IN ('company','owner'));
ALTER TABLE app.deposit_settlement_versions
  ADD COLUMN keeper text CONSTRAINT b011_version_keeper CHECK (keeper IN ('company','owner')),
  ADD COLUMN keeper_answer text CONSTRAINT b011_version_keeper_answer CHECK (keeper_answer IN ('company','owner')),
  ADD COLUMN owner_known boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT b011_version_owner_known CHECK (NOT owner_known OR keeper IS NOT NULL);

-- Who received the money of an entry under 租客應補. Empty = the company.
ALTER TABLE app.deposit_settlement_topups
  ADD COLUMN collector text CONSTRAINT b011_topup_collector CHECK (collector IN ('company','owner'));

ALTER TABLE app.deposit_settlement_revisions DROP CONSTRAINT b011_revision_operation;
ALTER TABLE app.deposit_settlement_revisions ADD CONSTRAINT b011_revision_operation CHECK (operation IN ('open','save_line','remove_line','set_deposit',
  'begin_correction','send','record_refund','record_topup','attach_evidence','add_line','update_line','record_deposit_receipt','correct_deposit_receipt',
  'void_deposit_receipt','refresh_deposit','cancel_correction','detach_evidence','restore_evidence','add_electricity','add_bill','set_keeper'));
ALTER TABLE app.b011_requests DROP CONSTRAINT b011_requests_op_check;
ALTER TABLE app.b011_requests ADD CONSTRAINT b011_requests_op_check CHECK (op IN ('open','save_line','remove_line','set_deposit','begin_correction','send',
  'record_refund','record_topup','prepare_evidence','attach_evidence','record_deposit_receipt','correct_deposit_receipt','void_deposit_receipt',
  'refresh_deposit','prepare_receipt_proof','cancel_correction','detach_evidence','restore_evidence','prepare_refund_proof','add_electricity','add_bill',
  'set_keeper'));

-- The fee that comes back at the rate it was taken with can be more than this month's fee (case 3d with less rent). Like an owner's credit, it
-- then counts in full.
ALTER TABLE app.owner_statement_offsets DROP CONSTRAINT owner_statement_offsets_check;
ALTER TABLE app.owner_statement_offsets ADD CONSTRAINT owner_statement_offsets_check CHECK ((assessed_minor >= 0 AND applied_minor BETWEEN 0 AND assessed_minor)
  OR (assessed_minor < 0 AND applied_minor = assessed_minor));

-- What counts for the owners of a property because of a settlement: one row for each change, never changed again.
CREATE TABLE app.deposit_report_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  org_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  settlement_id uuid NOT NULL,
  version_no int NOT NULL CHECK (version_no > 0),
  topup_id uuid, -- the entry under 租客應補 that caused it; NULL = the sending of the version
  before_release boolean NOT NULL DEFAULT false, -- what an older version took: known, but in no report (AC9)
  property_id uuid NOT NULL,
  source_id uuid NOT NULL, -- the bill, the registered electricity, or the first version of a typed line
  invoice_id uuid,
  kind text NOT NULL CHECK (kind IN ('rent','utility','other','cost')),
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  currency char(3) NOT NULL REFERENCES public.currencies (code),
  reverses_id uuid, -- the entry this one takes back
  collector text NOT NULL CHECK (collector IN ('company','owner')), -- who received the money, as a payment of the lease stores it
  owner_ids uuid[] NOT NULL, -- whose reports have it; empty when nobody was recorded as the owner that day (AC13)
  counted_on date NOT NULL,
  first_month date NOT NULL CHECK (extract(day FROM first_month) = 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, id),
  CHECK ((amount_minor < 0) = (reverses_id IS NOT NULL)),
  FOREIGN KEY (org_id, lease_id, settlement_id) REFERENCES app.deposit_settlement_records (org_id, lease_id, id),
  FOREIGN KEY (org_id, property_id) REFERENCES public.properties (org_id, id),
  FOREIGN KEY (org_id, lease_id, invoice_id) REFERENCES public.invoices (org_id, lease_id, id),
  FOREIGN KEY (org_id, reverses_id) REFERENCES app.deposit_report_entries (org_id, id)
);
CREATE INDEX deposit_report_entries_settlement ON app.deposit_report_entries (org_id, settlement_id, seq);
CREATE INDEX deposit_report_entries_property ON app.deposit_report_entries (org_id, property_id, first_month);
CREATE INDEX deposit_report_entries_reverses ON app.deposit_report_entries (org_id, reverses_id) WHERE reverses_id IS NOT NULL;

-- What a report, or a corrected version of it, took of an entry. Zero: it stood there open and no rent was left to take it from.
CREATE TABLE app.deposit_report_offsets (
  org_id uuid NOT NULL,
  statement_id uuid NOT NULL,
  version_id uuid,
  entry_id uuid NOT NULL,
  amount_minor bigint NOT NULL,
  from_earlier boolean NOT NULL DEFAULT false, -- it takes back rent of an earlier report (AC12)
  fee_back_minor bigint NOT NULL DEFAULT 0 CHECK (fee_back_minor >= 0 AND (from_earlier OR fee_back_minor = 0)),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, entry_id, statement_id, version_id),
  FOREIGN KEY (org_id, statement_id) REFERENCES public.owner_statements (org_id, id),
  FOREIGN KEY (org_id, statement_id, version_id) REFERENCES app.b014_statement_versions (org_id, statement_id, id),
  FOREIGN KEY (org_id, entry_id) REFERENCES app.deposit_report_entries (org_id, id)
);
CREATE INDEX deposit_report_offsets_statement ON app.deposit_report_offsets (org_id, statement_id);

-- AC12: staff collected from the owner what was still to be taken back. It moves no money, and no later report takes it.
CREATE TABLE app.deposit_report_collections (
  org_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  owner_contact_id uuid NOT NULL,
  rent_minor bigint NOT NULL CHECK (rent_minor > 0),
  fee_back_minor bigint NOT NULL CHECK (fee_back_minor BETWEEN 0 AND rent_minor),
  collected_on date NOT NULL,
  note text NOT NULL CHECK (note = btrim(note) AND length(note) BETWEEN 1 AND 500),
  request_id uuid NOT NULL,
  actor_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, request_id, entry_id, owner_contact_id),
  FOREIGN KEY (org_id, entry_id) REFERENCES app.deposit_report_entries (org_id, id),
  FOREIGN KEY (org_id, owner_contact_id) REFERENCES public.contacts (org_id, id)
);
CREATE INDEX deposit_report_collections_entry ON app.deposit_report_collections (org_id, entry_id);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['deposit_report_entries','deposit_report_offsets','deposit_report_collections'] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON app.%I FROM PUBLIC, anon, authenticated, service_role', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON app.%I FOR EACH ROW EXECUTE FUNCTION app.b014_history_immutable()', t || '_no_change', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE TRUNCATE ON app.%I FOR EACH STATEMENT EXECUTE FUNCTION app.b014_history_immutable()', t || '_no_truncate', t);
  END LOOP;
END $tables$;

-- ROWS, here and below: without it the database expects 1,000 rows from each function, whatever is there. Two that return one row each, joined,
-- then look like a million, and a PostgreSQL that compiles costly statements first (JIT) spends seconds on a small one.
-- Where an amount lands on a bill, charge by charge, when p_from was paid on it before: the order and the netted electricity credits of an
-- ordinary payment (attributePaymentBig in src/server/owner-net-ledger-rules.ts). A part that finds no charge is left out.
CREATE FUNCTION app.b011_bill_parts(p_org uuid,p_invoice uuid,p_from bigint,p_amount bigint) RETURNS TABLE(part int,kind text,amount_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 5 SET search_path=pg_catalog,pg_temp AS $$
 WITH charges AS (
  SELECT il.charge_type::text AS charge,il.amount_minor AS amount,il.line_no,il.id,
   il.charge_type='credit' AND il.description LIKE '沖銷電費%' AS power_credit
  FROM public.invoice_lines il WHERE il.org_id=p_org AND il.invoice_id=p_invoice
 ), credit AS (SELECT greatest(coalesce(-sum(c.amount) FILTER (WHERE c.power_credit),0),0) AS total FROM charges c
 ), netted AS (
  SELECT c.charge,c.line_no,c.id,coalesce(array_position(ARRAY['rent','add_on','late_fee','one_off','maintenance','utility','deposit','adjustment','credit'],c.charge),0) AS turn,
   greatest(c.amount,0)-CASE WHEN c.charge='utility' THEN least(greatest(c.amount,0),greatest(k.total-coalesce(sum(greatest(c.amount,0)) OVER (PARTITION BY c.charge
     ORDER BY c.line_no,c.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0),0)) ELSE 0 END AS amount
  FROM charges c CROSS JOIN credit k WHERE NOT c.power_credit
 ), placed AS (
  SELECT n.charge,n.amount,row_number() OVER w AS part,sum(n.amount) OVER w-n.amount AS before FROM netted n WINDOW w AS (ORDER BY n.turn,n.line_no,n.id)
 )
 SELECT p.part::int,CASE p.charge WHEN 'rent' THEN 'rent' WHEN 'utility' THEN 'utility' WHEN 'deposit' THEN 'none' ELSE 'other' END,
  (least(p.before+p.amount,p_from::numeric+p_amount)-greatest(p.before,p_from))::bigint
 FROM placed p WHERE least(p.before+p.amount,p_from::numeric+p_amount)>greatest(p.before,p_from) ORDER BY p.part
$$;
REVOKE ALL ON FUNCTION app.b011_bill_parts(uuid,uuid,bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- Which part of its bill a deduction pays. It is stored when the version is sent and stays with the line through corrections: a smaller amount
-- keeps the first part of it, a larger one adds the bill's next part. The place on the bill is what payments had paid before.
CREATE FUNCTION app.b011_bill_share(l app.deposit_settlement_lines) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE src app.deposit_settlement_lines; prior jsonb:='[]'; answer jsonb; place bigint; taken bigint:=0;
BEGIN
 IF l.source_invoice_id IS NULL OR l.owner_share IS NOT NULL THEN RETURN l.owner_share; END IF;
 SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=l.copied_from_line_id AND x.source_invoice_id=l.source_invoice_id;
 IF src.id IS NOT NULL THEN
  prior:=app.b011_bill_share(src); taken:=src.amount_minor;
  IF l.amount_minor<=taken THEN
   SELECT coalesce(jsonb_agg(jsonb_build_object('kind',q.kind,'amount',least(q.amount,l.amount_minor-q.before)::text) ORDER BY q.ord) FILTER (WHERE q.before<l.amount_minor),'[]') INTO answer
   FROM (SELECT p.ord,p.part->>'kind' AS kind,(p.part->>'amount')::bigint AS amount,
     coalesce(sum((p.part->>'amount')::bigint) OVER (ORDER BY p.ord ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS before
    FROM jsonb_array_elements(prior) WITH ORDINALITY p(part,ord)) q;
   RETURN answer;
  END IF;
 END IF;
 SELECT coalesce(sum(a.amount_minor),0) INTO place FROM public.payment_allocations a JOIN public.payments p ON p.org_id=a.org_id AND p.id=a.payment_id
  WHERE a.org_id=l.org_id AND a.invoice_id=l.source_invoice_id AND p.status='confirmed' AND NOT p.is_deposit AND p.confirmed_at<coalesce((SELECT v.sent_at
   FROM app.deposit_settlement_versions v WHERE v.settlement_id=l.settlement_id AND v.version_no=l.version_no),'infinity');
 SELECT prior||coalesce(jsonb_agg(jsonb_build_object('kind',b.kind,'amount',b.amount_minor::text) ORDER BY b.part),'[]')
  INTO answer FROM app.b011_bill_parts(l.org_id,l.source_invoice_id,place+taken,l.amount_minor-taken) b;
 RETURN answer;
END $$;
REVOKE ALL ON FUNCTION app.b011_bill_share(app.deposit_settlement_lines) FROM PUBLIC,anon,authenticated,service_role;

-- Every deduction of a version in Ron's order: first the rent, then what else is the owner's, last the company's own (kind 'none'); within a
-- group as in the settlement. starts_minor: what stands before it, so the money that has arrived can be laid along that order. A typed line
-- that an older version sent without an answer takes the answer its copy has in the next version; without one it counts for nothing.
CREATE FUNCTION app.b011_owner_parts(p_settlement uuid,p_version integer)
 RETURNS TABLE(line_id uuid,source_id uuid,invoice_id uuid,kind text,amount_minor bigint,starts_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 20 SET search_path=pg_catalog,pg_temp AS $$
 WITH RECURSIVE line AS (
  SELECT x AS l,x.id,x.seq,x.copied_from_line_id FROM app.deposit_settlement_lines x WHERE x.settlement_id=p_settlement AND x.version_no=p_version AND x.removed_at IS NULL
 ), chain AS (
  SELECT line.id AS line_id,line.id AS at,line.copied_from_line_id AS next FROM line
  UNION ALL SELECT c.line_id,s.id,s.copied_from_line_id FROM chain c JOIN app.deposit_settlement_lines s ON s.id=c.next
 ), part AS (
  SELECT line.id AS line_id,coalesce((line.l).source_invoice_id,(line.l).source_electricity_registration_id,c.at) AS source_id,(line.l).source_invoice_id AS invoice_id,
   line.seq,k.ord,k.kind,k.amount,CASE k.kind WHEN 'rent' THEN 1 WHEN 'none' THEN 3 ELSE 2 END AS grp
  FROM line JOIN chain c ON c.line_id=line.id AND c.next IS NULL
  CROSS JOIN LATERAL (
   SELECT p.ord,p.part->>'kind' AS kind,(p.part->>'amount')::bigint AS amount
    FROM jsonb_array_elements(app.b011_bill_share(line.l)) WITH ORDINALITY p(part,ord) WHERE (line.l).source_invoice_id IS NOT NULL
   UNION ALL
   SELECT 1,CASE WHEN (line.l).source_electricity_registration_id IS NOT NULL THEN 'utility' ELSE CASE coalesce((line.l).owner_part,(SELECT n.owner_part
      FROM app.deposit_settlement_lines n WHERE n.settlement_id=p_settlement AND n.version_no=p_version+1 AND n.copied_from_line_id=line.id))
      WHEN 'rent' THEN 'rent' WHEN 'owner' THEN 'cost' ELSE 'none' END END,(line.l).amount_minor WHERE (line.l).source_invoice_id IS NULL
  ) k
 ), laid AS (
  SELECT part.*,sum(part.amount) OVER (ORDER BY part.grp,part.seq,part.ord ROWS UNBOUNDED PRECEDING)-part.amount AS before FROM part
 )
 SELECT laid.line_id,laid.source_id,laid.invoice_id,laid.kind,laid.amount,laid.before::bigint
 FROM laid ORDER BY laid.grp,laid.seq,laid.ord
$$;
REVOKE ALL ON FUNCTION app.b011_owner_parts(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;

-- The money of a settlement that is still there, by where it came from: the deposit first, then each entry under 租客應補, in the order recorded.
-- A refund is paid out of the money that was there then, the newest first. Paid out more than there was (the deposit was corrected afterwards):
-- what comes next makes up for it.
CREATE FUNCTION app.b011_money_left(p_settlement uuid,p_deposit bigint) RETURNS TABLE(turn integer,topup_id uuid,collector text,amount_minor numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER ROWS 5 SET search_path=pg_catalog,pg_temp AS $$
DECLARE e record; ids uuid[]:=ARRAY[NULL::uuid]; who text[]:=ARRAY[NULL::text]; rest numeric[]:=ARRAY[p_deposit::numeric]; short numeric:=0; part numeric;
BEGIN
 FOR e IN SELECT x.* FROM (
   SELECT t.id,true AS arrived,coalesce(t.collector,'company') AS collector,t.amount_minor::numeric AS amount,t.created_at FROM app.deposit_settlement_topups t WHERE t.settlement_id=p_settlement
   UNION ALL SELECT p.id,false,NULL,p.amount_minor,p.reported_at FROM app.deposit_settlement_payments p WHERE p.settlement_id=p_settlement AND p.direction='refund') x
  ORDER BY x.created_at,x.arrived DESC,x.id
 LOOP
  IF e.arrived THEN
   part:=least(short,e.amount); short:=short-part;
   ids:=ids||e.id; who:=who||e.collector; rest:=rest||(e.amount-part);
  ELSE
   short:=short+e.amount;
   FOR i IN REVERSE cardinality(rest)..1 LOOP
    part:=least(short,rest[i]); short:=short-part; rest[i]:=rest[i]-part;
   END LOOP;
  END IF;
 END LOOP;
 RETURN QUERY SELECT u.ord::integer,u.id,u.collector,u.amount FROM unnest(ids,who,rest) WITH ORDINALITY u(id,collector,amount,ord) WHERE u.amount>0 ORDER BY u.ord;
END $$;
REVOKE ALL ON FUNCTION app.b011_money_left(uuid,bigint) FROM PUBLIC,anon,authenticated,service_role;

-- AC4, AC1a, AC1b: what of a version counts for the owner with the money that has arrived. The deposit covers the lines first, then each entry
-- under 租客應補 in the order it was recorded; a refund takes the last money away (app.b011_money_left). Without a collector: the owner holds that deposit, it counts nowhere.
-- p_deposit: of a draft, the deposit it stands on.
CREATE FUNCTION app.b011_owner_target(p_settlement uuid,p_version integer,p_deposit bigint,p_keeper text)
 RETURNS TABLE(line_id uuid,source_id uuid,invoice_id uuid,kind text,collector text,amount_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 20 SET search_path=pg_catalog,pg_temp AS $$
 WITH slice AS (
  SELECT CASE WHEN m.topup_id IS NULL THEN CASE WHEN p_keeper='company' THEN 'company' END ELSE m.collector END AS collector,
   sum(m.amount_minor) OVER w-m.amount_minor AS a,sum(m.amount_minor) OVER w AS b
  FROM app.b011_money_left(p_settlement,p_deposit) m WINDOW w AS (ORDER BY m.turn ROWS UNBOUNDED PRECEDING)
 )
 SELECT p.line_id,p.source_id,p.invoice_id,p.kind,s.collector,sum(least(p.starts_minor+p.amount_minor,s.b)-greatest(p.starts_minor,s.a))::bigint
 FROM app.b011_owner_parts(p_settlement,p_version) p JOIN slice s ON least(p.starts_minor+p.amount_minor,s.b)>greatest(p.starts_minor,s.a)
 WHERE p.kind<>'none'
 GROUP BY p.line_id,p.source_id,p.invoice_id,p.kind,s.collector
$$;
REVOKE ALL ON FUNCTION app.b011_owner_target(uuid,integer,bigint,text) FROM PUBLIC,anon,authenticated,service_role;

-- AC1, AC11: who holds the deposit. A stored "owner" counts only when somebody had chosen it by then; one receipt without a choice, or two
-- with different keepers, and staff are asked. AC1a: without any recorded deposit nobody holds one, and what the tenant pays afterwards
-- counts like a payment of the bill, so nothing is asked.
CREATE FUNCTION app.b011_keeper(p_org uuid,p_lease uuid,p_answer text) RETURNS TABLE(keeper text,ask text)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 1 SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN r.n=0 THEN 'company' WHEN r.unknown=0 AND r.first=r.last THEN r.first ELSE p_answer END,
  CASE WHEN r.n=0 OR (r.unknown=0 AND r.first=r.last) THEN NULL WHEN r.unknown>0 THEN 'missing' ELSE 'different' END
 FROM (SELECT count(*) AS n,count(*) FILTER (WHERE k.custodian IS NULL) AS unknown,min(k.custodian) AS first,max(k.custodian) AS last
  FROM app.deposit_receipt_heads h JOIN app.deposit_receipts r ON (r.org_id,r.lease_id,r.receipt_id,r.id)=(h.org_id,h.lease_id,h.receipt_id,h.current_revision_id)
  JOIN public.leases l ON l.org_id=h.org_id AND l.id=h.lease_id
  LEFT JOIN LATERAL (SELECT c.custodian FROM app.b135_resolve_custodian(p_org,l.property_id,(SELECT min(f.created_at) FROM app.deposit_receipts f
    WHERE f.org_id=p_org AND f.receipt_id=h.receipt_id)) c WHERE c.custodian=r.deposit_custodian) k ON true
  WHERE h.org_id=p_org AND h.lease_id=p_lease AND r.event_type='receipt') r
$$;
REVOKE ALL ON FUNCTION app.b011_keeper(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- Rule 11: who receives what the tenant pays under 租客應補: the payment setting of the lease now, as for a payment. It is stored with the entry.
CREATE FUNCTION app.b011_topup_collector(p_org uuid,p_lease uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN EXISTS (SELECT 1 FROM app.m176_lease_collector(p_org,p_lease) c WHERE c.collector='owner') THEN 'owner' ELSE 'company' END
$$;
REVOKE ALL ON FUNCTION app.b011_topup_collector(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The first month that is still open for all of these owners, from the day on. The rule of app.payment_report_month, for named owners.
CREATE FUNCTION app.b011_owner_month(p_org uuid,p_owners uuid[],p_currency text,p_day date) RETURNS date
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_month date:=date_trunc('month',p_day)::date; v_next date;
BEGIN
 LOOP
  SELECT max(app.open_month_from(p_org,c.id,p_currency,p_day,v_month)) INTO v_next FROM public.contacts c WHERE c.org_id=p_org AND c.id=ANY(p_owners) AND c.is_owner;
  EXIT WHEN v_next IS NULL OR v_next=v_month;
  v_month:=v_next;
 END LOOP;
 RETURN v_month;
END $$;
REVOKE ALL ON FUNCTION app.b011_owner_month(uuid,uuid[],text,date) FROM PUBLIC,anon,authenticated,service_role;

-- The reports of one owner that hold an entry now: the current version of a report that isn't voided.
CREATE FUNCTION app.deposit_report_held(p_org uuid,p_entry uuid,p_owner uuid) RETURNS TABLE(statement_id uuid,month date,amount_minor bigint,fee_back_minor bigint)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 1 SET search_path=pg_catalog,pg_temp AS $$
 SELECT o.statement_id,s.period_start,o.amount_minor,o.fee_back_minor
 FROM app.deposit_report_offsets o JOIN public.owner_statements s ON s.org_id=o.org_id AND s.id=o.statement_id AND s.status IN ('draft','issued')
 WHERE o.org_id=p_org AND o.entry_id=p_entry AND s.owner_contact_id=p_owner
  AND o.version_id IS NOT DISTINCT FROM (SELECT v.id FROM app.b014_statement_versions v WHERE v.org_id=o.org_id AND v.statement_id=o.statement_id ORDER BY v.version_no DESC LIMIT 1)
$$;
REVOKE ALL ON FUNCTION app.deposit_report_held(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- For each owner and entry: what the newest versions of the issued reports hold of it, plus what staff collected, plus what is still open is the
-- entry, exactly once; only what an older version took (before_release) stands in no report. "Open" is an entry
-- that waits for a report, or rent that app.deposit_report_back still has to take back.
-- So no report counts an entry in full that another report holds, or of which staff collected something. That goes for
-- 更正屋主報表 too.
CREATE FUNCTION app.deposit_report_done(p_org uuid,p_entry uuid,p_owner uuid,p_except uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM app.deposit_report_held(p_org,p_entry,p_owner) r WHERE r.statement_id IS DISTINCT FROM p_except)
  OR EXISTS (SELECT 1 FROM app.deposit_report_collections c WHERE c.org_id=p_org AND c.entry_id=p_entry AND c.owner_contact_id=p_owner)
$$;
REVOKE ALL ON FUNCTION app.deposit_report_done(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The month whose report an entry stands in, for one owner: its own (AC5: like a payment), also while several months are open. Only when that
-- month's report was made without it, by the app before this one, the next month without a report. A closed month can still get its report.
CREATE FUNCTION app.deposit_report_turn(p_org uuid,p_owner uuid,p_currency text,p_first date) RETURNS date
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE v_month date:=p_first;
BEGIN
 WHILE EXISTS (SELECT 1 FROM public.owner_statements s WHERE s.org_id=p_org AND s.owner_contact_id=p_owner AND s.currency::text=p_currency AND s.period_start=v_month
  AND s.status IN ('draft','issued')) LOOP
  v_month:=(v_month+interval '1 month')::date;
 END LOOP;
 RETURN v_month;
END $$;
REVOKE ALL ON FUNCTION app.deposit_report_turn(uuid,uuid,text,date) FROM PUBLIC,anon,authenticated,service_role;

-- The fee of a rent by the terms a report stored: managementFeeBig in src/server/owner-net-ledger-rules.ts.
CREATE FUNCTION app.deposit_report_fee(p_rule jsonb,p_rent numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT CASE WHEN r.kind='fixed' THEN r.fixed WHEN r.kind='percent' THEN r.percent WHEN r.kind='hybrid' THEN CASE r.mode
   WHEN 'percent_with_minimum' THEN greatest(r.percent,r.minimum) WHEN 'greater_of' THEN greatest(r.percent,r.fixed) WHEN 'fixed_plus_percent' THEN r.fixed+r.percent ELSE 0 END ELSE 0 END
 FROM (SELECT p_rule->>'kind' AS kind,p_rule->>'hybrid_mode' AS mode,floor(p_rent*coalesce((p_rule->>'percent_bp')::numeric,0)/10000+0.5) AS percent,
  coalesce((p_rule->>'fixed_amount_minor')::numeric,0) AS fixed,coalesce((p_rule->>'minimum_minor')::numeric,0) AS minimum) r
$$;
REVOKE ALL ON FUNCTION app.deposit_report_fee(jsonb,numeric) FROM PUBLIC,anon,authenticated,service_role;

-- AC5, AC6: after a version was sent or an entry under 租客應補 recorded: only the difference to what has counted so far is written. A version
-- sent by the app before this one counts nothing, and what it had taken is known but in no report (AC9). Who did it stands with the version or
-- the entry under 租客應補.
CREATE FUNCTION app.b011_count_for_owner(p_settlement uuid,p_topup uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE h app.deposit_settlement_records; v app.deposit_settlement_versions; prior app.deposit_settlement_versions; home uuid; day date; cur text;
 owners uuid[]; d record; e record; left_minor bigint; part bigint;
BEGIN
 SELECT * INTO STRICT h FROM app.deposit_settlement_records r WHERE r.id=p_settlement;
 SELECT * INTO STRICT v FROM app.deposit_settlement_versions x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version;
 IF NOT v.owner_known THEN RETURN; END IF;
 cur:=btrim(h.currency);
 SELECT l.property_id,coalesce((SELECT t.received_on FROM app.deposit_settlement_topups t WHERE t.id=p_topup AND t.settlement_id=h.id),
   (clock_timestamp() AT TIME ZONE pr.timezone)::date) INTO STRICT home,day
 FROM public.leases l JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id WHERE l.org_id=h.org_id AND l.id=h.lease_id;

 IF p_topup IS NULL AND v.version_no>1 AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_versions x WHERE x.settlement_id=h.id AND x.version_no<v.version_no AND x.owner_known) THEN
  SELECT * INTO STRICT prior FROM app.deposit_settlement_versions x WHERE x.settlement_id=h.id AND x.version_no=v.version_no-1;
  INSERT INTO app.deposit_report_entries(org_id,lease_id,settlement_id,version_no,before_release,property_id,source_id,invoice_id,kind,amount_minor,currency,collector,
   owner_ids,counted_on,first_month)
  SELECT h.org_id,h.lease_id,h.id,prior.version_no,true,home,t.source_id,t.invoice_id,t.kind,t.amount_minor,cur,t.collector,
   ARRAY(SELECT app.property_owners_on(h.org_id,home,s.on_day)),s.on_day,date_trunc('month',s.on_day)::date
  FROM app.b011_owner_target(h.id,prior.version_no,prior.deposit_held_minor,v.keeper) t
  CROSS JOIN (SELECT (prior.sent_at AT TIME ZONE pr.timezone)::date AS on_day FROM public.properties pr WHERE pr.org_id=h.org_id AND pr.id=home) s
  WHERE t.collector IS NOT NULL;
 END IF;

 -- Rule 5: a correction's difference goes to the owners who have the rest; the first sending and new money to those of that day.
 IF p_topup IS NULL THEN
  SELECT x.owner_ids INTO owners FROM app.deposit_report_entries x WHERE x.org_id=h.org_id AND x.settlement_id=h.id AND cardinality(x.owner_ids)>0 ORDER BY x.seq DESC LIMIT 1;
 END IF;
 IF owners IS NULL THEN owners:=ARRAY(SELECT o.id FROM app.property_owners_on(h.org_id,home,day) AS o(id) ORDER BY o.id); END IF;

 FOR d IN
  SELECT source_id,kind,collector,(array_agg(x.invoice_id) FILTER (WHERE x.invoice_id IS NOT NULL))[1] AS invoice_id,sum(x.amount) AS change FROM (
   SELECT t.source_id,t.kind,t.collector,t.invoice_id,t.amount_minor AS amount FROM app.b011_owner_target(h.id,v.version_no,v.deposit_held_minor,v.keeper) t WHERE t.collector IS NOT NULL
   UNION ALL SELECT c.source_id,c.kind,c.collector,c.invoice_id,-c.amount_minor FROM app.deposit_report_entries c WHERE c.org_id=h.org_id AND c.settlement_id=h.id) x
  GROUP BY source_id,kind,collector HAVING sum(x.amount)<>0 ORDER BY source_id,kind,collector
 LOOP
  IF d.change>0 THEN
   INSERT INTO app.deposit_report_entries(org_id,lease_id,settlement_id,version_no,topup_id,property_id,source_id,invoice_id,kind,amount_minor,currency,collector,owner_ids,
    counted_on,first_month)
   VALUES(h.org_id,h.lease_id,h.id,v.version_no,p_topup,home,d.source_id,d.invoice_id,d.kind,d.change,cur,d.collector,owners,day,app.b011_owner_month(h.org_id,owners,cur,day));
   CONTINUE;
  END IF;
  -- Less than has counted: a voided entry under 租客應補 takes back its own first, then the newest goes back first, each to the owners who got it.
  -- Never in a month before the one it counted in: that month's rent could fall below 0, and then it can have no report.
  left_minor:=-d.change;
  FOR e IN SELECT x.id,x.owner_ids,x.first_month,x.amount_minor+coalesce((SELECT sum(b.amount_minor) FROM app.deposit_report_entries b WHERE b.org_id=x.org_id AND b.reverses_id=x.id),0) AS rest
   FROM app.deposit_report_entries x WHERE x.org_id=h.org_id AND x.settlement_id=h.id AND x.source_id=d.source_id AND x.kind=d.kind AND x.collector=d.collector AND x.amount_minor>0
   ORDER BY coalesce(x.topup_id=p_topup,false) DESC,x.seq DESC
  LOOP
   part:=least(e.rest,left_minor);
   CONTINUE WHEN part<=0;
   INSERT INTO app.deposit_report_entries(org_id,lease_id,settlement_id,version_no,topup_id,property_id,source_id,invoice_id,kind,amount_minor,currency,reverses_id,collector,
    owner_ids,counted_on,first_month)
   VALUES(h.org_id,h.lease_id,h.id,v.version_no,p_topup,home,d.source_id,d.invoice_id,d.kind,-part,cur,e.id,d.collector,e.owner_ids,day,
    greatest(app.b011_owner_month(h.org_id,e.owner_ids,cur,day),e.first_month));
   left_minor:=left_minor-part;
  END LOOP;
  IF left_minor<>0 THEN RAISE EXCEPTION 'Deposit report entries out of step' USING ERRCODE='23514'; END IF;
 END LOOP;
END $$;
REVOKE ALL ON FUNCTION app.b011_count_for_owner(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- AC3a: rent that is open on a bill of the lease which this version doesn't name. What an earlier version took for the bill is owed again then.
CREATE FUNCTION app.b011_open_rent(p_settlement uuid,p_version integer) RETURNS TABLE(any_bill boolean,rent boolean)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 1 SET search_path=pg_catalog,pg_temp AS $$
 SELECT count(*)>0,coalesce(bool_or(EXISTS (SELECT 1 FROM app.b011_bill_parts(i.org_id,i.id,i.paid_minor,i.balance_minor+i.deposit_settled_minor) b WHERE b.kind='rent')),false)
 FROM app.deposit_settlement_records h JOIN public.invoices i ON i.org_id=h.org_id AND i.lease_id=h.lease_id AND btrim(i.currency)=btrim(h.currency)
 WHERE h.id=p_settlement AND i.total_minor>0 AND i.balance_minor+i.deposit_settled_minor>0 AND i.status IN ('open','partially_paid','paid')
  AND NOT EXISTS (SELECT 1 FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=p_version AND x.removed_at IS NULL AND x.source_invoice_id=i.id)
$$;
REVOKE ALL ON FUNCTION app.b011_open_rent(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;

-- What stops a draft from being sent, for the owner's report: AC11, then AC3 and AC3a line by line. parts: AC3's question is asked, because the
-- company holds the deposit, nobody recorded one (AC1a), or the deductions are more than the owner holds (AC1b).
CREATE FUNCTION app.b011_owner_check(p_settlement uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT jsonb_build_object('keeper',k.keeper,'ask',k.ask,'answer',CASE WHEN k.ask IS NOT NULL THEN h.keeper_answer END,'parts',a.parts,
  'openBill',o.any_bill,'openRent',o.rent,'lines',CASE WHEN a.parts THEN (SELECT coalesce(jsonb_agg(jsonb_build_object('lineId',x.id,
    'problem',CASE WHEN x.owner_part IS NULL THEN 'part' ELSE 'open_bill' END) ORDER BY x.seq),'[]'::jsonb)
   FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=h.draft_version AND x.removed_at IS NULL AND x.source_invoice_id IS NULL
    AND x.source_electricity_registration_id IS NULL AND (x.owner_part IS NULL OR (x.owner_part='rent' AND o.rent))) ELSE '[]'::jsonb END)
 FROM app.deposit_settlement_records h CROSS JOIN LATERAL app.b011_keeper(h.org_id,h.lease_id,h.keeper_answer) k
 CROSS JOIN LATERAL app.b011_open_rent(h.id,h.draft_version) o
 CROSS JOIN LATERAL (SELECT coalesce(k.keeper='company' OR (k.keeper='owner' AND (SELECT coalesce(sum(x.amount_minor),0) FROM app.deposit_settlement_lines x
   WHERE x.settlement_id=h.id AND x.version_no=h.draft_version AND x.removed_at IS NULL)>h.draft_deposit_minor),false) AS parts) a
 WHERE h.id=p_settlement
$$;
REVOKE ALL ON FUNCTION app.b011_owner_check(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- AC12: rent that counted in an issued report and is taken back since, one row for each entry and owner. taken: by reports, except p_except;
-- the fee of the first report on it, as if that rent had never stood there. Entries of one report's rent use it up in the order they were made.
-- The month in the row's name (AC7): the bill's own, for a typed line the last month of the lease.
CREATE FUNCTION app.deposit_report_month(e app.deposit_report_entries) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT to_char(coalesce((SELECT coalesce(i.period_start,i.due_date) FROM public.invoices i WHERE i.org_id=e.org_id AND i.id=e.invoice_id),
  app.j32_postlease_end(e.org_id,e.lease_id,e.counted_on),e.counted_on),'YYYY-MM')
$$;
REVOKE ALL ON FUNCTION app.deposit_report_month(app.deposit_report_entries) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION app.deposit_report_back(p_org uuid,p_owner uuid,p_except uuid)
 RETURNS TABLE(entry_id uuid,settlement_id uuid,owner_id uuid,property_id uuid,currency text,collector text,first_month date,open_minor bigint,fee_back_minor bigint,
  rule jsonb,rent_from numeric,direct_minor numeric,before_release boolean)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 10 SET search_path=pg_catalog,pg_temp AS $$
 WITH backs AS MATERIALIZED (
  SELECT e.id,e.seq,e.settlement_id,o.id AS owner_id,e.property_id,btrim(e.currency) AS currency,e.collector,e.first_month,-e.amount_minor AS amount,first.statement_id,first_entry.before_release,
   coalesce((SELECT -sum(h.amount_minor) FROM app.deposit_report_held(p_org,e.id,o.id) h WHERE h.statement_id IS DISTINCT FROM p_except),0)
    +coalesce((SELECT sum(c.rent_minor) FROM app.deposit_report_collections c WHERE c.org_id=p_org AND c.entry_id=e.id AND c.owner_contact_id=o.id),0) AS taken
  FROM app.deposit_report_entries e JOIN app.deposit_report_entries first_entry ON first_entry.org_id=e.org_id AND first_entry.id=e.reverses_id
  CROSS JOIN LATERAL unnest(e.owner_ids) AS o(id)
  LEFT JOIN LATERAL (SELECT h.statement_id FROM app.deposit_report_held(p_org,first_entry.id,o.id) h LIMIT 1) first ON true
  WHERE e.org_id=p_org AND e.kind='rent' AND (p_owner IS NULL OR o.id=p_owner) AND ((first.statement_id IS NOT NULL AND first.statement_id IS DISTINCT FROM p_except) OR first_entry.before_release)
 ), placed AS (
  SELECT b.*,coalesce(sum(b.amount) OVER (PARTITION BY b.owner_id,b.statement_id ORDER BY b.seq ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS earlier FROM backs b
 ), terms AS (
  SELECT p.*,d.rule,coalesce(d.rent,0)-p.earlier-p.taken AS rent_from,coalesce(d.direct,0) AS direct
  FROM placed p LEFT JOIN LATERAL (
   -- What the report counted before it took anything back itself.
   SELECT CASE WHEN jsonb_typeof(x.detail->'fee_rule')='object' THEN x.detail->'fee_rule' END AS rule,
    CASE WHEN p.collector='company' THEN g.company ELSE g.direct END AS rent,CASE WHEN p.collector='company' THEN g.direct ELSE g.company END AS direct
   FROM app.owner_statement_details x CROSS JOIN LATERAL (
    SELECT (x.detail#>>'{snapshot,company_rent_minor}')::numeric-coalesce(sum(o.amount_minor) FILTER (WHERE e.collector='company'),0) AS company,
     (x.detail#>>'{snapshot,direct_rent_minor}')::numeric-coalesce(sum(o.amount_minor) FILTER (WHERE e.collector='owner'),0) AS direct
    FROM app.deposit_report_offsets o JOIN app.deposit_report_entries e ON e.org_id=o.org_id AND e.id=o.entry_id
    WHERE o.from_earlier AND o.org_id=x.org_id AND o.statement_id=x.statement_id AND o.version_id IS NOT DISTINCT FROM x.version_id) g
   WHERE x.org_id=p_org AND x.statement_id=p.statement_id AND x.version_id IS NOT DISTINCT FROM (SELECT v.id FROM app.b014_statement_versions v
    WHERE v.org_id=p_org AND v.statement_id=p.statement_id ORDER BY v.version_no DESC LIMIT 1)) d ON true
 )
 SELECT t.id,t.settlement_id,t.owner_id,t.property_id,t.currency,t.collector,t.first_month,(t.amount-t.taken)::bigint,
  CASE WHEN t.rule IS NULL THEN 0 ELSE greatest(app.deposit_report_fee(t.rule,t.rent_from+t.direct)-app.deposit_report_fee(t.rule,t.rent_from-(t.amount-t.taken)+t.direct),0) END::bigint,
  t.rule,t.rent_from,t.direct,t.before_release
 FROM terms t WHERE t.amount>t.taken
$$;
REVOKE ALL ON FUNCTION app.deposit_report_back(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- What staff read on 退租結算. lines: where each deduction counts, for the draft as a forecast (AC8): the months of the owner's reports, what
-- the owner receives directly, what still waits for money. open: what a correction still has to take back (AC12).
CREATE FUNCTION app.b011_owner_view(p_settlement uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE h app.deposit_settlement_records; v app.deposit_settlement_versions; facts jsonb; home uuid; today date; owners uuid[]; holder text; ver int; held bigint;
 shown boolean; soon text; rows jsonb:='[]'; back jsonb; paid jsonb;
BEGIN
 SELECT * INTO STRICT h FROM app.deposit_settlement_records r WHERE r.id=p_settlement;
 SELECT l.property_id,(clock_timestamp() AT TIME ZONE pr.timezone)::date INTO STRICT home,today
 FROM public.leases l JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id WHERE l.org_id=h.org_id AND l.id=h.lease_id;
 owners:=ARRAY(SELECT app.property_owners_on(h.org_id,home,today));
 facts:=jsonb_build_object('hasOwner',cardinality(owners)>0);
 IF h.draft_version IS NOT NULL THEN
  facts:=facts||app.b011_owner_check(h.id);
  ver:=h.draft_version; held:=h.draft_deposit_minor; holder:=facts->>'keeper'; shown:=(facts->>'parts')::boolean;
 ELSIF h.sent_version>0 THEN
  SELECT * INTO STRICT v FROM app.deposit_settlement_versions x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version;
  ver:=v.version_no; held:=v.deposit_held_minor; holder:=v.keeper;
  shown:=v.owner_known AND (holder='company' OR v.total_deduction_minor>v.deposit_held_minor);
 END IF;
 IF shown THEN
  soon:=CASE WHEN cardinality(owners)>0 THEN to_char(app.b011_owner_month(h.org_id,owners,btrim(h.currency),today),'YYYY-MM') END;
  WITH part AS (SELECT p.line_id,p.source_id,p.kind,p.amount_minor FROM app.b011_owner_parts(h.id,ver) p
  ), target AS (SELECT * FROM app.b011_owner_target(h.id,ver,held,holder)
  ), counted AS (
   SELECT e.source_id,e.kind,e.collector,e.id,e.before_release OR cardinality(e.owner_ids)=0 AS nowhere,
    e.amount_minor+coalesce((SELECT sum(b.amount_minor) FROM app.deposit_report_entries b WHERE b.org_id=e.org_id AND b.reverses_id=e.id),0) AS rest,
    to_char(coalesce((SELECT min(r.month) FROM unnest(e.owner_ids) o(id) CROSS JOIN LATERAL app.deposit_report_held(h.org_id,e.id,o.id) r),
     (SELECT max(app.deposit_report_turn(h.org_id,o.id,btrim(h.currency),e.first_month)) FROM unnest(e.owner_ids) o(id))),'YYYY-MM') AS month
   FROM app.deposit_report_entries e WHERE e.org_id=h.org_id AND e.settlement_id=h.id AND e.amount_minor>0
  ), line AS (
   SELECT x.id,x.seq,x.source_invoice_id IS NULL AND x.source_electricity_registration_id IS NULL AND x.owner_part IS NULL AS unanswered,
    coalesce((SELECT sum(p.amount_minor) FROM part p WHERE p.line_id=x.id AND p.kind<>'none'),0)
     -coalesce((SELECT sum(t.amount_minor) FROM target t WHERE t.line_id=x.id),0) AS waiting,
    EXISTS (SELECT 1 FROM target t WHERE t.line_id=x.id AND t.collector='owner' AND t.kind='rent') AS direct,
    ARRAY(SELECT DISTINCT m.month FROM target t CROSS JOIN LATERAL (
      SELECT c.month FROM counted c WHERE c.source_id=t.source_id AND c.kind=t.kind AND c.collector='company' AND c.rest>0 AND NOT c.nowhere
      UNION ALL SELECT soon WHERE h.draft_version IS NOT NULL AND soon IS NOT NULL
       AND t.amount_minor>coalesce((SELECT sum(c.rest) FROM counted c WHERE c.source_id=t.source_id AND c.kind=t.kind AND c.collector='company'),0)) m
     WHERE t.line_id=x.id AND t.collector='company' ORDER BY m.month) AS months
   FROM app.deposit_settlement_lines x WHERE x.settlement_id=h.id AND x.version_no=ver AND x.removed_at IS NULL)
  SELECT coalesce(jsonb_agg(jsonb_build_object('lineId',line.id,'months',to_jsonb(line.months),'direct',line.direct,'waitingMinor',line.waiting::text) ORDER BY line.seq),'[]') INTO rows
  FROM line WHERE NOT line.unanswered;
 END IF;
 SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.owner,o."ownerId"),'[]') INTO back FROM app.deposit_report_open(h.org_id,NULL,h.id) o;
 -- What staff collected from the owner themselves: who recorded it, and when.
 SELECT coalesce(jsonb_agg(jsonb_build_object('netMinor',x.net::text,'on',x.collected_on,'by',coalesce((SELECT btrim(p.display_name) FROM public.profiles p WHERE p.id=x.actor_user_id),''),
   'note',x.note,'currency',btrim(h.currency),'minorUnit',(SELECT cu.minor_unit FROM public.currencies cu WHERE cu.code=h.currency)) ORDER BY x.at,x.request_id),'[]') INTO paid
 FROM (SELECT c.request_id,c.owner_contact_id,c.collected_on,c.actor_user_id,c.note,min(c.created_at) AS at,sum(c.rent_minor-c.fee_back_minor) AS net
   FROM app.deposit_report_collections c JOIN app.deposit_report_entries e ON e.org_id=c.org_id AND e.id=c.entry_id
   WHERE c.org_id=h.org_id AND e.settlement_id=h.id GROUP BY c.request_id,c.owner_contact_id,c.collected_on,c.actor_user_id,c.note) x;
 RETURN facts||jsonb_build_object('counts',rows,'open',back,'collected',paid);
END $$;
REVOKE ALL ON FUNCTION app.b011_owner_view(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- What the report of one month takes of the settlements, for the calculation (src/server/statement-calculation.ts), read by the connection owner
-- after staff were admitted. entries: count in full. back: rent of an earlier report, of which this one takes what its own rent allows.
-- What a correction takes back from an entry that no report has yet: it waits while the entry's month is an earlier one. If that month's report
-- is made first, the correction's own month has it, as usual. If the correction's month went first, the entry's report has both.
CREATE FUNCTION app.deposit_report_facts(p_org uuid,p_owner uuid,p_currency text,p_month date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 WITH own AS (
  SELECT (SELECT s.id FROM public.owner_statements s WHERE s.org_id=p_org AND s.owner_contact_id=p_owner AND s.currency::text=p_currency AND s.period_start=p_month
   AND s.status IN ('draft','issued')) AS id
 ), free AS (
  SELECT e.*,EXISTS (SELECT 1 FROM app.deposit_report_held(p_org,e.reverses_id,p_owner) r WHERE r.statement_id IS DISTINCT FROM own.id) AS later
  FROM own CROSS JOIN app.deposit_report_entries e
  WHERE e.org_id=p_org AND p_owner=ANY(e.owner_ids) AND btrim(e.currency)=p_currency AND NOT e.before_release AND e.first_month<=p_month
   AND app.deposit_report_turn(p_org,p_owner,p_currency,e.first_month)>=p_month
   AND NOT app.deposit_report_done(p_org,e.id,p_owner,own.id)
 ), stands AS (
  SELECT f.* FROM free f WHERE f.amount_minor>0 OR CASE WHEN f.later THEN f.kind<>'rent' ELSE NOT EXISTS (SELECT 1 FROM app.deposit_report_entries x
    WHERE x.org_id=f.org_id AND x.id=f.reverses_id AND CASE WHEN x.before_release THEN f.kind='rent'
     ELSE app.deposit_report_turn(p_org,p_owner,p_currency,x.first_month)<p_month END) END
  UNION ALL
  SELECT e.*,false FROM own CROSS JOIN free f JOIN app.deposit_report_entries e ON e.org_id=f.org_id AND e.reverses_id=f.id
  WHERE e.first_month>p_month AND app.deposit_report_turn(p_org,p_owner,p_currency,e.first_month)>e.first_month
   AND NOT app.deposit_report_done(p_org,e.id,p_owner,own.id)
 )
 SELECT jsonb_build_object(
  'entries',coalesce((SELECT jsonb_agg(jsonb_build_object('id',f.id,'property_id',f.property_id,'kind',f.kind,'amount_minor',f.amount_minor::text,'collector',f.collector,
     'counted_on',f.counted_on,'month',(SELECT app.deposit_report_month(e) FROM app.deposit_report_entries e WHERE e.id=f.id)) ORDER BY f.seq)
    FROM stands f),'[]'),
  'back',coalesce((SELECT jsonb_agg(jsonb_build_object('id',b.entry_id,'property_id',b.property_id,'property_name',pr.name,'collector',b.collector,'open_minor',b.open_minor::text,
     'rule',b.rule,'rent_from',b.rent_from::text,'direct_minor',b.direct_minor::text,'before_release',b.before_release,'month',app.deposit_report_month(e)) ORDER BY e.seq)
    FROM own CROSS JOIN LATERAL app.deposit_report_back(p_org,p_owner,own.id) b JOIN app.deposit_report_entries e ON e.org_id=p_org AND e.id=b.entry_id
    JOIN public.properties pr ON pr.org_id=p_org AND pr.id=b.property_id
    WHERE b.currency=p_currency AND b.first_month<=p_month),'[]'))
$$;
REVOKE ALL ON FUNCTION app.deposit_report_facts(uuid,uuid,text,date) FROM PUBLIC,anon,authenticated,service_role;

-- AC12, rule 3: rent still to be taken back, for staff: on the settlement, in a report's preview and on the owner's page.
CREATE FUNCTION app.deposit_report_open(p_org uuid,p_owner uuid,p_settlement uuid)
 RETURNS TABLE("settlementId" uuid,"leaseId" uuid,"ownerId" uuid,owner text,property text,currency text,"minorUnit" int,"rentMinor" text,"netMinor" text)
LANGUAGE plpgsql STABLE SECURITY DEFINER ROWS 10 SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT coalesce(current_setting('app.active_org_id',true)=p_org::text AND (app.has_role(p_org,ARRAY['admin','manager','accountant']::public.org_role[]) OR auth.role()='service_role'),false) THEN
  RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN QUERY SELECT b.settlement_id,h.lease_id,b.owner_id,c.display_name::text,pr.name::text,b.currency,cu.minor_unit::int,sum(b.open_minor)::text,sum(b.open_minor-b.fee_back_minor)::text
  FROM app.deposit_report_back(p_org,p_owner,NULL) b JOIN app.deposit_settlement_records h ON h.org_id=p_org AND h.id=b.settlement_id
  JOIN public.contacts c ON c.org_id=p_org AND c.id=b.owner_id JOIN public.properties pr ON pr.org_id=p_org AND pr.id=b.property_id JOIN public.currencies cu ON cu.code=b.currency
  WHERE b.collector='company' AND (p_settlement IS NULL OR b.settlement_id=p_settlement)
  GROUP BY b.settlement_id,h.lease_id,b.owner_id,c.display_name,pr.name,b.currency,cu.minor_unit ORDER BY 5,4,1;
END $$;
REVOKE ALL ON FUNCTION app.deposit_report_open(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.deposit_report_open(uuid,uuid,uuid) TO authenticated;

-- 記錄已收取: staff collected the rest themselves. The whole rest of one settlement and owner, once; the caller holds the owner months.
CREATE FUNCTION app.collect_deposit_report(p_org uuid,p_settlement uuid,p_owner uuid,p_net bigint,p_on date,p_note text,p_request uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE f record;
BEGIN
 PERFORM app.expense_correction_admit(p_org,'stmt.generate');
 PERFORM app.lock_owner_months(p_org);
 IF p_settlement IS NULL OR p_owner IS NULL OR p_net IS NULL OR p_on IS NULL OR p_request IS NULL OR coalesce(btrim(p_note),'')='' OR length(btrim(p_note))>500 THEN RETURN 'invalid'; END IF;
 SELECT count(*) AS n,bool_and(c.owner_contact_id=p_owner AND c.collected_on=p_on AND c.note=btrim(p_note) AND e.settlement_id=p_settlement) AS mine,sum(c.rent_minor-c.fee_back_minor) AS net INTO f
 FROM app.deposit_report_collections c JOIN app.deposit_report_entries e ON e.org_id=c.org_id AND e.id=c.entry_id WHERE c.org_id=p_org AND c.request_id=p_request;
 IF f.n>0 THEN RETURN CASE WHEN f.mine AND f.net=p_net THEN 'recorded' ELSE 'invalid' END; END IF;
 IF (SELECT sum(b.open_minor-b.fee_back_minor) FROM app.deposit_report_back(p_org,p_owner,NULL) b
  WHERE b.collector='company' AND b.settlement_id=p_settlement) IS DISTINCT FROM p_net THEN RETURN 'changed'; END IF;
 INSERT INTO app.deposit_report_collections(org_id,entry_id,owner_contact_id,rent_minor,fee_back_minor,collected_on,note,request_id,actor_user_id)
 SELECT p_org,b.entry_id,p_owner,b.open_minor,b.fee_back_minor,p_on,btrim(p_note),p_request,auth.uid() FROM app.deposit_report_back(p_org,p_owner,NULL) b
  WHERE b.collector='company' AND b.settlement_id=p_settlement;
 RETURN 'recorded';
END $$;
REVOKE ALL ON FUNCTION app.collect_deposit_report(uuid,uuid,uuid,bigint,date,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.collect_deposit_report(uuid,uuid,uuid,bigint,date,text,uuid) TO authenticated;

-- Who may ask the two functions below: staff of the company, the service, or the connection owner's own calculation (statement-opening.ts).
CREATE FUNCTION app.deposit_report_reader(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT coalesce(app.has_role(p_org,ARRAY['admin','manager','accountant']::public.org_role[]),false) OR coalesce(auth.role(),'')='service_role' OR current_setting('role')='none'
$$;
REVOKE ALL ON FUNCTION app.deposit_report_reader(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- What a sent settlement had taken for a bill when a payment of it was confirmed: that payment goes to the charges after it (AC6).
CREATE FUNCTION app.deposit_settled_before(p_org uuid,p_invoice uuid,p_at timestamptz) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
 IF NOT app.deposit_report_reader(p_org) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN coalesce((SELECT x.amount_minor FROM public.invoices i JOIN app.deposit_settlement_records h ON h.org_id=i.org_id AND h.lease_id=i.lease_id AND h.sent_version>0
   JOIN LATERAL (SELECT v.version_no FROM app.deposit_settlement_versions v WHERE v.settlement_id=h.id AND v.sent_at<p_at ORDER BY v.version_no DESC LIMIT 1) v ON true
   JOIN app.deposit_settlement_lines x ON x.settlement_id=h.id AND x.version_no=v.version_no AND x.removed_at IS NULL AND x.source_invoice_id=i.id
  WHERE i.org_id=p_org AND i.id=p_invoice),0);
END $$;
REVOKE ALL ON FUNCTION app.deposit_settled_before(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.deposit_settled_before(uuid,uuid,timestamptz) TO authenticated,service_role;

-- Like a late payment (MGT-200): somebody who no longer has the property still gets a report for a month in which its settlement counts.
CREATE FUNCTION app.deposit_counts_in(p_org uuid,p_property uuid,p_owner uuid,p_month date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.deposit_report_reader(p_org) AND EXISTS (
  SELECT 1 FROM app.deposit_report_entries e WHERE e.org_id=p_org AND e.property_id=p_property AND p_owner=ANY(e.owner_ids) AND e.first_month=p_month AND NOT e.before_release
   AND (e.amount_minor>0 OR e.kind<>'rent'))
$$;
REVOKE ALL ON FUNCTION app.deposit_counts_in(uuid,uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.deposit_counts_in(uuid,uuid,uuid,date) TO authenticated,service_role;

-- For 月結 (src/server/owner-report-check.ts): the owners and earlier months in which a sent settlement counts, like the money of a payment. What
-- was taken back in the same month is no money of it, and rent that only comes off again waits for later rent. It reads this company's entries. ROWS: without it the database expects
-- 1,000 rows, whatever is there, and takes the statement of 月結 for a costly one.
CREATE FUNCTION app.deposit_report_months(p_org uuid,p_before date) RETURNS TABLE(owner_id uuid,currency char(3),month date)
LANGUAGE sql STABLE SECURITY DEFINER ROWS 50 SET search_path=pg_catalog,pg_temp AS $$
 SELECT o.id,e.currency,e.first_month FROM app.deposit_report_entries e CROSS JOIN LATERAL unnest(e.owner_ids) AS o(id)
 WHERE app.deposit_report_reader(p_org) AND e.org_id=p_org AND e.first_month<p_before AND NOT e.before_release AND (e.collector='company' OR e.kind='rent')
 GROUP BY o.id,e.currency,e.first_month,e.property_id,e.kind,e.collector
 HAVING sum(e.amount_minor)<>0 AND (e.kind<>'rent' OR sum(e.amount_minor)>0)
$$;
REVOKE ALL ON FUNCTION app.deposit_report_months(uuid,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.deposit_report_months(uuid,date) TO authenticated,service_role;

DO $patch$
DECLARE fn regprocedure := 'app.b011_edit_draft(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,text,uuid,text,bigint,text,uuid,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'e56e30096701a9aa8154fdc98ad2c449' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_edit_draft differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$bill public.invoices;
$old$, $new$bill public.invoices;
 belongs text := CASE WHEN p_op='save_line' THEN nullif(current_setting('app.deposit_owner_part',true),'') END;
$new$);
  amended := replace(amended, $old$'add_electricity','add_bill') THEN RETURN$old$, $new$'add_electricity','add_bill','set_keeper') THEN RETURN$new$);
  amended := replace(amended, $old$ IF p_op='add_electricity' THEN
  payload:=$old$, $new$ IF belongs IS NOT NULL THEN
  IF belongs NOT IN ('rent','owner','company') THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
  payload:=payload||jsonb_build_object('ownerPart',belongs);
 END IF;
 IF p_op='add_electricity' THEN
  payload:=$new$);
  amended := replace(amended, $old$SET draft_version=NULL,draft_deposit_minor=NULL,document_revision=rev WHERE id=h.id;$old$, $new$SET draft_version=NULL,draft_deposit_minor=NULL,document_revision=rev,
   keeper_answer=(SELECT x.keeper_answer FROM app.deposit_settlement_versions x WHERE x.settlement_id=h.id AND x.version_no=h.sent_version) WHERE id=h.id;$new$);
  amended := replace(amended, $old$amount_by_hand,prior_amount_minor,created_by,version_no,copied_from_line_id)$old$, $new$amount_by_hand,owner_part,prior_amount_minor,created_by,version_no,copied_from_line_id)$new$);
  amended := replace(amended, $old$x.source_electricity_registration_id,x.amount_by_hand,
$old$, $new$x.source_electricity_registration_id,x.amount_by_hand,x.owner_part,
$new$);
  amended := replace(amended, $old$  ELSIF p_op='remove_line' THEN
$old$, $new$  ELSIF p_op='set_keeper' THEN
   -- MGT-236-AC11: only while the receipts don't say who holds the deposit.
   IF cat IS NULL OR cat NOT IN ('company','owner') OR (SELECT k.ask FROM app.b011_keeper(p_org,p_lease,NULL) k) IS NULL THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
   UPDATE app.deposit_settlement_records SET keeper_answer=cat, document_revision=rev WHERE id=h.id;
   event := 'deposit_settlement_keeper_set'; row_table := 'deposit_settlement_records'; row_key := h.id::text;
   old_row := jsonb_build_object('keeper',h.keeper_answer);
   new_row := jsonb_build_object('keeper',cat,'version',v,'revision',rev);
  ELSIF p_op='remove_line' THEN
$new$);
  amended := replace(amended, $old$     source_lease_charge_id,created_by,version_no)
    VALUES (p_org,p_lease,h.id,next_seq,cat,p_amount_minor,h.currency,note,p_source_charge,a.actor,v) RETURNING id INTO new_line;$old$, $new$     source_lease_charge_id,owner_part,created_by,version_no)
    VALUES (p_org,p_lease,h.id,next_seq,cat,p_amount_minor,h.currency,note,p_source_charge,belongs,a.actor,v) RETURNING id INTO new_line;$new$);
  amended := replace(amended, $old$    SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=ln.copied_from_line_id;
    UPDATE app.deposit_settlement_lines SET item_key=cat,$old$, $new$    IF belongs IS NOT NULL AND (ln.source_invoice_id IS NOT NULL OR ln.source_electricity_registration_id IS NOT NULL) THEN RETURN '{"status":"invalid"}'::jsonb; END IF;
    SELECT * INTO src FROM app.deposit_settlement_lines x WHERE x.id=ln.copied_from_line_id;
    UPDATE app.deposit_settlement_lines l SET owner_part=coalesce(belongs,l.owner_part), item_key=cat,$new$);
  IF md5(amended) <> '6a3c3915b4f4a7516c162299023e66af' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_edit_draft was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '7f2e9a9ebebf2974942459d5365da281' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_send differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$source record; run uuid;
$old$, $new$source record; run uuid; facts jsonb;
$new$);
  amended := replace(amended, $old$ PERFORM app.b011_lock_bills(p_org,p_lease,p_settlement,NULL);
$old$, $new$ PERFORM app.lock_owner_months(p_org); -- as a payment does, before anything else of the lease
 PERFORM app.b011_lock_bills(p_org,p_lease,p_settlement,NULL);
$new$);
  amended := replace(amended, $old$ rev := h.document_revision + 1;
 lines := app.b011_lines_json$old$, $new$ -- MGT-236-AC3, AC10, AC11: what counts for the owner must be answered. The app before this release doesn't ask, and its version counts nothing.
 IF current_setting('app.deposit_owner_answers',true)='1' THEN
  BEGIN facts := app.b011_owner_check(h.id); EXCEPTION WHEN OTHERS THEN facts := NULL; END;
  IF facts IS NULL OR facts->>'keeper' IS NULL OR jsonb_array_length(facts->'lines')>0 THEN
   RETURN jsonb_build_object('status','owner_report','problem',CASE WHEN facts IS NULL THEN 'unread' WHEN facts->>'keeper' IS NULL THEN 'keeper' ELSE 'lines' END,
    'lines',coalesce(facts->'lines','[]'::jsonb),'revision',h.document_revision);
  END IF;
 END IF;
 UPDATE app.deposit_settlement_lines x SET owner_share=app.b011_bill_share(x) WHERE x.settlement_id=h.id AND x.version_no=v AND x.removed_at IS NULL AND x.source_invoice_id IS NOT NULL;
 rev := h.document_revision + 1;
 lines := app.b011_lines_json$new$);
  amended := replace(amended, $old$lines,removed,request_id,sent_by,receipt_source_revision)$old$, $new$lines,removed,request_id,sent_by,receipt_source_revision,keeper,keeper_answer,owner_known)$new$);
  amended := replace(amended, $old$  p_request,a.actor,source.revision);
$old$, $new$  p_request,a.actor,source.revision,facts->>'keeper',facts->>'answer',facts IS NOT NULL);
$new$);
  amended := replace(amended, $old$ PERFORM app.b011_settle_bills(h.id);
$old$, $new$ PERFORM app.b011_settle_bills(h.id);
 PERFORM app.b011_count_for_owner(h.id,NULL);
$new$);
  IF md5(amended) <> '9388191e7a95b7c0087bea2cf492d45c' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_send was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_record_topup(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '909e624d912c4d34636849d9f508f055' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_record_topup differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$ IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'$old$, $new$ PERFORM app.lock_owner_months(p_org); -- as a payment does, before anything else of the lease
 IF p_lease IS NOT NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('b011/lease/'$new$);
  amended := replace(amended, $old$received_on,note,request_id,recorded_by)
 VALUES (p_org,p_lease,h.id,p_amount_minor,btrim(h.currency),h.minor_unit,p_received_on,note,p_request,a.actor) RETURNING id INTO tid;
$old$, $new$received_on,note,request_id,recorded_by,collector)
 VALUES (p_org,p_lease,h.id,p_amount_minor,btrim(h.currency),h.minor_unit,p_received_on,note,p_request,a.actor,app.b011_topup_collector(p_org,p_lease)) RETURNING id INTO tid;
 PERFORM app.b011_count_for_owner(h.id,tid);
$new$);
  IF md5(amended) <> 'd2132a4e846a50dbd4bc4e3769e09ed4' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_record_topup was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_topup_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '2b9c4ef1b97827d3eec371d92895c725' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_topup_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'canRecord',staff AND (m->>'remainingTopup')::bigint > 0);$old$, $new$'canRecord',staff AND (m->>'remainingTopup')::bigint > 0)
  || CASE WHEN staff THEN jsonb_build_object('collector',app.b011_topup_collector(p_org,p_lease)) ELSE '{}'::jsonb END;$new$);
  IF md5(amended) <> '58d3269b7065009b000d4724afed1fd2' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_topup_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_view(uuid,uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '4ecb009aec1d3576e74a18b104a3145c' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_view differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  jsonb_build_object('unpaidBills',app.b011_bill_rows(h.id)) ELSE$old$, $new$  jsonb_build_object('unpaidBills',app.b011_bill_rows(h.id),'ownerReport',app.b011_owner_view(h.id)) ELSE$new$);
  IF md5(amended) <> '2b310e697827f6a492d89a3e7f5e59f8' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_view was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_lines_json(uuid,integer,boolean)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '88aca3c9fb5380848be44c5c9fed506b' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_lines_json differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'evidence',app.b011_evidence_json(l.id))
$old$, $new$'evidence',app.b011_evidence_json(l.id))
   || CASE WHEN l.owner_part IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('ownerPart',l.owner_part) END
$new$);
  IF md5(amended) <> '211a8f3d932c68044579d9f8ed060883' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_lines_json was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.b011_portal_evidence_lines(jsonb)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '027b230393a6b4de9722e9695285fb00' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_portal_evidence_lines differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$jsonb_set(line-'sourceElectricityRegistrationId'-'sourceInvoiceId',$old$, $new$jsonb_set(line-'sourceElectricityRegistrationId'-'sourceInvoiceId'-'ownerPart',$new$);
  amended := replace(amended, $old$ELSE line-'sourceElectricityRegistrationId'-'sourceInvoiceId' END$old$, $new$ELSE line-'sourceElectricityRegistrationId'-'sourceInvoiceId'-'ownerPart' END$new$);
  IF md5(amended) <> '0bad9b95f5a96a0529fd66ecfc858cb6' THEN RAISE EXCEPTION 'deposit in owner report: app.b011_portal_evidence_lines was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.check_statement_detail()'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'a987a203ea1f7c15329a779cf2499f59' THEN RAISE EXCEPTION 'deposit in owner report: app.check_statement_detail differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$  ) OR NOT EXISTS (
    SELECT 1 FROM jsonb_to_recordset(NEW.detail->'receipts')
$old$, $new$  ) OR NOT EXISTS (
    -- MGT-236: what the sent settlements add, beside the payments.
    SELECT 1 FROM (SELECT coalesce(sum(x.amount_minor) FILTER (WHERE x.kind='rent' AND x.collector='company'),0) AS rent,
       coalesce(sum(x.amount_minor) FILTER (WHERE x.kind='rent' AND x.collector='owner'),0) AS direct,
       coalesce(sum(x.amount_minor) FILTER (WHERE x.kind<>'rent' AND x.collector='company'),0) AS other
      FROM jsonb_to_recordset(coalesce(NEW.detail->'settled','[]'::jsonb)) x(kind text,collector text,amount_minor numeric)) z
    CROSS JOIN LATERAL (SELECT 1 FROM jsonb_to_recordset(NEW.detail->'receipts')
$new$);
  amended := replace(amended, $old$collector='company'),0)=(m->>'company_rent_minor')::numeric$old$, $new$collector='company'),0)+z.rent=(m->>'company_rent_minor')::numeric$new$);
  amended := replace(amended, $old$collector='owner_direct'),0)=(m->>'direct_rent_minor')::numeric$old$, $new$collector='owner_direct'),0)+z.direct=(m->>'direct_rent_minor')::numeric$new$);
  amended := replace(amended, $old$WHERE collector='company'),0)=(m->>'other_income_minor')::numeric
  )$old$, $new$WHERE collector='company'),0)+z.other=(m->>'other_income_minor')::numeric) receipts
  )$new$);
  IF md5(amended) <> '324db330c4a9d94c5a593c76ceaab4bb' THEN RAISE EXCEPTION 'deposit in owner report: app.check_statement_detail was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '3dc4f1c0bb628503562f528fb2e045c3' THEN RAISE EXCEPTION 'deposit in owner report: app.statement_document differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$       AND sum(amount_minor)=(m->>'company_rent_minor')::numeric;
$old$, $new$       -- MGT-236: rent from a move-out settlement isn't a payment of the tenant. It stands in the report, not in this list.
       AND sum(amount_minor)=(m->>'company_rent_minor')::numeric-coalesce((SELECT sum(x.amount_minor) FROM jsonb_to_recordset(d->'settled') x(kind text,collector text,
        amount_minor numeric) WHERE x.kind='rent' AND x.collector='company'),0);
$new$);
  amended := replace(amended, $old$  RETURN result || jsonb_build_object('lines',visible_lines);
$old$, $new$  RETURN result || jsonb_build_object('lines',visible_lines) || CASE WHEN jsonb_typeof(d->'settledOpen')='array' THEN jsonb_build_object('settledOpen',
    (SELECT coalesce(jsonb_agg(jsonb_build_object('property',o->>'property','rent',o->>'rent','fee',o->'fee')
      || CASE WHEN o->'taken'='true'::jsonb THEN '{"taken":true}'::jsonb ELSE '{}'::jsonb END ORDER BY n),'[]'::jsonb) FROM jsonb_array_elements(d->'settledOpen') WITH ORDINALITY x(o,n)))
    ELSE '{}'::jsonb END
   -- MGT-236-AC15: the homes where all of a correction is taken back, and what came back of an earlier fee that had other terms.
   || CASE WHEN jsonb_typeof(d->'settledTaken')='array' THEN jsonb_build_object('settledTaken',(SELECT coalesce(jsonb_agg(x.home ORDER BY x.n),'[]'::jsonb)
     FROM jsonb_array_elements_text(d->'settledTaken') WITH ORDINALITY x(home,n))) ELSE '{}'::jsonb END
   || CASE WHEN d->>'feeReturned' ~ '^[0-9]+$' THEN jsonb_build_object('feeReturned',d->>'feeReturned') ELSE '{}'::jsonb END;
$new$);
  amended := replace(amended, $old$    || CASE WHEN jsonb_typeof(l->'correction')='object'$old$, $new$    || CASE WHEN l->>'settled' IN ('rent','utility','other') THEN jsonb_build_object('settled',l->>'settled','month',l->>'month') ELSE '{}'::jsonb END
    || CASE WHEN jsonb_typeof(l->'correction')='object'$new$);
  IF md5(amended) <> 'e8ac178efc14ae4a123005a598ed9a51' THEN RAISE EXCEPTION 'deposit in owner report: app.statement_document was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DO $patch$
DECLARE fn regprocedure := 'app.expense_correction_report(uuid,uuid)'::regprocedure; body text; amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> '5fc7649785e043d278027a8fb6f06fc8' THEN RAISE EXCEPTION 'deposit in owner report: app.expense_correction_report differs from the reviewed text'; END IF;
  amended := body;
  amended := replace(amended, $old$'utility', (SELECT coalesce(sum(r.utility), 0)::text FROM jsonb_to_recordset(d.detail->'receipts') r(collector text, utility numeric) WHERE r.collector = 'company'),$old$, $new$'utility', ((SELECT coalesce(sum(r.utility), 0) FROM jsonb_to_recordset(d.detail->'receipts') r(collector text, utility numeric) WHERE r.collector = 'company')
          + (SELECT coalesce(sum(x.amount_minor), 0) FROM jsonb_to_recordset(d.detail->'settled') x(kind text, collector text, amount_minor numeric) WHERE x.kind = 'utility' AND x.collector = 'company'))::text,
        -- MGT-236-AC2a: money of a move-out settlement that pays the owner's own costs first.
        'settled', (SELECT coalesce(sum(x.amount_minor), 0)::text FROM jsonb_to_recordset(d.detail->'settled') x(kind text, collector text, amount_minor numeric) WHERE x.kind = 'cost' AND x.collector = 'company'),$new$);
  IF md5(amended) <> 'c21b3f75cead33ba1469a4f197bcd452' THEN RAISE EXCEPTION 'deposit in owner report: app.expense_correction_report was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

COMMIT;
