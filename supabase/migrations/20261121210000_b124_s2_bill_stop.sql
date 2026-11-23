-- B-124 S2a (LPQ-50): lease-end unpaid bills. MGT-157-AC1…AC10, TEN-59-AC1/AC2 (Ron 2026-11-21 22:17 PST 「Approve」,
-- 2026-11-22 「All a」). Design note r2 (Codex r2 PASS). Tier 2. Forward-only.
--  * NEW flag lease_end_invoices seeded OFF in platform_settings (never overwritten). Effective only with the org's
--    brand_v3 (PR-008 a); the TS side also requires effective v2 (brandV3EnabledForOrg).
--  * NEW app.b124_stop_commands: one row per (org, actor, request id). Inserted before any lease or invoice lock, so a
--    request id names one command org-wide (a second call with the same key waits on the primary key, then replays
--    or is refused).
--  * NEW app.b124_invoice_stops: the only stored copy of the stop reason besides audit_log.reason. RLS on, no grant.
--  * NEW app.b124_stop_bill (writer), app.b124_stop_history (看紀錄 reader) and app.b124_stop_receipt (the caller's own
--    command receipt by request id, for client reconciliation): service-only SECURITY DEFINER gateways.
--    Admin/manager only for the writer; admin/manager/accountant for the reader.
--  * NEW app.b124_lease_ended: the lease-end display predicate, the complement of B-124 S1's dunning eligibility.
--  * NEW trigger b124_invoice_stop_guard on public.invoices (unflagged): void / written_off can be reached only
--    through the writer in the same transaction, and never left. No existing code writes either value.
--  * Owner readers app.b092_owner_units / app.b092_owner_unit: a counted patch so a written_off invoice is never
--    part of the owner's month bill (unconditional; same rule as void).
-- invoices.void_reason only ever receives the fixed marker 'b124:stopped': tenants and owners can read invoice rows.
-- No ledger posting (MGT-157-AC11, Ron Q11 = A). 0 outbound. B-124 S1 (20261121200000) must be renumbered after this file if
-- it lands later. B-117's copy of the money-page population (app.b117_report_bill_rows) is updated when B-117 lands.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

INSERT INTO public.platform_settings (key, value)
VALUES ('lease_end_invoices', '{"enabled":false,"allowed_org_ids":[]}'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE TABLE app.b124_stop_commands (
  org_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  request_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  bill_month date NOT NULL CHECK (bill_month = date_trunc('month', bill_month)::date),
  kind text NOT NULL CHECK (kind IN ('void','written_off')),
  reason_digest text NOT NULL CHECK (reason_digest ~ '^[0-9a-f]{64}$'),
  -- The ticked bills (MGT-157-AC8 amended, Ron Q13 = A): sorted, distinct, 1..50.
  invoice_ids uuid[] NOT NULL CHECK (cardinality(invoice_ids) BETWEEN 1 AND 50),
  outcome text NOT NULL CHECK (outcome IN ('pending','stopped','already','ineligible')),
  result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (org_id, actor_id, request_id),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases (org_id, id)
);

CREATE TABLE app.b124_invoice_stops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  invoice_id uuid NOT NULL UNIQUE,
  bill_month date NOT NULL,
  actor_id uuid NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('void','written_off')),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 500),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL,
  tx_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (org_id, actor_id, request_id) REFERENCES app.b124_stop_commands (org_id, actor_id, request_id),
  FOREIGN KEY (org_id, invoice_id) REFERENCES public.invoices (org_id, id),
  FOREIGN KEY (org_id, lease_id) REFERENCES public.leases (org_id, id)
);
CREATE INDEX b124_invoice_stops_month_idx ON app.b124_invoice_stops (org_id, lease_id, bill_month);

ALTER TABLE app.b124_stop_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b124_invoice_stops ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b124_stop_commands, app.b124_invoice_stops FROM PUBLIC, anon, authenticated, service_role;

