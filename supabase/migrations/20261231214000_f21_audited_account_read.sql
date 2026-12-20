-- CoS 2026-12-19 / TEN-06. J2 (181000) owns the disclosure audit.
-- F21 shares the account projection, bounds suffixes and checks settings.edit.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

-- Acquire the final lock mode up front, in one order, before changing triggers,
-- constraints or cached suffixes. Avoid lock upgrades during the migration.
LOCK TABLE public.bank_accounts,public.payee_account_numbers,app.m176_selections,
  public.audit_log,app.payee_access_log IN ACCESS EXCLUSIVE MODE;

-- Pin all replaced bodies plus J2's unchanged service wrapper and snapshot.
-- Hash the stored prosrc, including the leading and trailing newlines.
DO $preflight$
BEGIN
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.m176_account(uuid,uuid,boolean)'::regprocedure)
   IS DISTINCT FROM '0fd08dca5602d10c06f3ab3d5d44d72d' THEN
  RAISE EXCEPTION 'F21 preflight: app.m176_account changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.m176_gateway(uuid,uuid,text,uuid,text,text,text,uuid,jsonb)'::regprocedure)
   IS DISTINCT FROM '539783e678093f530f9b3c497802c4bf' THEN
  RAISE EXCEPTION 'F21 preflight: app.m176_gateway changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.m176_gateway_internal(uuid,uuid,text,uuid,text,text,text,uuid,jsonb,uuid)'::regprocedure)
   IS DISTINCT FROM '0630382017a622481c9a244737b9f07f' THEN
  RAISE EXCEPTION 'F21 preflight: app.m176_gateway_internal changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.payee_gateway(uuid,uuid,uuid,text,uuid,text,uuid,jsonb)'::regprocedure)
   IS DISTINCT FROM 'c8167ed09057a5aa25965c0ad9bd5eb7' THEN
  RAISE EXCEPTION 'F21 preflight: app.payee_gateway changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.payee_log_bank_snapshot()'::regprocedure)
   IS DISTINCT FROM '85b9c91da95f50ae25b3a3551fb4dd65' THEN
  RAISE EXCEPTION 'F21 preflight: app.payee_log_bank_snapshot changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.payee_bank_guard()'::regprocedure)
   IS DISTINCT FROM 'a6baab72fad1aedb4364487636d9b350' THEN
  RAISE EXCEPTION 'F21 preflight: app.payee_bank_guard changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.payee_number_sync()'::regprocedure)
   IS DISTINCT FROM 'b287f8eac16583e8997b5bd810b176aa' THEN
  RAISE EXCEPTION 'F21 preflight: app.payee_number_sync changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='app.audit_payee_number()'::regprocedure)
   IS DISTINCT FROM 'e721620354539aa8ca027a7417af880c' THEN
  RAISE EXCEPTION 'F21 preflight: app.audit_payee_number changed' USING ERRCODE='23514';
 END IF;
 IF (SELECT md5(p.prosrc) FROM pg_catalog.pg_proc p WHERE p.oid='public.tenant_payee_account(uuid)'::regprocedure)
   IS DISTINCT FROM '647791390ca9cf47f0aab61e3123df1d' THEN
  RAISE EXCEPTION 'F21 preflight: public.tenant_payee_account changed' USING ERRCODE='23514';
 END IF;
END $preflight$;

-- CoS 2026-12-19: display at most half the digits, capped at five.
-- Use text so short suffixes have no fixed-width padding.
ALTER TABLE public.bank_accounts
  DROP CONSTRAINT bank_accounts_account_last5_check,
  ALTER COLUMN account_last5 TYPE text USING account_last5::text,
  -- NULL marks a legacy cache with no established length. Only the bank
  -- guard may certify a limit, based on the persisted protected number.
  ADD COLUMN f21_suffix_limit smallint CHECK (f21_suffix_limit BETWEEN 0 AND 5),
  ADD CONSTRAINT bank_accounts_account_last5_check CHECK (account_last5 ~ '^[0-9]{1,5}$');
ALTER TABLE app.payee_access_log
  DROP CONSTRAINT payee_access_log_account_last5_check,
  ADD CONSTRAINT payee_access_log_account_last5_check CHECK (account_last5 ~ '^[0-9]{1,5}$');

-- Count only decimal digits; a zero-length suffix is represented by NULL.
CREATE FUNCTION app.f21_safe_last5(p_number text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
 SELECT nullif(right(digits,least(5,length(digits)/2)),'')
 FROM (SELECT regexp_replace(p_number,'[^0-9]','','g') AS digits) n
$$;
REVOKE ALL ON FUNCTION app.f21_safe_last5(text) FROM PUBLIC,anon,authenticated,service_role;

-- Preserve the B-1 nickname-only rule for protected rows and also enforce
-- the cache invariant on trusted database/gateway writes. Legacy-only rows
-- may retain their original suffix but cannot replace it by UPDATE.
CREATE OR REPLACE FUNCTION app.payee_bank_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  safe_suffix text;
BEGIN
  IF TG_OP='INSERT' AND NEW.f21_suffix_limit IS NOT NULL THEN
    RAISE EXCEPTION 'unverified payee suffix limit' USING ERRCODE='42501';
  END IF;
  IF current_user NOT IN ('anon','authenticated','service_role') THEN
    IF TG_OP='UPDATE' THEN
      SELECT app.f21_safe_last5(n.account_number) INTO safe_suffix
        FROM public.payee_account_numbers n WHERE n.org_id=NEW.org_id AND n.bank_account_id=NEW.id;
      IF FOUND THEN
        NEW.f21_suffix_limit:=coalesce(length(safe_suffix),0);
      ELSE
        safe_suffix:=OLD.account_last5;
        NEW.f21_suffix_limit:=NULL;
      END IF;
      IF NEW.account_last5 IS DISTINCT FROM safe_suffix THEN
        RAISE EXCEPTION 'payee account suffix requires a matching stored number' USING ERRCODE='42501';
      END IF;
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.is_default_payee OR NEW.holder_name IS NOT NULL OR NEW.country_code IS NOT NULL OR NEW.details<>'{}'::jsonb THEN
      RAISE EXCEPTION 'payee account requires gateway' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
  END IF;
  IF app.payee_bank_is_protected(OLD.org_id,OLD.id) OR OLD.is_default_payee OR OLD.holder_name IS NOT NULL THEN
    IF TG_OP='DELETE' THEN
      RAISE EXCEPTION 'payee account requires gateway' USING ERRCODE='42501';
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_each(to_jsonb(NEW)) AS n
      WHERE n.value IS DISTINCT FROM (to_jsonb(OLD) -> n.key)
        AND n.key NOT IN ('nickname','updated_at')
    ) THEN
      RAISE EXCEPTION 'payee account requires gateway' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF NEW.f21_suffix_limit IS DISTINCT FROM OLD.f21_suffix_limit OR
    NEW.is_default_payee OR NEW.holder_name IS NOT NULL OR NEW.country_code IS DISTINCT FROM OLD.country_code
    OR NEW.details IS DISTINCT FROM OLD.details OR NEW.account_last5 IS DISTINCT FROM OLD.account_last5 THEN
    RAISE EXCEPTION 'payee account requires gateway' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.payee_bank_guard() FROM PUBLIC,anon,authenticated,service_role;

-- Stamp the protected row before storing it, then synchronize its cache
-- after storing it so the guard validates against the new persisted number.
CREATE FUNCTION app.f21_stamp_payee_number() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.updated_at := now();
  NEW.updated_by := auth.uid();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.f21_stamp_payee_number() FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION app.payee_number_sync() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  suffix text:=app.f21_safe_last5(NEW.account_number);
