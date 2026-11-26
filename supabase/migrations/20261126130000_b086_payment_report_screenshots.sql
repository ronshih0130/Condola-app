-- TEN-53-AC2/4/6/8/9, MGT-156-AC4/5/6, MGT-136-AC4; DESIGN-r2.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';
DO $$ BEGIN
 IF to_regclass('storage.buckets') IS NOT NULL THEN
  INSERT INTO storage.buckets(id,name,"public",file_size_limit,allowed_mime_types)
  VALUES('payment-report-screenshots-private','payment-report-screenshots-private',false,5242880,ARRAY['image/jpeg','image/png','image/webp']) ON CONFLICT(id) DO NOTHING;
  IF NOT EXISTS(SELECT 1 FROM storage.buckets WHERE id='payment-report-screenshots-private' AND "public" IS FALSE
   AND file_size_limit=5242880 AND allowed_mime_types=ARRAY['image/jpeg','image/png','image/webp']) THEN
   RAISE EXCEPTION 'Screenshot bucket has unsafe configuration' USING ERRCODE='23514';
  END IF;
 END IF;
END $$;
CREATE TABLE app.b086_upload_intents(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), org_id uuid NOT NULL, lease_id uuid NOT NULL,
 actor_id uuid NOT NULL, session_id uuid NOT NULL, request_id uuid NOT NULL, edit_payment_id uuid,
 mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
 size_bytes int NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880), storage_path text NOT NULL UNIQUE,
 sha256 text CHECK(sha256 ~ '^[a-f0-9]{64}$'), status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','verified','attached','discarded')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 hour',
 result_payment_id uuid, submit_digest text,
 UNIQUE(org_id,actor_id,request_id), UNIQUE(org_id,lease_id,id),
 FOREIGN KEY(org_id,lease_id) REFERENCES public.leases(org_id,id),
 FOREIGN KEY(org_id,edit_payment_id) REFERENCES public.payments(org_id,id),
 FOREIGN KEY(org_id,result_payment_id) REFERENCES public.payments(org_id,id),
 CHECK(storage_path='org/'||org_id||'/payment-reports/'||id||'/sealed'),
 CHECK(status NOT IN ('verified','attached') OR sha256 IS NOT NULL),
 CHECK((status='attached')=(result_payment_id IS NOT NULL))
);
ALTER TABLE public.payments ADD CONSTRAINT b086_payment_identity UNIQUE(org_id,lease_id,id);
CREATE TABLE app.b086_report_screenshots(
 id uuid PRIMARY KEY, org_id uuid NOT NULL, lease_id uuid NOT NULL, intent_id uuid NOT NULL UNIQUE,
 storage_path text NOT NULL UNIQUE, mime text NOT NULL CHECK(mime IN ('image/jpeg','image/png','image/webp')),
 size_bytes int NOT NULL CHECK(size_bytes BETWEEN 1 AND 5242880), sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(org_id,lease_id,id), FOREIGN KEY(org_id,lease_id,intent_id) REFERENCES app.b086_upload_intents(org_id,lease_id,id),
 CHECK(storage_path='org/'||org_id||'/payment-reports/'||intent_id||'/sealed')
);
CREATE TABLE app.b086_report_screenshot_links(
 org_id uuid NOT NULL, lease_id uuid NOT NULL, payment_id uuid PRIMARY KEY, asset_id uuid NOT NULL,
 FOREIGN KEY(org_id,lease_id,payment_id) REFERENCES public.payments(org_id,lease_id,id),
 FOREIGN KEY(org_id,lease_id,asset_id) REFERENCES app.b086_report_screenshots(org_id,lease_id,id)
);
ALTER TABLE app.b086_upload_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b086_report_screenshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.b086_report_screenshot_links ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.b086_upload_intents,app.b086_report_screenshots,app.b086_report_screenshot_links FROM PUBLIC,anon,authenticated,service_role;
ALTER TABLE app.handover_gc_tombstones DROP CONSTRAINT handover_gc_tombstones_storage_path_check,
 ADD CONSTRAINT handover_gc_tombstones_storage_path_check CHECK(
 storage_path ~ '^org/[0-9a-f-]{36}/handover/[0-9a-f-]{36}/[0-9a-f-]{36}(/sealed)?$' OR
 storage_path ~ '^org/[0-9a-f-]{36}/settlements/[0-9a-f-]{36}/lines/[0-9a-f-]{36}/[0-9a-f-]{36}/sealed$' OR
 storage_path ~ '^org/[0-9a-f-]{36}/payment-reports/[0-9a-f-]{36}/sealed$');
ALTER TABLE app.handover_gc_attempts DROP CONSTRAINT handover_gc_attempts_outcome_check,
 ADD CONSTRAINT handover_gc_attempts_outcome_check CHECK(outcome IN ('delete_accepted','storage_unavailable','skipped_unsafe'));