-- The flag for one organization: brand_v3 org override AND lease_end_invoices org override AND platform enabled AND
-- the org in the allowlist. Missing or malformed is OFF.
CREATE FUNCTION app.b124_flag_on(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
 SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key = 'lease_end_invoices'
  WHERE o.id = p_org AND o.feature_flags->'brand_v3' = 'true'::jsonb AND o.feature_flags->'lease_end_invoices' = 'true'::jsonb
   AND f.value->'enabled' = 'true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids') = 'array'
   AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))
$$;

-- Lease-end for display and for the writer: the complement of B-124 S1's dunning eligibility
-- (status='active' AND terminated_on IS NULL AND (moved_out_on IS NULL OR moved_out_on >= D)), restricted to leases
-- that were ever in force. D is the organization's local date. A move-out shows from the day after its date (Ron Q6).
CREATE FUNCTION app.b124_lease_ended(p_status text, p_terminated_on date, p_moved_out_on date, p_today date)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
 SELECT coalesce(p_status IN ('ended','terminated','cancelled')
   OR (p_status = 'active' AND (p_terminated_on IS NOT NULL
     OR (p_moved_out_on IS NOT NULL AND p_today IS NOT NULL AND p_moved_out_on < p_today))), false)
$$;

-- MGT-157-AC4/AC8/AC11 writer. The ticked bills of one lease x billing month (AC8 amended, Ron Q13 = A): every ticked
-- invoice must be an open / partially paid bill of that lease and month with a balance. A bill with any confirmed
-- payment can only be written off (AC11, Ron Q12 = A). Nothing is posted to any ledger (AC11, Ron Q11 = A).
-- Statuses: stopped | already | ineligible (+ code: not_ended, changed, pending, einvoice, paid) | invalid |
-- disabled. A denial (env/session/role) raises 42501 and writes nothing; a request id reused for another payload
-- (lease, month, kind, reason or ticked bills) raises 42501.
-- Lock order: session row, live member row (SHARE), the command key (unique-index wait), the b087 advisory key of
-- the lease (the key assertWithinUnreported takes), the lease row (SHARE), then the target invoices in id order.
CREATE FUNCTION app.b124_stop_bill(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid,
 p_lease uuid, p_month date, p_kind text, p_reason text, p_invoices uuid[])
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '2s' AS $$
DECLARE actor uuid; member_role text; v_reason text; v_digest text; v_rows integer; prior app.b124_stop_commands;
 v_lease record; v_today date; v_ids uuid[]; v_found uuid[]; v_sel uuid[]; v_code text; v_result jsonb; v_amount bigint := 0; r record;