BEGIN
  UPDATE public.bank_accounts SET account_last5=suffix
    WHERE id=NEW.bank_account_id AND org_id=NEW.org_id
      AND (account_last5 IS DISTINCT FROM suffix OR f21_suffix_limit IS DISTINCT FROM coalesce(length(suffix),0));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.payee_number_sync() FROM PUBLIC,anon,authenticated,service_role;
DROP TRIGGER payee_number_sync ON public.payee_account_numbers;
CREATE TRIGGER f21_stamp_payee_number BEFORE INSERT OR UPDATE ON public.payee_account_numbers
  FOR EACH ROW EXECUTE FUNCTION app.f21_stamp_payee_number();
CREATE TRIGGER payee_number_sync AFTER INSERT OR UPDATE ON public.payee_account_numbers
  FOR EACH ROW EXECUTE FUNCTION app.payee_number_sync();

-- The number-change audit trigger previously used right(...,5) even for
-- five or fewer digits. Apply the same rule to both historical values.
CREATE OR REPLACE FUNCTION app.audit_payee_number() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,
    old_row,new_row,changed_cols,reason,request_id)
  VALUES(NEW.org_id,auth.uid(),current_user,'payee_account_numbers',NEW.bank_account_id::text,lower(TG_OP)::public.audit_action,
    CASE WHEN TG_OP='UPDATE' THEN jsonb_build_object('account_last5',app.f21_safe_last5(OLD.account_number)) END,
    jsonb_build_object('account_last5',app.f21_safe_last5(NEW.account_number)),
    ARRAY['account_number'],nullif(current_setting('app.change_reason',true),''),nullif(current_setting('app.request_id',true),''));
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.audit_payee_number() FROM PUBLIC,anon,authenticated,service_role;

-- The generic bank-account audit also copies the old cached value. In
-- particular, correcting a pre-F21 short account must not copy its full
-- number into another audit row. A legacy-only cache likewise has no
-- verifiable number length. Keep the normal audit event and changed columns.
CREATE FUNCTION app.f21_mask_bank_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  safe_suffix text;
  number_digits text;
BEGIN
  SELECT app.f21_safe_last5(n.account_number),nullif(regexp_replace(n.account_number,'[^0-9]','','g'),'')
    INTO safe_suffix,number_digits
    FROM public.payee_account_numbers n
    WHERE n.org_id=NEW.org_id AND n.bank_account_id=NEW.row_id::uuid;
  -- The trigger WHEN clause limits this lookup to bank-account row images
  -- (UUID row IDs); selection-history events have no row images.
  -- Keep only values proven against the currently stored number; the dedicated
  -- number-change audit records the exact old and new suffixes independently.
  IF NEW.old_row ? 'account_last5' AND (NEW.old_row->>'account_last5') IS DISTINCT FROM safe_suffix THEN
    NEW.old_row:=jsonb_set(NEW.old_row,'{account_last5}','null');
  END IF;
  IF NEW.new_row ? 'account_last5' AND (NEW.new_row->>'account_last5') IS DISTINCT FROM safe_suffix THEN
    NEW.new_row:=jsonb_set(NEW.new_row,'{account_last5}','null');
  END IF;
  -- Cache repair also captures both bank names. Apply J2's exclusion here.
  IF strpos(regexp_replace(NEW.old_row->>'bank_name','[^0-9]','','g'),number_digits)>0 THEN
    NEW.old_row:=jsonb_set(NEW.old_row,'{bank_name}','null');
  END IF;
  IF strpos(regexp_replace(NEW.new_row->>'bank_name','[^0-9]','','g'),number_digits)>0 THEN
    NEW.new_row:=jsonb_set(NEW.new_row,'{bank_name}','null');
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app.f21_mask_bank_audit() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER f21_mask_bank_audit BEFORE INSERT ON public.audit_log FOR EACH ROW
  WHEN (NEW.table_name='bank_accounts' AND (NEW.old_row ? 'account_last5' OR NEW.new_row ? 'account_last5'))
  EXECUTE FUNCTION app.f21_mask_bank_audit();

-- Repair every protected cache, including archived accounts. The ordinary
-- flag-off mask and other bank metadata readers then need no number lookup.
UPDATE public.bank_accounts b SET account_last5=app.f21_safe_last5(n.account_number)
  FROM public.payee_account_numbers n WHERE n.org_id=b.org_id AND n.bank_account_id=b.id
    AND (b.f21_suffix_limit IS NULL OR b.account_last5 IS DISTINCT FROM app.f21_safe_last5(n.account_number));

-- Prior selection history has no proof of the length of the number at the
-- time of the change. Preserve immutable history and omit its suffixes when
-- projecting it in the masked staff and owner views.
ALTER TABLE app.m176_selections ADD COLUMN f21_suffix_safe boolean NOT NULL DEFAULT false;

-- Private, read-only projection. Gateways authorize and lock full reads.
-- Flag-off never queries the number table. With no verified length, only
-- the supplied legacy digits are known, so mask those conservatively.
CREATE FUNCTION app.f21_read_account_number(p_org uuid,p_account uuid,p_view text) RETURNS jsonb
LANGUAGE plpgsql STABLE STRICT SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  account jsonb;
BEGIN
  IF p_view='cached' THEN
    SELECT jsonb_build_object('account_last5',
      CASE WHEN b.f21_suffix_limit IS NULL THEN app.f21_safe_last5(b.account_last5)
           ELSE nullif(right(b.account_last5,b.f21_suffix_limit),'') END)
    INTO account FROM public.bank_accounts b
    WHERE b.org_id=p_org AND b.id=p_account AND b.archived_at IS NULL AND b.show_to_tenants;
    RETURN account;
  END IF;
  IF p_view NOT IN ('masked','tenant','settings') THEN
    RAISE EXCEPTION 'invalid payee projection' USING ERRCODE='22023';
  END IF;
  -- Match J2's snapshot rule even for metadata entered outside the gateways.
  SELECT jsonb_build_object('id',b.id,'holder_name',b.holder_name,'bank_code',b.bank_code,
    'bank_name',CASE WHEN strpos(regexp_replace(b.bank_name,'[^0-9]','','g'),
      nullif(regexp_replace(n.account_number,'[^0-9]','','g'),''))>0 THEN NULL ELSE b.bank_name END,
    'branch_code',b.branch_code,'account_last5',app.f21_safe_last5(n.account_number),'owner_contact_id',b.owner_contact_id,
    'account_number',CASE WHEN p_view IN ('tenant','settings') THEN n.account_number END,
    'propertyId',b.property_id,'is_default_payee',b.is_default_payee,'details',b.details)
  INTO account FROM public.bank_accounts b
  LEFT JOIN public.payee_account_numbers n ON n.org_id=b.org_id AND n.bank_account_id=b.id
  WHERE b.org_id=p_org AND b.id=p_account AND b.archived_at IS NULL
    AND (p_view='settings' OR b.show_to_tenants);
  RETURN account;