ALTER TABLE app.handover_gc_tombstones DROP CONSTRAINT handover_gc_tombstones_reason_check,
 ADD CONSTRAINT handover_gc_tombstones_reason_check CHECK(reason IN ('demo_reset','b086_unbound'));

CREATE FUNCTION app.b086_enabled(p_org uuid,p_env_v2 boolean DEFAULT false) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='tenant_payment_screenshots'
 WHERE o.id=p_org AND (p_env_v2 IS TRUE OR o.feature_flags->'brand_v2'='true'::jsonb) AND o.feature_flags->'brand_v3'='true'::jsonb
 AND o.feature_flags->'tenant_payment_screenshots'='true'::jsonb AND f.value->'enabled'='true'::jsonb
 AND jsonb_typeof(f.value->'allowed_org_ids')='array' AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))
$$;
-- All authority is re-read, including after storage I/O. No lease/payment locks here; session revocation waits for the short transaction.
CREATE FUNCTION app.b086_admit(p_org uuid,p_live uuid,p_env text,p_session uuid) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid;
BEGIN
 PERFORM app.b011_scope(p_org,p_live,p_env);
 SELECT user_id INTO a FROM public.auth_sessions WHERE id=p_session AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE;
 IF a IS NULL OR a IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 RETURN a;
END $$;
CREATE FUNCTION app.b086_tenant(p_org uuid,p_lease uuid,p_actor uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT NOT EXISTS(SELECT 1 FROM public.org_members m JOIN public.organizations o ON o.id=m.org_id WHERE m.user_id=p_actor AND m.status='active' AND o.environment='live')
 AND EXISTS(SELECT 1 FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
 JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
 WHERE l.org_id=p_org AND l.id=p_lease AND lp.role IN ('primary','co_tenant','occupant')
 AND c.user_id=p_actor AND c.is_tenant AND c.archived_at IS NULL)
$$;
CREATE FUNCTION app.b086_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE i app.b086_upload_intents; a app.b086_report_screenshots; p public.payments;
BEGIN
 IF TG_OP IN ('DELETE','TRUNCATE') OR current_user IS DISTINCT FROM (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE oid='app.b086_admit'::regproc)
 THEN RAISE EXCEPTION 'Screenshot immutable' USING ERRCODE='42501'; END IF;
 IF TG_TABLE_NAME<>'b086_upload_intents' AND TG_OP='UPDATE' THEN RAISE EXCEPTION 'Screenshot immutable' USING ERRCODE='42501'; END IF;
 IF TG_OP='INSERT' THEN
  IF TG_TABLE_NAME='b086_upload_intents' THEN
   IF NEW.status<>'pending' OR NEW.sha256 IS NOT NULL OR NEW.result_payment_id IS NOT NULL OR NEW.submit_digest IS NOT NULL THEN
    RAISE EXCEPTION 'Intent must start pending' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='b086_report_screenshots' THEN
   SELECT * INTO i FROM app.b086_upload_intents WHERE id=NEW.intent_id;
   IF i.id IS NULL OR i.status<>'verified' OR NEW.id<>i.id OR NEW.org_id<>i.org_id OR NEW.lease_id<>i.lease_id
    OR NEW.storage_path<>i.storage_path OR NEW.sha256 IS DISTINCT FROM i.sha256 OR NEW.mime<>i.mime OR NEW.size_bytes<>i.size_bytes OR NEW.created_by<>i.actor_id
    OR i.expires_at<=clock_timestamp() OR EXISTS(SELECT 1 FROM app.handover_gc_tombstones WHERE storage_path=i.storage_path)
   THEN RAISE EXCEPTION 'Unverified screenshot' USING ERRCODE='23514'; END IF;
  ELSE
   SELECT * INTO a FROM app.b086_report_screenshots WHERE id=NEW.asset_id;
   SELECT * INTO p FROM public.payments WHERE id=NEW.payment_id;
   SELECT * INTO i FROM app.b086_upload_intents WHERE id=a.intent_id;
   IF a.id IS NULL OR p.id IS NULL OR p.status<>'submitted' OR p.source<>'tenant_portal' OR p.submitted_by IS DISTINCT FROM a.created_by
    OR NOT ((i.status='verified' AND i.edit_payment_id IS NOT DISTINCT FROM p.replaces_payment_id)
      OR EXISTS(SELECT 1 FROM app.b086_report_screenshot_links l WHERE l.org_id=p.org_id AND l.payment_id=p.replaces_payment_id AND l.asset_id=a.id))
   THEN RAISE EXCEPTION 'Invalid screenshot link' USING ERRCODE='23514'; END IF;
  END IF;
 END IF;
 IF TG_TABLE_NAME='b086_upload_intents' AND TG_OP='UPDATE' THEN
  IF (to_jsonb(NEW)-ARRAY['status','sha256','result_payment_id','submit_digest']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','sha256','result_payment_id','submit_digest'])
   OR NOT ((OLD.status='pending' AND NEW.status IN ('verified','discarded')) OR (OLD.status='verified' AND NEW.status IN ('attached','discarded')))
   OR (OLD.sha256 IS NOT NULL AND NEW.sha256 IS DISTINCT FROM OLD.sha256) THEN RAISE EXCEPTION 'Invalid screenshot transition' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER b086_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b086_upload_intents FOR EACH ROW EXECUTE FUNCTION app.b086_guard();
CREATE TRIGGER b086_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b086_report_screenshots FOR EACH ROW EXECUTE FUNCTION app.b086_guard();
CREATE TRIGGER b086_guard BEFORE INSERT OR UPDATE OR DELETE ON app.b086_report_screenshot_links FOR EACH ROW EXECUTE FUNCTION app.b086_guard();
CREATE TRIGGER b086_guard_truncate BEFORE TRUNCATE ON app.b086_upload_intents FOR EACH STATEMENT EXECUTE FUNCTION app.b086_guard();
CREATE TRIGGER b086_guard_truncate BEFORE TRUNCATE ON app.b086_report_screenshots FOR EACH STATEMENT EXECUTE FUNCTION app.b086_guard();
CREATE TRIGGER b086_guard_truncate BEFORE TRUNCATE ON app.b086_report_screenshot_links FOR EACH STATEMENT EXECUTE FUNCTION app.b086_guard();

CREATE FUNCTION app.b086_prepare(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_lease uuid,p_edit uuid,p_mime text,p_size int,p_env_v2 boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a uuid; i app.b086_upload_intents; u uuid:=gen_random_uuid();
BEGIN
 IF NOT app.b086_enabled(p_org,p_env_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 a:=app.b086_admit(p_org,p_live,p_env,p_session);
 IF NOT app.b086_tenant(p_org,p_lease,a) OR NOT EXISTS(SELECT 1 FROM public.leases WHERE org_id=p_org AND id=p_lease AND status IN ('active','pending_signature'))
 OR (p_edit IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.payments WHERE org_id=p_org AND lease_id=p_lease AND id=p_edit AND source='tenant_portal' AND submitted_by=a AND status='submitted'))
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_request IS NULL OR p_mime IS NULL OR p_mime NOT IN ('image/jpeg','image/png','image/webp') OR p_size IS NULL OR p_size NOT BETWEEN 1 AND 5242880 THEN RAISE EXCEPTION 'errors.required'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b086:'||p_org||':'||a||':'||p_request,0));
 SELECT * INTO i FROM app.b086_upload_intents WHERE org_id=p_org AND actor_id=a AND request_id=p_request;
 IF FOUND THEN
  IF i.session_id<>p_session OR i.lease_id<>p_lease OR i.edit_payment_id IS DISTINCT FROM p_edit OR i.mime<>p_mime OR i.size_bytes<>p_size
   OR i.status IN ('attached','discarded') OR i.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'errors.photoStorage'; END IF;
  RETURN jsonb_build_object('status','prepared','intentId',i.id,'replayed',true);
 END IF;
 INSERT INTO app.b086_upload_intents(id,org_id,lease_id,actor_id,session_id,request_id,edit_payment_id,mime,size_bytes,storage_path)
 VALUES(u,p_org,p_lease,a,p_session,p_request,p_edit,p_mime,p_size,'org/'||p_org||'/payment-reports/'||u||'/sealed');
 RETURN jsonb_build_object('status','prepared','intentId',u,'replayed',false);
END $$;

-- Only intent locks; lease/payment are plain reads, never acquired after this lock.
CREATE FUNCTION app.b086_bytes(p_org uuid,p_live uuid,p_env text,p_session uuid,p_intent uuid,p_hash text,p_env_v2 boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a uuid; i app.b086_upload_intents;
BEGIN
 IF NOT app.b086_enabled(p_org,p_env_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 a:=app.b086_admit(p_org,p_live,p_env,p_session);
 SELECT * INTO i FROM app.b086_upload_intents WHERE id=p_intent AND org_id=p_org FOR UPDATE;
 IF i.id IS NULL OR i.actor_id<>a OR i.session_id<>p_session OR i.status NOT IN ('pending','verified') OR i.expires_at<=clock_timestamp()
 OR NOT app.b086_tenant(p_org,i.lease_id,a) OR NOT EXISTS(SELECT 1 FROM public.leases WHERE org_id=p_org AND id=i.lease_id AND status IN ('active','pending_signature'))
 OR (i.edit_payment_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.payments WHERE org_id=p_org AND id=i.edit_payment_id AND status='submitted' AND submitted_by=a))
 OR EXISTS(SELECT 1 FROM app.handover_gc_tombstones WHERE storage_path=i.storage_path)
 THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF p_hash IS NOT NULL THEN
  IF p_hash !~ '^[a-f0-9]{64}$' OR (i.sha256 IS NOT NULL AND i.sha256<>p_hash) THEN RAISE EXCEPTION 'errors.photoStorage'; END IF;
  IF i.status='pending' THEN UPDATE app.b086_upload_intents SET status='verified',sha256=p_hash WHERE id=i.id; i.sha256:=p_hash; END IF;
 END IF;
 RETURN jsonb_build_object('status','ready','path',i.storage_path,'mime',i.mime,'size',i.size_bytes,'sha256',i.sha256);
END $$;
-- Called only inside a payment transaction after lease/payment locks. No public EXECUTE.
CREATE FUNCTION app.b086_attach(p_org uuid,p_session uuid,p_actor uuid,p_payment uuid,p_intent uuid,p_digest text,p_env_v2 boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE i app.b086_upload_intents; p public.payments;
BEGIN
 IF NOT app.b086_enabled(p_org,p_env_v2) THEN RAISE EXCEPTION 'errors.notFound'; END IF;
 SELECT * INTO p FROM public.payments WHERE org_id=p_org AND id=p_payment;
 SELECT * INTO i FROM app.b086_upload_intents WHERE org_id=p_org AND id=p_intent FOR UPDATE;
 IF p.id IS NULL OR p.status<>'submitted' OR p.source<>'tenant_portal' OR p.submitted_by IS DISTINCT FROM p_actor
 OR i.id IS NULL OR i.actor_id<>p_actor OR i.session_id<>p_session OR i.lease_id<>p.lease_id
 OR i.edit_payment_id IS DISTINCT FROM p.replaces_payment_id OR i.status<>'verified' OR i.expires_at<=clock_timestamp()
 OR EXISTS(SELECT 1 FROM app.handover_gc_tombstones WHERE storage_path=i.storage_path) THEN RAISE EXCEPTION 'errors.photoStorage'; END IF;
 INSERT INTO app.b086_report_screenshots(id,org_id,lease_id,intent_id,storage_path,mime,size_bytes,sha256,created_by)
 VALUES(i.id,p_org,i.lease_id,i.id,i.storage_path,i.mime,i.size_bytes,i.sha256,p_actor);
 INSERT INTO app.b086_report_screenshot_links VALUES(p_org,i.lease_id,p.id,i.id);
 UPDATE app.b086_upload_intents SET status='attached',result_payment_id=p.id,submit_digest=p_digest WHERE id=i.id;
END $$;

-- No separate receipt: the consumed intent is the retry record for screenshot-bearing submits.
CREATE FUNCTION app.b086_submit(p_org uuid,p_live uuid,p_env text,p_session uuid,p_lease uuid,p_intent uuid,p_amount bigint,p_paid date,p_last5 text,p_ref text,p_env_v2 boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
DECLARE a uuid; i app.b086_upload_intents; l public.leases; n uuid; c uuid; d text; bal bigint; pending bigint;
BEGIN
 IF NOT app.b086_enabled(p_org,p_env_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 a:=app.b086_admit(p_org,p_live,p_env,p_session);
 IF NOT app.b086_tenant(p_org,p_lease,a) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('b087:'||p_org||':'||p_lease,0));
 SELECT * INTO l FROM public.leases WHERE org_id=p_org AND id=p_lease AND status IN ('active','pending_signature');
 IF l.id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 d:=md5(jsonb_build_array(p_lease,p_amount,p_paid,nullif(p_last5,''),nullif(p_ref,''))::text);
 -- Do not lock intent until payment insertion's existing trigger/FK locks are complete.
 SELECT * INTO i FROM app.b086_upload_intents WHERE org_id=p_org AND id=p_intent;
 IF i.id IS NULL OR i.actor_id<>a OR i.session_id<>p_session OR i.lease_id<>p_lease OR i.edit_payment_id IS NOT NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF i.status='attached' THEN
  IF i.submit_digest IS DISTINCT FROM d THEN RAISE EXCEPTION 'errors.photoStorage'; END IF;
  RETURN jsonb_build_object('status','submitted','paymentId',i.result_payment_id,'replayed',true);
 END IF;
 IF p_amount IS NULL OR p_amount<=0 OR p_paid IS NULL OR (l.currency='TWD' AND coalesce(p_last5,'') !~ '^[0-9]{5}$')
 OR (nullif(p_last5,'') IS NOT NULL AND p_last5 !~ '^[0-9]{5}$') THEN RAISE EXCEPTION 'errors.amount'; END IF;
 SELECT (SELECT coalesce(sum(balance_minor),0) FROM public.invoices WHERE org_id=p_org AND lease_id=p_lease AND status IN ('open','partially_paid')),
 (SELECT coalesce(sum(amount_minor),0) FROM public.payments WHERE org_id=p_org AND lease_id=p_lease AND source='tenant_portal' AND status='submitted') INTO bal,pending;
 IF bal<=0 THEN RAISE EXCEPTION 'errors.noInvoice'; END IF;
 IF p_amount>bal THEN RAISE EXCEPTION 'errors.amountTooHigh'; END IF;
 IF p_amount>bal-pending THEN RAISE EXCEPTION 'errors.amountOverUnreported'; END IF;
 SELECT c0.id INTO c FROM public.lease_parties lp JOIN public.contacts c0 ON c0.org_id=lp.org_id AND c0.id=lp.contact_id
 WHERE lp.org_id=p_org AND lp.lease_id=p_lease AND c0.user_id=a AND c0.is_tenant AND c0.archived_at IS NULL LIMIT 1;
 INSERT INTO public.payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,reference,status,source,submitted_by)
 VALUES(p_org,l.property_id,p_lease,c,l.currency,p_amount,p_paid,CASE WHEN l.currency='USD' THEN 'zelle'::public.payment_method ELSE 'bank_transfer'::public.payment_method END,
 nullif(p_last5,''),nullif(p_ref,''),'submitted','tenant_portal',a) RETURNING id INTO n;
 PERFORM app.b086_attach(p_org,p_session,a,n,p_intent,d,p_env_v2);
 PERFORM app.b086_admit(p_org,p_live,p_env,p_session);
 RETURN jsonb_build_object('status','submitted','paymentId',n,'replayed',false);
END $$;

CREATE FUNCTION app.b086_discard(p_org uuid,p_live uuid,p_env text,p_session uuid,p_intent uuid,p_env_v2 boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid; i app.b086_upload_intents;
BEGIN
 IF NOT app.b086_enabled(p_org,p_env_v2) THEN RETURN '{"status":"disabled"}'; END IF;
 a:=app.b086_admit(p_org,p_live,p_env,p_session);
 SELECT * INTO i FROM app.b086_upload_intents WHERE org_id=p_org AND id=p_intent FOR UPDATE;
 IF i.id IS NULL OR i.actor_id<>a OR i.session_id<>p_session OR NOT app.b086_tenant(p_org,i.lease_id,a) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
 IF i.status='attached' OR EXISTS(SELECT 1 FROM app.b086_report_screenshots WHERE intent_id=i.id) THEN RAISE EXCEPTION 'errors.photoStorage'; END IF;
 IF i.status<>'discarded' THEN UPDATE app.b086_upload_intents SET status='discarded' WHERE id=i.id; END IF;
 INSERT INTO app.handover_gc_tombstones(storage_path,reason) VALUES(i.storage_path,'b086_unbound') ON CONFLICT(storage_path) DO NOTHING;
 RETURN '{"status":"discarded"}';
END $$;
-- Operator-only expiry enrollment into existing GC. No scheduler and no deletion of attached evidence.
CREATE FUNCTION app.b086_expire(p_limit int) RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE i app.b086_upload_intents; n int:=0;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'errors.required'; END IF;
 FOR i IN SELECT * FROM app.b086_upload_intents WHERE status IN ('pending','verified') AND expires_at<=clock_timestamp() ORDER BY expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED LOOP
  IF NOT EXISTS(SELECT 1 FROM app.b086_report_screenshots WHERE intent_id=i.id) THEN
   UPDATE app.b086_upload_intents SET status='discarded' WHERE id=i.id;
   INSERT INTO app.handover_gc_tombstones(storage_path,reason) VALUES(i.storage_path,'b086_unbound') ON CONFLICT(storage_path) DO NOTHING;
   n:=n+1;
  END IF;
 END LOOP;
 RETURN n;
END $$;

CREATE FUNCTION app.b086_read(p_org uuid,p_live uuid,p_env text,p_session uuid,p_kind text,p_payment uuid,p_view text,p_statement uuid,p_env_v2 boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a uuid; p public.payments; role_name text; allowed boolean:=false; x app.b086_report_screenshots;
BEGIN
 IF NOT app.b086_enabled(p_org,p_env_v2) THEN RETURN NULL; END IF;
 a:=app.b086_admit(p_org,p_live,p_env,p_session);
 SELECT * INTO p FROM public.payments WHERE org_id=p_org AND id=p_payment AND source='tenant_portal';
 IF p.id IS NULL THEN RETURN NULL; END IF;
 IF p_kind='tenant' AND p_view='own' THEN
  allowed:=p.submitted_by=a AND p.status<>'withdrawn' AND app.b086_tenant(p_org,p.lease_id,a);
 ELSIF p_kind='staff' AND p_view IN ('confirm','history') THEN
  IF app.b056_member_paused(p_live,a) THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE='42501'; END IF;
  SELECT m.role::text INTO role_name FROM public.org_members m WHERE m.org_id=p_live AND m.user_id=a AND m.status='active';
  allowed:=CASE p_view WHEN 'confirm' THEN role_name IN ('admin','manager','accountant') AND p.status='submitted' ELSE role_name IN ('admin','manager') END;
  IF allowed THEN PERFORM public.b017_authorize(p_org,a,p_session,'pay.record',false); END IF;
 ELSIF p_kind='owner' AND p_view='owner' AND p.status='confirmed' AND p_statement IS NOT NULL THEN
  -- Full issued-statement provenance, matching ownerStatementRentSource; all rent lines must resolve.
  SELECT EXISTS(
   SELECT 1 FROM public.owner_statements s JOIN public.contacts c ON c.org_id=s.org_id AND c.id=s.owner_contact_id
   WHERE s.org_id=p_org AND s.id=p_statement AND s.status='issued' AND c.user_id=a AND c.is_owner AND c.archived_at IS NULL
   AND NOT EXISTS(SELECT 1 FROM public.owner_statement_lines sl WHERE sl.org_id=p_org AND sl.statement_id=s.id AND sl.property_id IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM public.property_owners po JOIN public.contacts oc ON oc.org_id=po.org_id AND oc.id=po.owner_contact_id
     WHERE po.org_id=p_org AND po.property_id=sl.property_id AND oc.user_id=a AND oc.is_owner AND oc.archived_at IS NULL
     AND po.effective_from<=(clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.organizations WHERE id=p_org))::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.organizations WHERE id=p_org))::date)))
   AND EXISTS(SELECT 1 FROM public.property_owners po WHERE po.org_id=p_org AND po.owner_contact_id=c.id AND po.property_id=p.property_id
     AND po.effective_from<=(clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.organizations WHERE id=p_org))::date AND (po.effective_to IS NULL OR po.effective_to>(clock_timestamp() AT TIME ZONE (SELECT timezone FROM public.organizations WHERE id=p_org))::date))
   AND EXISTS(
    SELECT 1 FROM (
     SELECT sl.id,sl.amount_minor,q.id payment_id,q.amount_minor payment_amount,
      sum(sl.amount_minor) OVER(PARTITION BY q.id) attributed
     FROM public.owner_statement_lines sl LEFT JOIN public.payments q ON q.org_id=sl.org_id AND q.ledger_transaction_id=sl.ledger_transaction_id
      AND q.property_id=sl.property_id AND q.currency=s.currency AND q.status='confirmed' AND NOT q.is_deposit
      AND q.paid_on BETWEEN s.period_start AND s.period_end AND q.confirmed_at<=s.issued_at AND q.updated_at<=s.issued_at
     WHERE sl.org_id=p_org AND sl.statement_id=s.id AND sl.line_type='rent'
    ) lines HAVING count(*)>0 AND count(*)=count(DISTINCT id)
      AND bool_and(payment_id IS NOT NULL AND amount_minor>0 AND attributed>0 AND attributed<=payment_amount)
      AND sum(amount_minor)=s.rent_received_minor AND bool_or(payment_id=p.id)
   )
  ) INTO allowed;
 END IF;
 IF allowed IS NOT TRUE THEN RETURN NULL; END IF;
 SELECT asset.* INTO x FROM app.b086_report_screenshot_links link JOIN app.b086_report_screenshots asset
 ON asset.org_id=link.org_id AND asset.lease_id=link.lease_id AND asset.id=link.asset_id
 WHERE link.org_id=p_org AND link.payment_id=p.id AND link.lease_id=p.lease_id;
 IF x.id IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('path',x.storage_path,'mime',x.mime,'size',x.size_bytes,'sha256',x.sha256);
END $$;

-- Extend B-117 without a new receipt or reversed lock order.
CREATE FUNCTION app.b117_change_report(p_org uuid, p_live uuid, p_env text, p_session uuid, p_request uuid, p_payment uuid,
  p_kind text, p_amount_minor bigint, p_paid_on date, p_last5 text, p_reference text, p_env_v2 boolean, p_intent uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET lock_timeout = '3s' AS $$
DECLARE
  v_actor uuid; v_lease_id uuid; v_currency text; v_pay record; v_prior record; v_digest text;
  v_balance bigint; v_pending bigint; v_new uuid; v_last5 text := nullif(p_last5, ''); v_ref text := nullif(p_reference, '');
BEGIN
  IF current_setting('app.active_org_id', true) IS DISTINCT FROM p_org::text
     OR current_setting('app.env', true) IS DISTINCT FROM p_env
     OR NOT EXISTS (SELECT 1 FROM public.organizations o
       JOIN public.organizations live ON live.id = p_live AND live.environment = 'live' AND live.live_org_id IS NULL
      WHERE o.id = p_org AND o.environment::text = p_env
        AND ((p_env = 'live' AND o.id = p_live AND o.live_org_id IS NULL) OR (p_env = 'sandbox' AND o.live_org_id = p_live))) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT x.user_id INTO v_actor FROM public.auth_sessions x
   WHERE x.id = p_session AND x.revoked_at IS NULL AND x.expires_at > clock_timestamp() FOR SHARE;
  IF v_actor IS NULL OR v_actor IS DISTINCT FROM auth.uid() THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  -- Same rule as the tenant readers: an active live staff membership is not a tenant session.
  IF EXISTS (SELECT 1 FROM public.org_members sm LEFT JOIN public.organizations so ON so.id = sm.org_id
              WHERE sm.user_id = v_actor AND sm.status = 'active' AND (so.id IS NULL OR so.environment = 'live')) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT app.b117_edit_enabled(p_org, p_env_v2) THEN
    RETURN jsonb_build_object('status', 'disabled');
  END IF;
  IF p_intent IS NOT NULL AND (p_kind<>'edit' OR NOT app.b086_enabled(p_org,p_env_v2)) THEN RETURN '{"status":"disabled"}'; END IF;
  IF p_request IS NULL OR p_payment IS NULL OR p_kind IS NULL OR p_kind NOT IN ('edit','withdraw')
     OR (p_kind = 'edit' AND (p_amount_minor IS NULL OR p_amount_minor <= 0 OR p_paid_on IS NULL
         OR (v_last5 IS NOT NULL AND v_last5 !~ '^[0-9]{5}$'))) THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;
  v_digest := md5(jsonb_build_object('kind', p_kind, 'payment', p_payment::text,
    'amount', CASE WHEN p_kind = 'edit' THEN p_amount_minor::text END, 'paidOn', CASE WHEN p_kind = 'edit' THEN p_paid_on::text END,
    'last5', CASE WHEN p_kind = 'edit' THEN v_last5 END, 'reference', CASE WHEN p_kind = 'edit' THEN v_ref END)::text);
  IF p_intent IS NOT NULL THEN v_digest:=md5(v_digest||':'||p_intent::text); END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b117:' || p_org::text || ':' || v_actor::text || ':' || p_request::text, 0));
  SELECT * INTO v_prior FROM app.b117_report_changes c WHERE c.org_id = p_org AND c.actor_id = v_actor AND c.request_id = p_request;
  IF FOUND THEN
    IF v_prior.digest IS DISTINCT FROM v_digest THEN RETURN jsonb_build_object('status', 'conflict'); END IF;
    RETURN jsonb_build_object('status', 'changed', 'kind', v_prior.kind, 'paymentId', v_prior.payment_id,
      'newPaymentId', v_prior.new_payment_id, 'replayed', true);
  END IF;
  SELECT p.lease_id INTO v_lease_id FROM public.payments p WHERE p.org_id = p_org AND p.id = p_payment;
  IF v_lease_id IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('b087:' || p_org::text || ':' || v_lease_id::text, 0));
  SELECT p.* INTO v_pay FROM public.payments p WHERE p.org_id = p_org AND p.id = p_payment FOR UPDATE;
  IF NOT FOUND OR v_pay.lease_id IS DISTINCT FROM v_lease_id OR v_pay.source <> 'tenant_portal'
     OR v_pay.submitted_by IS DISTINCT FROM v_actor
     OR (v_pay.payer_contact_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.contacts pc
          WHERE pc.org_id = p_org AND pc.id = v_pay.payer_contact_id AND pc.user_id = v_actor AND pc.is_tenant AND pc.archived_at IS NULL)) THEN
    RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501';
  END IF;
  SELECT btrim(l.currency::text) INTO v_currency FROM public.leases l
   WHERE l.org_id = p_org AND l.id = v_lease_id AND l.status IN ('active','pending_signature')
     AND EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id = lp.org_id AND c.id = lp.contact_id
                  WHERE lp.org_id = p_org AND lp.lease_id = l.id AND lp.role IN ('primary','co_tenant','occupant')
                    AND c.user_id = v_actor AND c.is_tenant AND c.archived_at IS NULL);
  IF v_currency IS NULL THEN RAISE EXCEPTION 'errors.forbidden' USING ERRCODE = '42501'; END IF;
  IF v_pay.status = 'confirmed' THEN RETURN jsonb_build_object('status', 'confirmed'); END IF;
  IF v_pay.status = 'rejected' THEN RETURN jsonb_build_object('status', 'rejected'); END IF;
  IF v_pay.status <> 'submitted'
     OR EXISTS (SELECT 1 FROM public.payment_allocations pa WHERE pa.org_id = p_org AND pa.payment_id = p_payment) THEN
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  IF p_kind = 'edit' THEN
    IF v_currency = 'TWD' AND v_last5 IS NULL THEN RETURN jsonb_build_object('status', 'invalid'); END IF;
    -- One statement, one snapshot (as B-087): the open balance and every pending tenant report, this one included.
    SELECT (SELECT coalesce(sum(i.balance_minor), 0) FROM public.invoices i
             WHERE i.org_id = p_org AND i.lease_id = v_lease_id AND i.status IN ('open','partially_paid')),
           (SELECT coalesce(sum(q.amount_minor), 0) FROM public.payments q
             WHERE q.org_id = p_org AND q.lease_id = v_lease_id AND q.source = 'tenant_portal' AND q.status = 'submitted')
      INTO v_balance, v_pending;
    IF p_amount_minor > v_balance OR p_amount_minor > v_balance - v_pending + v_pay.amount_minor THEN
      RETURN jsonb_build_object('status', 'over_unreported');
    END IF;
  END IF;
  -- Row tie for the guard, which reads it only after checking that current_user is this function's owner (PR-062 a).
  PERFORM set_config('app.b117_change', p_payment::text, true);
  PERFORM set_config('app.change_reason', CASE p_kind WHEN 'edit' THEN 'b117_tenant_edit' ELSE 'b117_tenant_withdraw' END, true);
  IF p_kind = 'withdraw' THEN
    PERFORM app.b117_capture(p_org, p_payment, v_lease_id, 'withdrawn');
    UPDATE public.payments SET status = 'withdrawn', tenant_changed_at = clock_timestamp() WHERE org_id = p_org AND id = p_payment;
  ELSE
    UPDATE public.payments SET status = 'replaced', tenant_changed_at = clock_timestamp() WHERE org_id = p_org AND id = p_payment;
    INSERT INTO public.payments(org_id, property_id, lease_id, payer_contact_id, currency, amount_minor, paid_on, method,
        payer_account_last5, reference, status, source, submitted_by, replaces_payment_id)
      VALUES (p_org, v_pay.property_id, v_lease_id, v_pay.payer_contact_id, v_pay.currency, p_amount_minor, p_paid_on, v_pay.method,
        v_last5, v_ref, 'submitted', 'tenant_portal', v_actor, p_payment)
      RETURNING id INTO v_new;
    IF p_intent IS NOT NULL THEN
      PERFORM app.b086_attach(p_org,p_session,v_actor,v_new,p_intent,v_digest,p_env_v2);
    ELSE
      INSERT INTO app.b086_report_screenshot_links(org_id,lease_id,payment_id,asset_id)
        SELECT org_id,lease_id,v_new,asset_id FROM app.b086_report_screenshot_links WHERE org_id=p_org AND payment_id=p_payment;
    END IF;
    -- This call was admitted under the full gate (p_env_v2 included); the trigger captured the successor only when the
    -- org's own brand_v2 is on, so capture it here otherwise (exactly once).
    IF NOT EXISTS (SELECT 1 FROM app.b117_report_captures c WHERE c.payment_id = v_new AND c.kind = 'sent') THEN
      PERFORM app.b117_capture(p_org, v_new, v_lease_id, 'sent');
    END IF;
  END IF;
  INSERT INTO app.b117_report_changes(org_id, actor_id, request_id, payment_id, kind, digest, new_payment_id)
    VALUES (p_org, v_actor, p_request, p_payment, p_kind, v_digest, v_new);
  PERFORM set_config('app.b117_change', '', true);
  PERFORM set_config('app.change_reason', '', true);
  RETURN jsonb_build_object('status', 'changed', 'kind', p_kind, 'paymentId', p_payment, 'newPaymentId', v_new, 'replayed', false);