BEGIN
 IF current_setting('app.active_org_id', true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env', true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id = p_live AND live.environment = 'live' AND live.live_org_id IS NULL
  WHERE o.id = p_org AND o.environment::text = p_env AND
   ((p_env = 'live' AND o.id = p_live AND o.live_org_id IS NULL)
    OR (p_env = 'sandbox' AND o.live_org_id = p_live))
 ) THEN RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id = p_session AND x.revoked_at IS NULL AND x.expires_at > clock_timestamp() FOR SHARE;
 IF NOT FOUND OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 IF NOT app.b124_flag_on(p_org) THEN RETURN jsonb_build_object('status', 'disabled'); END IF;
 SELECT m.role::text INTO member_role FROM public.org_members m
 WHERE m.org_id = p_live AND m.user_id = actor AND m.status::text = 'active' FOR SHARE;
 IF member_role IS NULL OR member_role NOT IN ('admin','manager') THEN
  RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 v_reason := btrim(coalesce(p_reason, ''));
 IF p_request IS NULL OR p_lease IS NULL OR p_month IS NULL OR p_month <> date_trunc('month', p_month)::date
   OR p_kind IS NULL OR p_kind NOT IN ('void','written_off') OR char_length(v_reason) NOT BETWEEN 1 AND 500
   OR p_invoices IS NULL OR cardinality(p_invoices) NOT BETWEEN 1 AND 50 OR array_position(p_invoices, NULL) IS NOT NULL
   OR (SELECT count(DISTINCT x) FROM unnest(p_invoices) x) <> cardinality(p_invoices) THEN
  RETURN jsonb_build_object('status', 'invalid');
 END IF;
 SELECT array_agg(x ORDER BY x) INTO v_sel FROM unnest(p_invoices) x;
 -- Another organization's lease (or none) is a denial, before the command key is taken.
 IF NOT EXISTS (SELECT 1 FROM public.leases l WHERE l.org_id = p_org AND l.id = p_lease) THEN
  RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 v_digest := encode(sha256(convert_to(v_reason, 'UTF8')), 'hex');
 -- One request id is one command, whatever lease it names (design note r2 §2.5.1).
 INSERT INTO app.b124_stop_commands (org_id, actor_id, request_id, lease_id, bill_month, kind, reason_digest, invoice_ids, outcome)
 VALUES (p_org, actor, p_request, p_lease, p_month, p_kind, v_digest, v_sel, 'pending')
 ON CONFLICT (org_id, actor_id, request_id) DO NOTHING;
 GET DIAGNOSTICS v_rows = ROW_COUNT;
 IF v_rows = 0 THEN
  SELECT * INTO prior FROM app.b124_stop_commands c WHERE c.org_id = p_org AND c.actor_id = actor AND c.request_id = p_request;
  IF prior.lease_id IS DISTINCT FROM p_lease OR prior.bill_month IS DISTINCT FROM p_month
    OR prior.kind IS DISTINCT FROM p_kind OR prior.reason_digest IS DISTINCT FROM v_digest OR prior.invoice_ids IS DISTINCT FROM v_sel THEN
   RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501';
  END IF;
  RETURN prior.result || jsonb_build_object('replayed', true);
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b087:' || p_org::text || ':' || p_lease::text, 0));
 SELECT l.status::text AS status, l.terminated_on, l.moved_out_on INTO v_lease
 FROM public.leases l WHERE l.org_id = p_org AND l.id = p_lease FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date INTO v_today FROM public.organizations o WHERE o.id = p_org;
 -- The ticked invoices that belong to this lease and month, locked in id order whatever their status.
 SELECT coalesce(array_agg(z.id ORDER BY z.id), ARRAY[]::uuid[]) INTO v_found FROM (
  SELECT i.id FROM public.invoices i
  WHERE i.org_id = p_org AND i.lease_id = p_lease AND i.id = ANY(v_sel) AND i.period_start IS NOT NULL
   AND date_trunc('month', i.period_start)::date = p_month
  ORDER BY i.id FOR UPDATE OF i) z;
 SELECT coalesce(array_agg(i.id ORDER BY i.id), ARRAY[]::uuid[]) INTO v_ids FROM public.invoices i
 WHERE i.id = ANY(v_found) AND i.status IN ('open','partially_paid') AND i.balance_minor > 0 AND i.total_minor > 0;
 IF NOT app.b124_lease_ended(v_lease.status, v_lease.terminated_on, v_lease.moved_out_on, v_today) THEN
  v_code := 'not_ended';
 ELSIF cardinality(v_found) <> cardinality(v_sel) THEN
  v_code := 'changed';
 ELSIF NOT EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = ANY(v_found) AND i.status::text NOT IN ('void','written_off')) THEN
  v_result := jsonb_build_object('status', 'already');
  UPDATE app.b124_stop_commands SET outcome = 'already', result = v_result
  WHERE org_id = p_org AND actor_id = actor AND request_id = p_request;
  RETURN v_result || jsonb_build_object('replayed', false);
 ELSIF cardinality(v_ids) <> cardinality(v_sel) THEN
  -- A ticked bill was paid, stopped or changed since the page was read: refresh and tick again.
  v_code := 'changed';
 -- Any submitted payment on the lease (any source): confirm or return it first (design note §2.3, OQ-4).
 ELSIF EXISTS (SELECT 1 FROM public.payments p WHERE p.org_id = p_org AND p.lease_id = p_lease AND p.status::text = 'submitted') THEN
  v_code := 'pending';
 ELSIF EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = ANY(v_ids) AND i.einvoice_status IN ('issued','allowance_issued')) THEN
  v_code := 'einvoice';
 -- MGT-157-AC11 (Ron Q12 = A): void only a bill with no money against it; a partly paid bill is written off.
 ELSIF p_kind = 'void' AND EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = ANY(v_ids) AND (i.paid_minor > 0
   OR EXISTS (SELECT 1 FROM public.payment_allocations a WHERE a.org_id = p_org AND a.invoice_id = i.id))) THEN
  v_code := 'paid';
 END IF;
 IF v_code IS NOT NULL THEN
  v_result := jsonb_build_object('status', 'ineligible', 'code', v_code);
  UPDATE app.b124_stop_commands SET outcome = 'ineligible', result = v_result
  WHERE org_id = p_org AND actor_id = actor AND request_id = p_request;
  RETURN v_result || jsonb_build_object('replayed', false);
 END IF;
 -- The reason reaches audit_log.reason through fn_audit (admin/accountant RLS) and the stop rows only.
 PERFORM set_config('app.change_reason', v_reason, true), set_config('app.request_id', p_request::text, true);
 FOR r IN SELECT i.id, i.balance_minor, i.currency FROM public.invoices i WHERE i.id = ANY(v_ids) ORDER BY i.id LOOP
  INSERT INTO app.b124_invoice_stops (org_id, lease_id, invoice_id, bill_month, actor_id, request_id, kind, reason,
   amount_minor, currency, tx_id)
  VALUES (p_org, p_lease, r.id, p_month, actor, p_request, p_kind, v_reason, r.balance_minor, r.currency, txid_current());
  UPDATE public.invoices SET status = p_kind::public.invoice_status,
   voided_at = CASE WHEN p_kind = 'void' THEN clock_timestamp() ELSE voided_at END,
   void_reason = CASE WHEN p_kind = 'void' THEN 'b124:stopped' ELSE void_reason END
  WHERE id = r.id;
  v_amount := v_amount + r.balance_minor;
 END LOOP;
 PERFORM set_config('app.change_reason', '', true), set_config('app.request_id', '', true);
 v_result := jsonb_build_object('status', 'stopped', 'kind', p_kind, 'invoices', cardinality(v_ids), 'amountMinor', v_amount::text);
 UPDATE app.b124_stop_commands SET outcome = 'stopped', result = v_result
 WHERE org_id = p_org AND actor_id = actor AND request_id = p_request;
 RETURN v_result || jsonb_build_object('replayed', false);