END $$;
REVOKE ALL ON FUNCTION app.f21_read_account_number(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

-- The former full-number switch is retained for signature compatibility,
-- but the metadata helper now always returns masked data.
CREATE OR REPLACE FUNCTION app.m176_account(p_org uuid,p_id uuid,p_full boolean) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
 SELECT app.f21_read_account_number(p_org,p_id,'masked')
$$;
REVOKE ALL ON FUNCTION app.m176_account(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

-- Retire the already-revoked historical RPC without changing its signature.
CREATE OR REPLACE FUNCTION public.tenant_payee_account(p_lease uuid)
RETURNS TABLE (
  bank_account_id uuid,
  holder_name text,
  bank_name text,
  bank_code text,
  branch_code text,
  account_number text,
  account_last5 text,
  is_owner_account boolean,
  details jsonb
)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'retired payee reader' USING ERRCODE='42501';
END $$;
REVOKE ALL ON FUNCTION public.tenant_payee_account(uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON TABLE public.payee_account_numbers FROM PUBLIC,anon,authenticated,service_role;

-- Keep J2's private implementation, attempt correlation and atomic insert.
-- The existing service-only app.m176_gateway continues to pass NULL directly.
CREATE OR REPLACE FUNCTION app.m176_gateway_internal(p_org uuid,p_live uuid,p_env text,p_session uuid,p_persona text,p_op text,p_kind text,p_target uuid,p_input jsonb,p_attempt uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET lock_timeout='2s' AS $$
DECLARE
 actor uuid:=auth.uid(); role_name text; actor_name text; own uuid; org public.organizations;
 owners uuid[]; label text; month_start date; s app.m176_selections; old app.m176_selections;
 mode text; aid uuid; old_id uuid; old_account jsonb; new_account jsonb; accounts jsonb; rows jsonb; logs jsonb;
 old_owner uuid; new_owner uuid; old_suffix text; new_suffix text; line text; now_at timestamptz:=clock_timestamp(); lease public.leases;
 notice_month int; old_version bigint; affected record; affected_leases uuid[]; number_key text;
BEGIN
 IF NOT app.m176_enabled(p_org) THEN RETURN jsonb_build_object('status','disabled'); END IF;
 SELECT * INTO org FROM public.organizations o WHERE o.id=p_org AND coalesce(o.live_org_id,o.id)=p_live AND o.environment::text=p_env
 AND p_org::text=current_setting('app.active_org_id',true) AND p_env=current_setting('app.env',true);
 IF NOT FOUND OR actor IS NULL OR NOT EXISTS(SELECT 1 FROM public.auth_sessions a WHERE a.id=p_session AND a.user_id=actor
 AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp()) THEN RETURN '{"status":"forbidden"}'; END IF;
 PERFORM 1 FROM public.auth_sessions a WHERE a.id=p_session AND a.user_id=actor AND a.revoked_at IS NULL AND a.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RETURN '{"status":"forbidden"}'; END IF;
 month_start:=date_trunc('month',now_at AT TIME ZONE org.timezone)::date;
 IF p_persona='staff' THEN
   SELECT m.role::text,pr.display_name INTO role_name,actor_name FROM public.org_members m
   LEFT JOIN public.profiles pr ON pr.id=m.user_id WHERE m.org_id=p_live AND m.user_id=actor AND m.status='active'
   AND NOT app.b056_member_paused(m.org_id,m.user_id) FOR SHARE OF m;
   IF role_name IS NULL OR role_name NOT IN ('admin','manager','accountant') OR
     NOT coalesce('props.view'=ANY(app.b017_effective(p_live,actor)),false) THEN RETURN '{"status":"forbidden"}'; END IF;
   IF p_op IN ('save','add') AND (role_name<>'admin' OR NOT coalesce('settings.edit'=ANY(app.b017_effective(p_live,actor)),false)) THEN RETURN '{"status":"forbidden"}'; END IF;
 ELSIF p_persona='owner' THEN
   SELECT c.id,c.display_name INTO own,actor_name FROM public.contacts c
   WHERE c.org_id=p_org AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL FOR SHARE;
   IF own IS NULL THEN RETURN '{"status":"forbidden"}'; END IF;
   role_name:='owner';
 ELSIF p_persona='tenant' AND p_op='tenant' THEN
   SELECT l.* INTO lease FROM public.leases l
   JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
   JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
   WHERE l.org_id=p_org AND l.id=p_target AND l.status='active' AND l.start_date<=current_date
     AND (l.end_date IS NULL OR l.end_date>=current_date)
     AND c.user_id=actor AND c.is_tenant AND c.archived_at IS NULL FOR SHARE OF l,lp,c;
   IF NOT FOUND THEN RETURN '{"status":"forbidden"}'; END IF;
   IF NOT EXISTS(SELECT 1 FROM public.platform_settings f WHERE f.key='payee_details'
     AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
     AND f.value->'allowed_org_ids' ? p_org::text AND org.feature_flags->'payee_details'='true'::jsonb) THEN
     RETURN '{"status":"disabled"}';
   END IF;
   SELECT date_trunc('month',now_at AT TIME ZONE p.timezone)::date INTO month_start FROM public.properties p WHERE p.org_id=p_org AND p.id=lease.property_id;
   -- Lock and verify the eligible account before the audited full read.
   SELECT b.id INTO aid FROM public.bank_accounts b
     WHERE b.org_id=p_org AND b.id=coalesce(lease.payee_bank_account_id,app.m176_default(p_org))
       AND b.archived_at IS NULL AND b.show_to_tenants
       AND (b.property_id IS NULL OR b.property_id=lease.property_id) FOR SHARE;
   IF FOUND THEN
     new_account:=app.f21_read_account_number(p_org,aid,'tenant');
     IF new_account->>'account_number' IS NULL THEN new_account:=NULL; END IF;
   END IF;
   IF new_account IS NOT NULL AND EXISTS(
     SELECT 1 FROM app.m176_lease_changes h JOIN public.properties p ON p.org_id=h.org_id AND p.id=lease.property_id
     WHERE h.org_id=p_org AND h.lease_id=lease.id
       AND date_trunc('month',h.changed_at AT TIME ZONE p.timezone)::date=month_start
   ) THEN notice_month:=extract(month FROM month_start); END IF;
   -- Protect identity: RT-PAY uses only the chosen account, not owner contact IDs.
   IF new_account IS NOT NULL THEN new_account:=jsonb_set(new_account - 'propertyId','{owner_contact_id}',CASE WHEN new_account->>'owner_contact_id' IS NULL THEN 'null'::jsonb ELSE '"owner"'::jsonb END)||'{"is_default_payee":false}'::jsonb; END IF;
   -- J2: disclosure and its audit event are one atomic decision.
   IF new_account IS NOT NULL THEN
     BEGIN
       INSERT INTO app.payee_access_log(attempt_id,operation,actor_id,org_id,environment,actor_role,target_id,bank_account_id,account_last5,outcome,reason)
       VALUES(coalesce(p_attempt,gen_random_uuid()),'tenant',actor,p_org,p_env,'tenant',lease.id,
         (new_account->>'id')::uuid,new_account->>'account_last5','allowed','ok');
       IF NOT FOUND THEN RAISE EXCEPTION 'payee access audit unavailable'; END IF;
     EXCEPTION WHEN OTHERS THEN
       -- Sanitize even errors raised by constraints or audit triggers.
       RAISE EXCEPTION 'payee access audit unavailable' USING ERRCODE='P0001';
     END;
   END IF;
   RETURN jsonb_build_object('status','ok','account',new_account,'noticeMonth',notice_month);
 ELSE RETURN '{"status":"forbidden"}'; END IF;

 IF p_op IN ('save','add') THEN
   IF p_op='save' THEN PERFORM app.m176_lock(p_org,NULL); END IF;
   PERFORM 1 FROM public.platform_settings f WHERE f.key='mgt176_payee_s1' FOR SHARE;
   PERFORM 1 FROM public.organizations o WHERE o.id=p_org FOR SHARE;
   IF NOT app.m176_enabled(p_org) THEN RETURN '{"status":"disabled"}'; END IF;
 END IF;

 IF p_op='portal' AND role_name='owner' THEN
   SELECT coalesce(jsonb_agg(app.m176_account(p_org,b.id,false) ORDER BY b.created_at,b.id),'[]') INTO accounts
   FROM public.bank_accounts b JOIN public.payee_account_numbers n ON n.org_id=b.org_id AND n.bank_account_id=b.id
   WHERE b.org_id=p_org AND b.owner_contact_id=own AND b.archived_at IS NULL AND b.show_to_tenants;
   SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'accountId',x.account_id,'version',x.id) ORDER BY p.name,p.id),'[]') INTO rows
   FROM public.properties p CROSS JOIN LATERAL app.m176_resolve(p_org,p.id,current_date) x
   JOIN public.bank_accounts b ON b.org_id=p.org_id AND b.id=x.account_id AND b.owner_contact_id=own
   WHERE p.org_id=p_org AND p.archived_at IS NULL AND x.mode='owner' AND own=ANY(app.m176_owners(p_org,p.id,current_date));
   SELECT coalesce(jsonb_agg(jsonb_build_object('line',CASE WHEN h.f21_suffix_safe THEN h.log_line
     ELSE regexp_replace(h.log_line,'（末五碼 [0-9]* → [0-9]*）$','') END,'staff',h.actor_role='admin') ORDER BY h.id DESC),'[]') INTO logs
   FROM app.m176_selections h WHERE h.org_id=p_org AND (h.owner_contact_id=own OR h.previous_owner_contact_id=own);
   RETURN jsonb_build_object('status','ok','accounts',accounts,'rows',rows,'logs',logs,'ownerId',own,'country',org.country_code);
 END IF;
 IF p_op='add' THEN
   IF role_name='owner' THEN
     IF p_target IS DISTINCT FROM own THEN RETURN '{"status":"forbidden"}'; END IF;
   ELSIF NOT EXISTS(SELECT 1 FROM public.contacts c WHERE c.org_id=p_org AND c.id=p_target AND c.is_owner AND c.archived_at IS NULL) THEN RETURN '{"status":"forbidden"}'; END IF;
   IF coalesce(length(btrim(p_input->>'holderName')),0) NOT BETWEEN 1 AND 200
   OR coalesce(p_input->>'accountNumber','') !~ '^[A-Za-z0-9 -]{1,34}$'
   OR length(regexp_replace(p_input->>'accountNumber','[^0-9]','','g'))<5
   OR (org.country_code='TW' AND (coalesce(p_input->>'bankCode','') !~ '^[0-9]{3}$' OR coalesce(p_input->>'branchCode','') !~ '^[A-Za-z0-9 -]{1,40}$'))
   OR (org.country_code<>'TW' AND coalesce(length(btrim(p_input->>'bankName')),0) NOT BETWEEN 1 AND 200)
   OR coalesce(length(p_input->>'bankName'),0)>200
   OR (org.country_code<>'TW' AND (coalesce(nullif(btrim(p_input->>'swift'),''),'x') !~ '^[A-Za-z0-9 -]{1,100}$'
      OR coalesce(nullif(btrim(p_input->>'routing'),''),'x') !~ '^[A-Za-z0-9 -]{1,100}$')) THEN RETURN '{"status":"invalid"}'; END IF;
   -- Same normalized metadata validation as the existing B-003 gateway.
   -- Regular bank metadata appears in audit rows; the protected number does not.
   number_key:=lower(regexp_replace(coalesce(p_input->>'accountNumber',''),'[^A-Za-z0-9]','','g'));
   IF number_key<>'' AND EXISTS (
     SELECT 1 FROM unnest(ARRAY[p_input->>'holderName',p_input->>'bankName',p_input->>'bankCode',
       p_input->>'branchCode',p_input->>'swift',p_input->>'routing']) AS field(value)
     WHERE strpos(lower(regexp_replace(coalesce(field.value,''),'[^A-Za-z0-9]','','g')),number_key)>0
   ) THEN RETURN '{"status":"invalid"}'; END IF;
   INSERT INTO public.bank_accounts(org_id,owner_contact_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,show_to_tenants,details)
   VALUES(p_org,p_target,btrim(p_input->>'holderName'),btrim(p_input->>'holderName'),nullif(btrim(p_input->>'bankName'),''),
   CASE WHEN org.country_code='TW' THEN p_input->>'bankCode' END,CASE WHEN org.country_code='TW' THEN p_input->>'branchCode' END,
   org.country_code,org.default_currency,true,
   CASE WHEN org.country_code='TW' THEN '{}'::jsonb ELSE jsonb_strip_nulls(jsonb_build_object('swift',nullif(btrim(p_input->>'swift'),''),'routing',nullif(btrim(p_input->>'routing'),''))) END) RETURNING id INTO aid;
   INSERT INTO public.payee_account_numbers(org_id,bank_account_id,account_number) VALUES(p_org,aid,btrim(p_input->>'accountNumber'));
   RETURN jsonb_build_object('status','ok','accountId',aid,'account',app.m176_account(p_org,aid,false)||jsonb_build_object('ownerName',(SELECT display_name FROM public.contacts WHERE org_id=p_org AND id=p_target)));
 END IF;
 IF p_op NOT IN ('read','save') OR p_kind NOT IN ('owner','property') OR (role_name='owner' AND (p_kind<>'property' OR p_op<>'save')) THEN RETURN '{"status":"forbidden"}'; END IF;
 IF p_kind='owner' THEN
   SELECT c.display_name INTO label FROM public.contacts c WHERE c.org_id=p_org AND c.id=p_target AND c.is_owner AND c.archived_at IS NULL;
   owners:=ARRAY[p_target];
   old:=app.m176_selection(p_org,'owner',p_target);
 ELSE
   SELECT p.name INTO label FROM public.properties p WHERE p.org_id=p_org AND p.id=p_target AND p.archived_at IS NULL;
   owners:=app.m176_owners(p_org,p_target,current_date);
   old:=app.m176_resolve(p_org,p_target,current_date);
 END IF;
 IF label IS NULL THEN RETURN '{"status":"forbidden"}'; END IF;
 s:=app.m176_selection(p_org,p_kind,p_target);
 old_id:=CASE WHEN old.mode='owner' THEN old.account_id ELSE app.m176_default(p_org) END;
 old_account:=app.m176_account(p_org,old_id,false);
 old_owner:=(old_account->>'owner_contact_id')::uuid;
 IF p_op='read' THEN
   SELECT coalesce(jsonb_agg(app.m176_account(p_org,b.id,false)||jsonb_build_object('ownerName',c.display_name) ORDER BY c.display_name,b.created_at,b.id),'[]') INTO accounts
   FROM public.bank_accounts b JOIN public.payee_account_numbers n ON n.org_id=b.org_id AND n.bank_account_id=b.id
   JOIN public.contacts c ON c.org_id=b.org_id AND c.id=b.owner_contact_id
   WHERE b.org_id=p_org AND b.owner_contact_id=ANY(owners) AND b.archived_at IS NULL AND b.show_to_tenants
   AND (b.property_id IS NULL OR (p_kind='property' AND b.property_id=p_target));
   SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.display_name) ORDER BY c.display_name),'[]') INTO rows FROM public.contacts c WHERE c.org_id=p_org AND c.id=ANY(owners);
   SELECT jsonb_build_array(CASE WHEN h.f21_suffix_safe THEN h.log_line
     ELSE regexp_replace(h.log_line,'（末五碼 [0-9]* → [0-9]*）$','') END) INTO logs FROM app.m176_selections h WHERE h.org_id=p_org AND h.kind=p_kind AND h.target_id=p_target ORDER BY h.id DESC LIMIT 1;
   RETURN jsonb_build_object('status','ok','name',label,'canEdit',role_name='admin' AND coalesce('settings.edit'=ANY(app.b017_effective(p_live,actor)),false),'accounts',accounts,'owners',rows,
     'mode',coalesce(s.mode,CASE WHEN p_kind='property' THEN 'inherit' ELSE 'company' END),'accountId',old.account_id,
     'resolvedMode',old.mode,'version',old.id,'previous',old_account,'inherited',CASE WHEN cardinality(owners)=1 THEN app.m176_account(p_org,CASE WHEN (app.m176_selection(p_org,'owner',owners[1])).mode='owner' THEN (app.m176_selection(p_org,'owner',owners[1])).account_id ELSE app.m176_default(p_org) END,false) END,'latest',logs->>0,'country',org.country_code,
     'company',app.m176_account(p_org,app.m176_default(p_org),false),'coowned',cardinality(owners)>=2,'missing',cardinality(owners)>=2 AND old.id IS NULL);
 END IF;
 mode:=p_input->>'mode';
 old_version:=nullif(p_input->>'version','')::bigint;
 IF old_version IS DISTINCT FROM old.id OR (p_input ? 'previousAccountId' AND nullif(p_input->>'previousAccountId','')::uuid IS DISTINCT FROM old_id) THEN RETURN '{"status":"conflict"}'; END IF;
 IF mode IS NULL OR mode NOT IN ('company','owner','inherit') OR (mode='inherit' AND (p_kind<>'property' OR cardinality(owners)<>1)) THEN RETURN '{"status":"invalid"}'; END IF;
 IF role_name='owner' AND (mode<>'owner' OR old.mode IS DISTINCT FROM 'owner' OR old_owner IS DISTINCT FROM own OR NOT own=ANY(owners)) THEN RETURN '{"status":"forbidden"}'; END IF;
 IF mode='owner' THEN
   aid:=nullif(p_input->>'accountId','')::uuid;
   new_account:=app.m176_account(p_org,aid,false);
   new_owner:=(new_account->>'owner_contact_id')::uuid;
   IF new_owner IS NULL OR NOT EXISTS(SELECT 1 FROM public.payee_account_numbers n WHERE n.org_id=p_org AND n.bank_account_id=aid) OR NOT new_owner=ANY(owners) OR (role_name='owner' AND new_owner<>own) OR NOT EXISTS(
      SELECT 1 FROM public.bank_accounts b WHERE b.org_id=p_org AND b.id=aid AND (b.property_id IS NULL OR (p_kind='property' AND b.property_id=p_target))) THEN RETURN '{"status":"forbidden"}'; END IF;
 ELSIF mode='company' THEN
   new_account:=app.m176_account(p_org,app.m176_default(p_org),false);
 ELSE
   old_account:=app.m176_account(p_org,old_id,false);
   new_account:=app.m176_account(p_org,CASE WHEN (app.m176_selection(p_org,'owner',owners[1])).mode='owner'
       THEN (app.m176_selection(p_org,'owner',owners[1])).account_id ELSE app.m176_default(p_org) END,false);
   new_owner:=(new_account->>'owner_contact_id')::uuid;
 END IF;
 IF new_account IS NULL OR NOT EXISTS(SELECT 1 FROM public.payee_account_numbers n WHERE n.org_id=p_org AND n.bank_account_id=(new_account->>'id')::uuid) THEN RETURN '{"status":"invalid"}'; END IF;
 IF role_name='admin' AND (old_owner IS NOT NULL OR new_owner IS NOT NULL) AND p_input->'confirmed' IS DISTINCT FROM 'true'::jsonb THEN RETURN '{"status":"confirmation_required"}'; END IF;
 IF (role_name='owner' AND old.account_id IS NOT DISTINCT FROM aid) OR (role_name='admin' AND s.mode=mode AND (mode<>'owner' OR old.account_id IS NOT DISTINCT FROM aid)) THEN RETURN jsonb_build_object('status','ok'); END IF;
 -- Pin only the leases affected by this decision, before updating their
 -- current account. Owner settings skip property overrides and shared properties.
 SELECT coalesce(array_agg(l.id ORDER BY l.id),'{}'::uuid[]) INTO affected_leases
 FROM public.leases l
 WHERE l.org_id=p_org AND (
   (p_kind='property' AND l.property_id=p_target) OR
   (p_kind='owner' AND app.m176_owners(p_org,l.property_id,current_date)=ARRAY[p_target]
     AND coalesce((app.m176_selection(p_org,'property',l.property_id)).mode,'inherit')='inherit')
 );
 FOR affected IN SELECT unnest(affected_leases) AS id LOOP
   PERFORM app.m176_lock(p_org,affected.id);
 END LOOP;
 now_at:=clock_timestamp();
 -- Masked projections have no suffix for legacy-only rows.
 old_suffix:=old_account->>'account_last5';
 new_suffix:=new_account->>'account_last5';
 line:=CASE WHEN role_name='admin' THEN '管理員' ELSE '屋主' END||coalesce(actor_name,'')||'於 '||
   to_char(now_at AT TIME ZONE org.timezone,'YYYY-MM-DD HH24:MI')||' 修改了匯款帳戶';
 IF old_suffix IS NOT NULL AND new_suffix IS NOT NULL THEN
   line:=line||'（末碼 '||old_suffix||' → '||new_suffix||'）';
 END IF;
 INSERT INTO app.m176_selections(org_id,kind,target_id,mode,account_id,actor_id,actor_role,actor_name,changed_at,old_last5,new_last5,owner_contact_id,previous_owner_contact_id,log_line,f21_suffix_safe)
 VALUES(p_org,p_kind,p_target,mode,aid,actor,role_name,coalesce(actor_name,''),now_at,old_suffix,new_suffix,new_owner,old_owner,line,true)
 RETURNING id INTO old_version;
 -- All unpaid periods now see the same lease account. Leave payments,
 -- allocations, invoices and existing B-010 confirmation rows untouched.
 FOR affected IN
   SELECT l.id,l.payee_bank_account_id, x.mode, x.account_id
   FROM public.leases l CROSS JOIN LATERAL app.m176_resolve(p_org,l.property_id,current_date) x
   WHERE l.org_id=p_org AND l.id=ANY(affected_leases) AND x.mode IS NOT NULL
 LOOP
   IF coalesce(affected.payee_bank_account_id,app.m176_default(p_org)) IS DISTINCT FROM
      (CASE WHEN affected.mode='owner' THEN affected.account_id ELSE app.m176_default(p_org) END) THEN
     INSERT INTO app.m176_lease_changes(org_id,lease_id,changed_at) VALUES(p_org,affected.id,now_at)
     ON CONFLICT(org_id,lease_id) DO UPDATE SET changed_at=EXCLUDED.changed_at;
   END IF;
   UPDATE public.leases SET payee_bank_account_id=CASE WHEN affected.mode='owner' THEN affected.account_id ELSE NULL END,updated_at=now()
   WHERE org_id=p_org AND id=affected.id AND payee_bank_account_id IS DISTINCT FROM
     CASE WHEN affected.mode='owner' THEN affected.account_id ELSE NULL END;
 END LOOP;
 INSERT INTO public.audit_log(org_id,actor_user_id,actor_role,table_name,row_id,action,event_type,reason,occurred_at)
 VALUES(p_org,actor,role_name,'bank_accounts',old_version::text,'update','m176_payee_change',line,now_at);
 IF role_name='admin' THEN PERFORM app.m176_emit_notice(p_org,old_version); END IF;
 RETURN jsonb_build_object('status','ok');
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN RETURN '{"status":"invalid"}';
END $$;
REVOKE ALL ON FUNCTION app.m176_gateway_internal(uuid,uuid,text,uuid,text,text,text,uuid,jsonb,uuid) FROM PUBLIC,anon,authenticated,service_role;