END $$;

CREATE OR REPLACE FUNCTION app.b117_change_report(p_org uuid,p_live uuid,p_env text,p_session uuid,p_request uuid,p_payment uuid,
 p_kind text,p_amount_minor bigint,p_paid_on date,p_last5 text,p_reference text,p_env_v2 boolean)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='3s' AS $$
 SELECT app.b117_change_report(p_org,p_live,p_env,p_session,p_request,p_payment,p_kind,p_amount_minor,p_paid_on,p_last5,p_reference,p_env_v2,NULL)
$$;
REVOKE ALL ON FUNCTION app.b117_change_report(uuid,uuid,text,uuid,uuid,uuid,text,bigint,date,text,text,boolean,uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION app.b117_change_report(uuid,uuid,text,uuid,uuid,uuid,text,bigint,date,text,text,boolean,uuid) TO service_role;
CREATE FUNCTION app.b086_gc_safe(p_path text) RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
 SELECT EXISTS(SELECT 1 FROM app.handover_gc_tombstones WHERE storage_path=p_path)
 AND NOT EXISTS(SELECT 1 FROM app.b086_report_screenshots WHERE storage_path=p_path)
 AND NOT EXISTS(SELECT 1 FROM app.b086_upload_intents WHERE storage_path=p_path AND status<>'discarded')
$$;
-- No seeded flag row: absence is OFF. Operator activation remains separate.
DO $acl$ DECLARE f record; BEGIN
 FOR f IN SELECT oid::regprocedure signature,proname FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname LIKE 'b086_%' LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,anon,authenticated,service_role',f.signature);
  IF f.proname IN ('b086_enabled','b086_prepare','b086_bytes','b086_submit','b086_discard','b086_read','b086_expire','b086_gc_safe') THEN
   EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role',f.signature);
  END IF;
 END LOOP;
END $acl$;
COMMIT;