END $$;

-- 看紀錄 (MGT-157-AC8, R11-STOPPED-ROW): every stop line of one lease x month, newest first. Admin, manager, accountant.
-- NULL when the flag is OFF. The reason never leaves this function for any other role.
CREATE FUNCTION app.b124_stop_history(p_org uuid, p_live uuid, p_env text, p_session uuid, p_lease uuid, p_month date)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor uuid; member_role text; result jsonb;
BEGIN
 IF current_setting('app.active_org_id', true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env', true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id = p_live AND live.environment = 'live' AND live.live_org_id IS NULL
  WHERE o.id = p_org AND o.environment::text = p_env AND
   ((p_env = 'live' AND o.id = p_live AND o.live_org_id IS NULL)
    OR (p_env = 'sandbox' AND o.live_org_id = p_live))
 ) THEN RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id = p_session AND x.revoked_at IS NULL AND x.expires_at > clock_timestamp() FOR SHARE;
 IF NOT FOUND OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 IF NOT app.b124_flag_on(p_org) THEN RETURN NULL; END IF;
 SELECT m.role::text INTO member_role FROM public.org_members m
 WHERE m.org_id = p_live AND m.user_id = actor AND m.status::text = 'active' FOR SHARE;
 IF member_role IS NULL OR member_role NOT IN ('admin','manager','accountant') THEN
  RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 IF p_lease IS NULL OR p_month IS NULL THEN RETURN '[]'::jsonb; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'kind', s.kind, 'reason', s.reason, 'amountMinor', s.amount_minor::text, 'currency', btrim(s.currency),
   'month', to_char(s.bill_month, 'YYYY-MM'),
   'charge', CASE WHEN NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = s.org_id AND il.invoice_id = s.invoice_id AND il.charge_type <> 'rent') THEN 'rent'
     WHEN NOT EXISTS (SELECT 1 FROM public.invoice_lines il WHERE il.org_id = s.org_id AND il.invoice_id = s.invoice_id AND il.charge_type <> 'utility') THEN 'utility'
     ELSE 'bill' END,
   'actor', coalesce(nullif(btrim(p.display_name), ''), p.email::text, ''),
   'at', to_char(s.created_at AT TIME ZONE o.timezone, 'YYYY-MM-DD"T"HH24:MI'))
  ORDER BY s.created_at DESC, s.id), '[]'::jsonb)
 INTO result
 FROM app.b124_invoice_stops s JOIN public.organizations o ON o.id = s.org_id
 LEFT JOIN public.profiles p ON p.id = s.actor_id
 WHERE s.org_id = p_org AND s.lease_id = p_lease AND s.bill_month = p_month;
 RETURN result;
