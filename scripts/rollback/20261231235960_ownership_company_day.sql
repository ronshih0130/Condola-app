-- Disposable inverse for the ownership calendar rehearsal. An app-only rollback leaves the DB in place.
-- No data changes. Preserve each end operator, explicit business dates, function settings and ACLs.
-- Each edit is [exact old text, exact replacement, occurrence count] in pg_proc.prosrc.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $undo$
DECLARE
  fn regprocedure;
  before_md5 text;
  after_md5 text;
  edits text[];
  edit text[];
  original pg_catalog.pg_proc%ROWTYPE;
  amended text;
BEGIN
  FOR fn, before_md5, after_md5, edits IN VALUES
    -- MGT-176. After the lease guards have derived property_id.
    ('app.m176_new_lease()'::regprocedure,
     '02d25c021a2b719885b34be213e20f80', '367a2f35a0cfcbe3ee260c9b40b8bab0', ARRAY[
      [$old$app.m176_resolve(NEW.org_id,NEW.property_id,(SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=NEW.org_id))$old$,
       $new$app.m176_resolve(NEW.org_id,NEW.property_id,current_date)$new$, '1']
     ]),

    -- F21 + 35490 + 35495. Only the six owner arguments remain. now_at is reset after locking.
    ('app.m176_gateway_internal(uuid,uuid,text,uuid,text,text,text,uuid,jsonb,uuid)'::regprocedure,
     '1ac2c7ebf105c34f371234dda3a6f951', '592c6b227a6ad8cadac82fc0f381b3d7', ARRAY[
      [$old$,(now() AT TIME ZONE org.timezone)::date)$old$,
       $new$,current_date)$new$, '6']
     ]),

    -- PLT-77. The resolver still accepts explicit dates.
    ('app.plt77_payees_to_choose(uuid,uuid)'::regprocedure,
     '7a94ec88282363967e9d13bce729dca8', '53d57d9fa0e95227df17828725ed0acf', ARRAY[
      [$old$app.m176_resolve(p_org, p.id, (SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))$old$,
       $new$app.m176_resolve(p_org, p.id, current_date)$new$, '1']
     ]),

    -- B-014 through 35910. One day for the contact, every property and the rent sources.
    ('app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure,
     'bdcf265be50cb865d002a7f595511827', 'bf7de217c10307c66ca9c5d63d0a0064', ARRAY[
      [$old$scope_day:=(now() AT TIME ZONE zone)::date;$old$,
       $new$scope_day:=CASE WHEN p_mode='rent' THEN (clock_timestamp() AT TIME ZONE zone)::date ELSE current_date END;$new$, '1']
     ]),

    -- MGT-130. Keep d for the lease, planned move-out and notice.
    ('app.b071_intent_core(uuid,uuid,text,uuid,uuid,uuid,integer,text,text,text,text,boolean,boolean,boolean,boolean,text,text,text,integer)'::regprocedure,
     '91c7e0d0f1a1b55d9d2642c71363cbc6', '43d98bc94332d4362aea53de7da7a434', ARRAY[
      [$old$po.effective_from<=(SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org)
   AND (po.effective_to IS NULL OR po.effective_to>=(SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org))$old$,
       $new$po.effective_from<=d AND (po.effective_to IS NULL OR po.effective_to>=d)$new$, '1']
     ]),

    -- MGT-130. Both bounds of the owner cards, same inclusive end.
    ('app.b071_owner_renewal_context(uuid,uuid,text,text)'::regprocedure,
     '34a19442347ab831c6265813021a31de', '9fed93af2f90a22b312b2907eb89928d', ARRAY[
      [$old$(SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=p_org)$old$,
       $new$(clock_timestamp() AT TIME ZONE property.timezone)::date$new$, '2']
     ]),

    -- MGT-236. Explicit received_on still wins. Preserve prior instants and stored owner_ids.
    ('app.b011_count_for_owner(uuid,uuid)'::regprocedure,
     '477ef44d876ac038818c0a2ce033be59', '3172d02af53533424d0138ec5699f1e0', ARRAY[
      [$old$(now() AT TIME ZONE company.timezone)::date$old$,
       $new$(clock_timestamp() AT TIME ZONE pr.timezone)::date$new$, '1'],
      [$old$JOIN public.organizations company ON company.id=l.org_id WHERE l.org_id=h.org_id AND l.id=h.lease_id;$old$,
       $new$JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id WHERE l.org_id=h.org_id AND l.id=h.lease_id;$new$, '1'],
      [$old$(prior.sent_at AT TIME ZONE company.timezone)::date AS on_day FROM public.organizations company WHERE company.id=h.org_id$old$,
       $new$(prior.sent_at AT TIME ZONE pr.timezone)::date AS on_day FROM public.properties pr WHERE pr.org_id=h.org_id AND pr.id=home$new$, '1']
     ]),

    -- MGT-236. Use the same day for hasOwner and the first open report month.
    ('app.b011_owner_view(uuid)'::regprocedure,
     '5a2595a99e0ff364fe5ee5ad79b96b96', 'a65878106f69d8b44454feb83f3de8c3', ARRAY[
      [$old$(now() AT TIME ZONE company.timezone)::date$old$,
       $new$(clock_timestamp() AT TIME ZONE pr.timezone)::date$new$, '1'],
      [$old$JOIN public.organizations company ON company.id=l.org_id WHERE l.org_id=h.org_id AND l.id=h.lease_id;$old$,
       $new$JOIN public.properties pr ON pr.org_id=l.org_id AND pr.id=l.property_id WHERE l.org_id=h.org_id AND l.id=h.lease_id;$new$, '1']
     ]),

    -- OWN-33. One PK lookup correlated to the matching link and contact. No policy or role changes.
    ('app.is_property_owner(uuid)'::regprocedure,
     '32c28a1316f4e88cb88cac3a3bf7bc81', 'd53760777cfe3b45d848231bb793f52d', ARRAY[
      [$old$(SELECT po.effective_from <= (now() AT TIME ZONE o.timezone)::date
                            AND (po.effective_to IS NULL OR po.effective_to > (now() AT TIME ZONE o.timezone)::date)
                         FROM public.organizations o WHERE o.id=po.org_id AND o.id=c.org_id)$old$,
       $new$(po.effective_to IS NULL OR po.effective_to > current_date)$new$, '1']
     ]),

    -- O_PHONE_CURRENT_OWNER. Member expiry only. Keep the owner and invoice predicates.
    ('app.owner_lease_tenants()'::regprocedure,
     '808789fbcc080198ad416b66e307f672', 'fa0759ddb41a7c7fcb578909e87d490b', ARRAY[
      [$old$row on the company day, regardless of start date or archive status.$old$,
       $new$row on database current_date, regardless of start date or archive status.$new$, '1'],
      [$old$po.effective_to > (SELECT (now() AT TIME ZONE o.timezone)::date FROM public.organizations o WHERE o.id=po.org_id)$old$,
       $new$po.effective_to > current_date$new$, '1']
     ])
  LOOP
    SELECT * INTO STRICT original FROM pg_catalog.pg_proc WHERE oid = fn AND prosecdef;
    IF md5(original.prosrc) IS DISTINCT FROM before_md5 THEN
      RAISE EXCEPTION 'ownership company day undo: % differs from the reviewed text', fn;
    END IF;
    amended := original.prosrc;
    FOREACH edit SLICE 1 IN ARRAY edits LOOP
      IF length(amended) - length(replace(amended, edit[1], '')) <> length(edit[1]) * edit[3]::int THEN
        RAISE EXCEPTION 'ownership company day undo: % expected % occurrences of %', fn, edit[3], edit[1];
      END IF;
      amended := replace(amended, edit[1], edit[2]);
    END LOOP;
    IF amended = original.prosrc OR md5(amended) IS DISTINCT FROM after_md5 THEN
      RAISE EXCEPTION 'ownership company day undo: % was not changed as reviewed', fn;
    END IF;
    EXECUTE replace(pg_catalog.pg_get_functiondef(fn), original.prosrc, amended);
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = fn AND md5(p.prosrc) = after_md5 AND p.prosecdef
         AND p.proowner = original.proowner AND p.provolatile = original.provolatile
         AND (fn <> 'app.is_property_owner(uuid)'::regprocedure OR p.provolatile = 's')
         AND NOT has_function_privilege('anon', fn, 'EXECUTE')
         AND p.proconfig IS NOT DISTINCT FROM original.proconfig
         AND p.proacl IS NOT DISTINCT FROM original.proacl
    ) THEN
      RAISE EXCEPTION 'ownership company day undo: % failed the closing check', fn;
    END IF;
  END LOOP;
END $undo$;

COMMIT;
