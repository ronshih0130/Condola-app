-- Before 20261231235960 is undone, and after everything else that calls app.owner_report_reader is.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $patch$
DECLARE
  fn constant regprocedure := 'app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure;
  body text;
  amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'c4c94b4e49fb2d2d74b98dec468fa9d1' THEN RAISE EXCEPTION 'one report reader: app.statement_document differs from the reviewed text'; END IF;
  amended := replace(body, $old$    IF p_mode='roster' OR NOT app.owner_report_reader(s.id,actor,'{}',scope_day) THEN RETURN NULL; END IF;
$old$, $new$    IF s.status<>'issued' OR p_mode='roster' OR NOT EXISTS (
      SELECT 1 FROM public.contacts c JOIN public.property_owners po ON po.org_id=c.org_id AND po.owner_contact_id=c.id
       WHERE c.org_id=s.org_id AND c.id=s.owner_contact_id AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
         AND po.effective_from<=scope_day AND (po.effective_to IS NULL OR po.effective_to>scope_day)
    ) THEN RETURN NULL; END IF;
$new$);
  amended := replace(amended, $old$  IF p_kind='owner' AND NOT app.owner_report_reader(s.id,actor,props,scope_day) THEN RETURN NULL; END IF;
$old$, $new$  IF p_kind='owner' AND EXISTS (
    SELECT 1 FROM unnest(props) prop(id) WHERE NOT EXISTS (
      SELECT 1 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
      WHERE po.org_id=s.org_id AND po.property_id=prop.id AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
        AND po.effective_from<=scope_day AND (po.effective_to IS NULL OR po.effective_to>scope_day)
    )
  ) THEN RETURN NULL; END IF;
$new$);
  IF md5(amended) <> 'bdcf265be50cb865d002a7f595511827' THEN RAISE EXCEPTION 'one report reader: app.statement_document was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;

DROP FUNCTION app.owner_report_reader(uuid,uuid,uuid[],date);
COMMIT;