END $$;

-- Receipt lookup (PR-059 a): the stored outcome of one of the caller's own stop commands, by request id, so a client
-- whose earlier send is unresolved reconciles before it shows success. Read-only; admin/manager of this organization;
-- the caller's own commands only (actor = the session's user); never the reason. Statuses: found (+ outcome, result)
-- | none | disabled | invalid. A denial raises 42501.
CREATE FUNCTION app.b124_stop_receipt(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor uuid; member_role text; c app.b124_stop_commands;
BEGIN
 IF current_setting('app.active_org_id', true) IS DISTINCT FROM p_org::text
   OR current_setting('app.env', true) IS DISTINCT FROM p_env
   OR NOT EXISTS (
  SELECT 1 FROM public.organizations o
  JOIN public.organizations live ON live.id = p_live AND live.environment = 'live' AND live.live_org_id IS NULL
  WHERE o.id = p_org AND o.environment::text = p_env AND
   ((p_env = 'live' AND o.id = p_live AND o.live_org_id IS NULL)
    OR (p_env = 'sandbox' AND o.live_org_id = p_live))
 ) THEN RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 SELECT x.user_id INTO actor FROM public.auth_sessions x
 WHERE x.id = p_session AND x.revoked_at IS NULL AND x.expires_at > clock_timestamp() FOR SHARE;
 IF NOT FOUND OR actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 IF NOT app.b124_flag_on(p_org) THEN RETURN jsonb_build_object('status', 'disabled'); END IF;
 SELECT m.role::text INTO member_role FROM public.org_members m
 WHERE m.org_id = p_live AND m.user_id = actor AND m.status::text = 'active' FOR SHARE;
 IF member_role IS NULL OR member_role NOT IN ('admin','manager') THEN
  RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501'; END IF;
 IF p_request IS NULL THEN RETURN jsonb_build_object('status', 'invalid'); END IF;
 SELECT * INTO c FROM app.b124_stop_commands x WHERE x.org_id = p_org AND x.actor_id = actor AND x.request_id = p_request;
 IF NOT FOUND OR c.outcome = 'pending' THEN RETURN jsonb_build_object('status', 'none'); END IF;
 RETURN jsonb_build_object('status', 'found', 'outcome', c.outcome, 'result', c.result);
END $$;

-- MGT-157-AC4 (server enforces): no application role (authenticated, anon, service_role) can move an invoice into
-- void / written_off, or out of them (no undo, R11-STOPPED-ROW). The application reaches the database only through
-- those roles (tx: SET LOCAL ROLE authenticated; svc: service_role), so the only way in is app.b124_stop_bill, which
-- runs as the migration/owner role after its own admission. That role (migrations, seeds, test fixtures, definer
-- bodies) is not an application path. SECURITY INVOKER so current_user is the caller's role. fn_invoice_recalc never
-- touches either status (its status update is limited to open/partially paid/paid rows). Unflagged: no existing code
-- moves an invoice into or out of these statuses.
CREATE FUNCTION app.b124_invoice_stop_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF NEW.status IS NOT DISTINCT FROM OLD.status OR current_user NOT IN ('authenticated','anon','service_role') THEN RETURN NEW; END IF;
 IF OLD.status::text IN ('void','written_off') THEN
  RAISE EXCEPTION 'Bill status locked' USING ERRCODE = '23514';
 END IF;
 IF NEW.status::text IN ('void','written_off') THEN
  RAISE EXCEPTION 'Bill stop unavailable' USING ERRCODE = '42501';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER b124_invoice_stop_guard BEFORE UPDATE OF status ON public.invoices
 FOR EACH ROW EXECUTE FUNCTION app.b124_invoice_stop_guard();

REVOKE ALL ON FUNCTION app.b124_flag_on(uuid), app.b124_invoice_stop_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app.b124_lease_ended(text,date,date,date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app.b124_lease_ended(text,date,date,date) TO authenticated, service_role;
REVOKE ALL ON FUNCTION app.b124_stop_bill(uuid,uuid,text,uuid,uuid,uuid,date,text,text,uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b124_stop_bill(uuid,uuid,text,uuid,uuid,uuid,date,text,text,uuid[]) TO service_role;
REVOKE ALL ON FUNCTION app.b124_stop_receipt(uuid,uuid,text,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b124_stop_receipt(uuid,uuid,text,uuid,uuid) TO service_role;
REVOKE ALL ON FUNCTION app.b124_stop_history(uuid,uuid,text,uuid,uuid,date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.b124_stop_history(uuid,uuid,text,uuid,uuid,date) TO service_role;

-- Owner readers (design note r2 §1.2, Codex r1 BLOCKING 1): a written_off invoice is not part of the owner's month
-- bill, the same rule as void (MGT-157-AC12, Ron Q15 = A). Counted patch from the live definitions: exactly one
-- occurrence per function; owner, ACL, SECURITY DEFINER and proconfig are kept by CREATE OR REPLACE and re-checked.
DO $b124_owner$
DECLARE v_sig text; v_def text; v_new text; v_acl text; v_cfg text[]; v_owner oid; v_n integer;
 v_old constant text := $q$i.status NOT IN ('draft','void')$q$;
 v_rep constant text := $q$i.status NOT IN ('draft','void','written_off')$q$;
BEGIN
 FOREACH v_sig IN ARRAY ARRAY['app.b092_owner_units(uuid,uuid,text,uuid)', 'app.b092_owner_unit(uuid,uuid,text,uuid,uuid,uuid)'] LOOP
  IF to_regprocedure(v_sig) IS NULL THEN RAISE EXCEPTION 'B-124 owner patch: % is missing', v_sig; END IF;
  SELECT pg_get_functiondef(p.oid), p.proacl::text, p.proconfig, p.proowner INTO v_def, v_acl, v_cfg, v_owner
  FROM pg_proc p WHERE p.oid = v_sig::regprocedure;
  v_n := (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old);
  IF v_n <> 1 OR position('written_off' IN v_def) > 0 THEN
   RAISE EXCEPTION 'B-124 owner patch: % has % occurrence(s) of the void-only predicate, expected 1', v_sig, v_n;
  END IF;
  v_new := replace(v_def, v_old, v_rep);
  EXECUTE v_new;
  IF (SELECT p.proacl::text IS DISTINCT FROM v_acl OR p.proconfig IS DISTINCT FROM v_cfg OR p.proowner <> v_owner OR NOT p.prosecdef
      FROM pg_proc p WHERE p.oid = v_sig::regprocedure) THEN
   RAISE EXCEPTION 'B-124 owner patch: % changed its ACL, owner, config or security', v_sig;
  END IF;
 END LOOP;
END $b124_owner$;
COMMIT;