-- Preserve both J2 inserts: one per settings account and the final attempt
-- (including legacy tenant reads). As in J2's private gateway, a suppressed
-- INSERT must fail closed even if a BEFORE trigger did not raise an error.
CREATE OR REPLACE FUNCTION app.payee_gateway(
  p_session uuid, p_actor uuid, p_org uuid, p_env text, p_attempt uuid,
  p_op text, p_target uuid, p_input jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor uuid;
  v_org public.organizations%ROWTYPE;
  v_live_org uuid;
  v_role text := 'unknown';
  v_flag jsonb;
  v_reason text := 'ok';
  v_outcome text := 'allowed';
  v_data jsonb;
  v_row record;
  v_lease record;
  v_account jsonb;
  v_owner uuid;
  v_account_id uuid;
  v_number text;
  v_number_key text;
  v_holder text;
  v_bank text;
  v_bank_code text;
  v_branch text;
  v_details jsonb := '{}'::jsonb;
  v_default boolean;
  v_last5 text;
  v_accounts jsonb := '[]'::jsonb;
  v_logged boolean := false;
  v_m176 jsonb;
  v_m176_lease record;
  v_m176_old_default uuid;
  v_m176_old_account jsonb;
  v_m176_number_changed boolean;
BEGIN
  -- Inputs here are supplied by the trusted server adapter, never the client.
  -- Invalid attempt/operation is programmer error and cannot produce a row.
  IF p_attempt IS NULL OR p_op NOT IN ('settings','tenant','save','assign','ingress') OR p_op IS NULL THEN
    RAISE EXCEPTION 'invalid payee gateway invocation' USING ERRCODE = '22023';
  END IF;

  SELECT s.user_id INTO v_actor FROM public.auth_sessions s
    WHERE s.id = p_session AND s.user_id = p_actor AND s.revoked_at IS NULL
      AND s.expires_at > now() FOR SHARE;
  IF v_actor IS NULL THEN
    v_reason := 'unauthenticated';
  ELSIF p_input->'invalid' = 'true'::jsonb OR (p_op IN ('tenant','assign') AND p_target IS NULL) THEN
    v_reason := 'invalid_input';
  ELSIF p_org IS NULL OR p_env IS NULL THEN
    v_reason := 'no_context';
  ELSIF p_env NOT IN ('live','sandbox') THEN
    v_reason := 'invalid_context';
  ELSE
    -- Lock rollout configuration before org/lease/account for consistent order.
    IF p_op='save' AND app.m176_enabled(p_org) AND EXISTS(
      SELECT 1 FROM public.organizations o JOIN public.org_members m
        ON m.org_id=CASE WHEN o.environment::text='sandbox' THEN o.live_org_id ELSE o.id END
      WHERE o.id=p_org AND m.user_id=v_actor AND m.status='active' AND m.role='admin'
    ) THEN
      PERFORM app.m176_lock(p_org,NULL);
      FOR v_m176_lease IN SELECT l.id FROM public.leases l WHERE l.org_id=p_org
        AND (l.payee_bank_account_id=p_target OR (l.payee_bank_account_id IS NULL AND
          (p_input->'isDefault'='true'::jsonb OR app.m176_default(p_org)=p_target))) ORDER BY l.id
      LOOP PERFORM app.m176_lock(p_org,v_m176_lease.id); END LOOP;
    END IF;
    SELECT value INTO v_flag FROM public.platform_settings WHERE key = 'payee_details' FOR SHARE;
    SELECT * INTO v_org FROM public.organizations WHERE id = p_org FOR UPDATE;
    IF v_org.id IS NULL OR v_org.environment::text IS DISTINCT FROM p_env THEN
      v_reason := 'invalid_context';
    ELSE
      v_live_org := CASE WHEN v_org.environment::text='sandbox' THEN v_org.live_org_id ELSE p_org END;
      SELECT m.role::text INTO v_role FROM public.org_members m
        WHERE m.org_id = v_live_org
          AND m.user_id = v_actor AND m.status = 'active' FOR SHARE;
      v_role := coalesce(v_role, 'unknown');
      IF p_op = 'ingress' THEN
        v_reason := 'forbidden';
      ELSIF app.m176_enabled(p_org) AND (p_op='assign' OR (p_op='save' AND (
          nullif(p_input->>'ownerContactId','') IS NOT NULL OR EXISTS(SELECT 1 FROM public.bank_accounts b
            WHERE b.org_id=p_org AND b.id=p_target AND b.owner_contact_id IS NOT NULL)))) THEN
        -- Round 46 is the sole owner-selection writer for enabled organizations.
        v_reason:='forbidden';
      ELSIF jsonb_typeof(v_flag) IS DISTINCT FROM 'object'
        OR v_flag->'enabled' IS DISTINCT FROM 'true'::jsonb
        OR jsonb_typeof(v_flag->'allowed_org_ids') IS DISTINCT FROM 'array'
        OR NOT (v_flag->'allowed_org_ids' ? p_org::text)
        OR v_org.feature_flags->'payee_details' IS DISTINCT FROM 'true'::jsonb THEN
        IF p_op = 'tenant' THEN
          SELECT l.property_id,l.payee_bank_account_id,l.status,l.start_date,l.end_date INTO v_lease
            FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id
            JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
            WHERE l.id=p_target AND l.org_id=p_org AND c.user_id=v_actor AND c.is_tenant AND c.archived_at IS NULL
            FOR SHARE OF l,lp,c;
          IF NOT FOUND THEN v_reason := 'forbidden';
          ELSE
            v_role := 'tenant';
            -- No protected-number lookup when the flag is off.
            IF app.m176_enabled(p_org) THEN
              IF v_lease.status <> 'active' OR v_lease.start_date>current_date
                OR (v_lease.end_date IS NOT NULL AND v_lease.end_date<current_date) THEN
                v_reason:='forbidden';
              ELSE
                SELECT app.f21_read_account_number(p_org,b.id,'cached')->>'account_last5' INTO v_last5
                FROM public.bank_accounts b
                WHERE b.org_id=p_org AND b.archived_at IS NULL AND b.show_to_tenants
                  AND (b.property_id IS NULL OR b.property_id=v_lease.property_id)
                  AND b.id=coalesce(v_lease.payee_bank_account_id,app.m176_default(p_org));
              END IF;
            ELSE
              SELECT app.f21_read_account_number(p_org,b.id,'cached')->>'account_last5' INTO v_last5
              FROM public.bank_accounts b
                WHERE org_id = p_org AND archived_at IS NULL AND show_to_tenants
                  AND (property_id IS NULL OR property_id = v_lease.property_id)
                ORDER BY created_at, id LIMIT 1;
            END IF;
            v_data := jsonb_build_object('enabled', false, 'last5', v_last5, 'account', NULL);
          END IF;
        ELSE
          v_reason := 'disabled';
        END IF;
      ELSIF p_op <> 'tenant' AND (v_role <> 'admin'
        OR app.b056_member_paused(v_live_org,v_actor)
        OR NOT coalesce('settings.edit'=ANY(app.b017_effective(v_live_org,v_actor)),false)) THEN
        v_reason := 'forbidden';
      END IF;
    END IF;
  END IF;

  IF v_reason = 'ok' AND v_data IS NULL AND p_op = 'tenant' THEN
    -- The caller must be a tenant on the exact lease in the verified org.
    SELECT l.id, l.property_id, l.status, l.start_date, l.end_date, l.payee_bank_account_id
      INTO v_lease FROM public.leases l
      WHERE l.id = p_target AND l.org_id = p_org FOR SHARE;
    PERFORM 1 FROM public.lease_parties lp JOIN public.contacts c ON c.id = lp.contact_id AND c.org_id = lp.org_id
        WHERE lp.org_id = p_org AND lp.lease_id = v_lease.id AND c.user_id = v_actor
          AND c.is_tenant AND c.archived_at IS NULL
        FOR SHARE OF lp,c;
    IF v_lease.id IS NULL OR v_lease.status <> 'active'
      OR v_lease.start_date > current_date OR (v_lease.end_date IS NOT NULL AND v_lease.end_date < current_date)
      OR NOT FOUND THEN
      v_reason := 'forbidden';
    ELSE
      v_role := 'tenant';
      IF app.m176_enabled(p_org) THEN
        PERFORM set_config('request.jwt.claim.sub',v_actor::text,true);
        PERFORM set_config('app.active_org_id',p_org::text,true);
        PERFORM set_config('app.env',p_env,true);
        v_m176:=app.m176_gateway_internal(p_org,coalesce(v_org.live_org_id,v_org.id),p_env,p_session,'tenant','tenant','',p_target,'{}',p_attempt);
        IF v_m176->>'status'='ok' THEN
          v_data:=jsonb_build_object('enabled',true,'last5',NULL,'account',v_m176->'account');
          IF v_m176->>'noticeMonth' IS NOT NULL THEN v_data:=v_data||jsonb_build_object('noticeMonth',v_m176->'noticeMonth'); END IF;
          v_account_id:=(v_m176->'account'->>'id')::uuid;
          v_last5:=v_m176->'account'->>'account_last5';
          IF v_account_id IS NULL THEN v_outcome:='missing';
          ELSE
            -- The private gateway returns a full account only after its audit insert.
            v_logged:=true;
          END IF;
        ELSIF v_m176->>'status'<>'legacy' THEN v_reason:='forbidden'; END IF;
      END IF;
      IF v_reason='ok' AND v_data IS NULL THEN
        SELECT b.id INTO v_account_id FROM public.bank_accounts b
        WHERE b.org_id = p_org AND b.archived_at IS NULL AND b.show_to_tenants
          AND (b.property_id IS NULL OR b.property_id = v_lease.property_id)
          AND ((v_lease.payee_bank_account_id IS NOT NULL AND b.id = v_lease.payee_bank_account_id)
            OR (v_lease.payee_bank_account_id IS NULL AND b.is_default_payee AND b.owner_contact_id IS NULL))
        FOR SHARE OF b;
        v_account:=app.f21_read_account_number(p_org,v_account_id,'tenant');
        IF v_account->>'account_number' IS NULL THEN
          v_account_id:=NULL;
          v_outcome := 'missing';
          v_data := jsonb_build_object('enabled', true, 'last5', NULL, 'account', NULL);
        ELSE
          v_last5:=v_account->>'account_last5';
          v_account:=jsonb_set(v_account - 'propertyId','{owner_contact_id}',
            CASE WHEN v_account->>'owner_contact_id' IS NULL THEN 'null'::jsonb ELSE '"owner"'::jsonb END)
            ||'{"is_default_payee":false}'::jsonb;
          v_data := jsonb_build_object('enabled', true, 'last5', NULL, 'account', v_account);
        END IF;
      END IF; -- legacy account lookup
    END IF;
  ELSIF v_reason = 'ok' AND v_data IS NULL AND p_op = 'settings' THEN
    FOR v_row IN SELECT b.id FROM public.bank_accounts b
      WHERE b.org_id = p_org AND b.archived_at IS NULL ORDER BY b.created_at, b.id FOR SHARE OF b
    LOOP
      v_account:=app.f21_read_account_number(p_org,v_row.id,'settings') - 'propertyId';
      v_accounts := v_accounts || jsonb_build_array(v_account);
      INSERT INTO app.payee_access_log(attempt_id,operation,actor_id,org_id,environment,actor_role,target_id,bank_account_id,account_last5,outcome,reason)
        VALUES(p_attempt,p_op,v_actor,p_org,p_env,v_role,p_target,v_row.id,v_account->>'account_last5','allowed','ok');
      IF NOT FOUND THEN RAISE EXCEPTION 'payee access audit unavailable' USING ERRCODE='P0001'; END IF;
      v_logged := true;
    END LOOP;
    SELECT jsonb_build_object('country',v_org.country_code,'accounts',v_accounts,
      'owners',coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'display_name',c.display_name) ORDER BY c.display_name,c.id)
        FROM public.contacts c WHERE c.org_id=p_org AND c.is_owner AND c.archived_at IS NULL),'[]'::jsonb),
      'leases',coalesce((SELECT jsonb_agg(jsonb_build_object('id',l.id,'payee_bank_account_id',l.payee_bank_account_id) ORDER BY l.created_at,l.id)
        FROM public.leases l WHERE l.org_id=p_org),'[]'::jsonb)) INTO v_data;
  ELSIF v_reason = 'ok' AND v_data IS NULL AND p_op = 'assign' THEN
    IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR
      (p_input->'accountId' IS NOT NULL AND p_input->'accountId' <> 'null'::jsonb
        AND (jsonb_typeof(p_input->'accountId') <> 'string' OR (p_input->>'accountId') !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$')) THEN
      v_reason := 'invalid_input';
    ELSE
      v_account_id := nullif(p_input->>'accountId','')::uuid;
      SELECT property_id INTO v_lease FROM public.leases WHERE id=p_target AND org_id=p_org FOR UPDATE;
      IF NOT FOUND THEN v_reason := 'not_found';
      ELSIF v_account_id IS NOT NULL THEN
        PERFORM 1 FROM public.bank_accounts WHERE id=v_account_id AND org_id=p_org AND archived_at IS NULL AND show_to_tenants
          AND (property_id IS NULL OR property_id = v_lease.property_id) FOR SHARE;
        IF NOT FOUND THEN v_reason := 'invalid_input'; END IF;
      END IF;
      IF v_reason = 'ok' THEN
        UPDATE public.leases SET payee_bank_account_id=v_account_id,updated_at=now() WHERE id=p_target AND org_id=p_org;
        v_data := jsonb_build_object('leaseId',p_target,'accountId',v_account_id);
      END IF;
    END IF;
  ELSIF v_reason = 'ok' AND v_data IS NULL AND p_op = 'save' THEN
    IF jsonb_typeof(p_input) IS DISTINCT FROM 'object' OR jsonb_typeof(p_input->'isDefault') IS DISTINCT FROM 'boolean'
      OR jsonb_typeof(p_input->'details') IS DISTINCT FROM 'object' THEN
      v_reason := 'invalid_input';
    ELSE
      v_holder := btrim(p_input->>'holderName'); v_bank := btrim(p_input->>'bankName');
      v_bank_code := btrim(p_input->>'bankCode'); v_branch := btrim(p_input->>'branchCode');
      v_number := btrim(p_input->>'accountNumber'); v_default := (p_input->>'isDefault')::boolean;
      v_number_key := lower(regexp_replace(coalesce(v_number,''),'[^A-Za-z0-9]','','g'));
      IF nullif(p_input->>'ownerContactId','') IS NOT NULL THEN
        IF (p_input->>'ownerContactId') !~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$' THEN v_reason := 'invalid_input';
        ELSE v_owner := (p_input->>'ownerContactId')::uuid; END IF;
      END IF;
      IF v_holder IS NULL OR length(v_holder) NOT BETWEEN 1 AND 200 OR v_number IS NULL
        OR v_number !~ '^[A-Za-z0-9 -]{1,34}$' OR v_number_key = '' OR (v_default AND v_owner IS NOT NULL)
        OR (v_org.country_code = 'TW' AND (coalesce(v_bank_code,'') !~ '^[0-9]{3}$' OR coalesce(v_branch,'') !~ '^[A-Za-z0-9 -]{1,40}$'))
        OR (v_org.country_code <> 'TW' AND (v_bank IS NULL OR length(v_bank) NOT BETWEEN 1 AND 200))
        OR coalesce(p_input->'details'->>'swift','') !~ '^[A-Za-z0-9 -]{0,100}$'
        OR coalesce(p_input->'details'->>'routing','') !~ '^[A-Za-z0-9 -]{0,100}$' THEN
        v_reason := 'invalid_input';
      END IF;
      IF v_owner IS NOT NULL THEN
        PERFORM 1 FROM public.contacts WHERE id=v_owner AND org_id=p_org AND is_owner AND archived_at IS NULL FOR SHARE;
        IF NOT FOUND THEN v_reason := 'invalid_input'; END IF;
      END IF;
      -- Existing bank_accounts audit records its regular metadata. Prevent a
      -- number from being smuggled into those freely entered metadata fields.
      IF v_number_key <> '' AND EXISTS (
        SELECT 1 FROM unnest(ARRAY[v_holder,v_bank,v_bank_code,v_branch,
          p_input->'details'->>'swift',p_input->'details'->>'routing']) AS field(value)
        WHERE strpos(lower(regexp_replace(coalesce(field.value,''),'[^A-Za-z0-9]','','g')),v_number_key) > 0
      ) THEN v_reason := 'invalid_input'; END IF;
      IF p_target IS NOT NULL THEN
        PERFORM 1 FROM public.bank_accounts WHERE id=p_target AND org_id=p_org AND archived_at IS NULL FOR UPDATE;
        IF NOT FOUND THEN v_reason := 'not_found'; END IF;
      END IF;
      IF v_reason = 'ok' THEN
        PERFORM set_config('request.jwt.claim.sub',v_actor::text,true);
        IF v_org.country_code <> 'TW' THEN
          v_details := jsonb_strip_nulls(jsonb_build_object('swift',nullif(btrim(p_input->'details'->>'swift'),''),'routing',nullif(btrim(p_input->'details'->>'routing'),'')));
          v_bank_code := NULL; v_branch := NULL;
        END IF;
        IF app.m176_enabled(p_org) THEN
          v_m176_old_default:=app.m176_default(p_org);
          v_m176_old_account:=app.m176_account(p_org,p_target,false)-'is_default_payee';
          -- Compare the validated incoming value without retrieving a full
          -- old number. A change with an identical suffix still needs a notice.
          v_m176_number_changed:=NOT EXISTS(
            SELECT 1 FROM public.payee_account_numbers n
            WHERE n.org_id=p_org AND n.bank_account_id=p_target AND n.account_number=v_number);
        END IF;
        IF v_default THEN UPDATE public.bank_accounts SET is_default_payee=false,updated_at=now() WHERE org_id=p_org AND is_default_payee AND archived_at IS NULL; END IF;
        v_account_id := coalesce(p_target,gen_random_uuid());
        IF p_target IS NULL THEN
          INSERT INTO public.bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,details,owner_contact_id,is_default_payee,currency,show_to_tenants,updated_at)
            VALUES(v_account_id,p_org,v_holder,v_holder,nullif(v_bank,''),v_bank_code,v_branch,v_org.country_code,v_details,v_owner,v_default,v_org.default_currency,true,now());
        ELSE
          UPDATE public.bank_accounts SET holder_name=v_holder,bank_name=nullif(v_bank,''),bank_code=v_bank_code,branch_code=v_branch,country_code=v_org.country_code,details=v_details,owner_contact_id=v_owner,is_default_payee=v_default,show_to_tenants=true,updated_at=now() WHERE id=v_account_id AND org_id=p_org;
        END IF;
        INSERT INTO public.payee_account_numbers(bank_account_id,org_id,account_number,updated_by)
          VALUES(v_account_id,p_org,v_number,v_actor) ON CONFLICT(bank_account_id) DO UPDATE SET account_number=excluded.account_number,updated_by=v_actor;
        -- The sync trigger maintains the cache. Project the stored suffix for J2's write event.
        v_last5 := app.f21_read_account_number(p_org,v_account_id,'masked')->>'account_last5';
        IF app.m176_enabled(p_org) THEN
          INSERT INTO app.m176_lease_changes(org_id,lease_id,changed_at)
          SELECT l.org_id,l.id,clock_timestamp() FROM public.leases l WHERE l.org_id=p_org AND (
            (l.payee_bank_account_id IS NULL AND v_m176_old_default IS DISTINCT FROM app.m176_default(p_org)) OR
            (coalesce(l.payee_bank_account_id,app.m176_default(p_org))=v_account_id AND
              (v_m176_number_changed OR v_m176_old_account IS DISTINCT FROM (app.m176_account(p_org,v_account_id,false)-'is_default_payee')))
          ) ON CONFLICT(org_id,lease_id) DO UPDATE SET changed_at=EXCLUDED.changed_at;
        END IF;
        v_data := jsonb_build_object('accountId',v_account_id);
      END IF;
    END IF;
  END IF;

  IF v_reason <> 'ok' THEN v_outcome := 'denied'; v_data := NULL; END IF;
  IF NOT v_logged THEN
    INSERT INTO app.payee_access_log(attempt_id,operation,actor_id,org_id,environment,actor_role,target_id,bank_account_id,account_last5,outcome,reason)
      VALUES(p_attempt,p_op,v_actor,CASE WHEN v_org.id IS NOT NULL AND v_actor IS NOT NULL AND v_org.environment::text = p_env THEN p_org ELSE NULL END,
        CASE WHEN v_org.id IS NOT NULL AND v_actor IS NOT NULL AND v_org.environment::text = p_env THEN p_env ELSE NULL END,
        CASE WHEN v_actor IS NOT NULL THEN v_role ELSE NULL END,p_target,v_account_id,v_last5,v_outcome,v_reason);
    IF NOT FOUND THEN RAISE EXCEPTION 'payee access audit unavailable' USING ERRCODE='P0001'; END IF;
  END IF;
  RETURN jsonb_build_object('ok',v_reason='ok','reason',v_reason,'data',v_data);
END $$;
REVOKE ALL ON FUNCTION app.payee_gateway(uuid,uuid,uuid,text,uuid,text,uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION app.payee_gateway(uuid,uuid,uuid,text,uuid,text,uuid,jsonb) TO service_role;
COMMIT;
