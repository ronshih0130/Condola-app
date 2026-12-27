-- B-014, PLT-60. Who may read an owner's report stood inside app.statement_document. It moves into a function of its own, so another reader
-- can't get a second version of the rule. Nobody sees more or less than before, and nothing in the document's answer changes.
-- Undo: scripts/rollback/, the file of the same name.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Private. The report is issued, this person is its owner and has a home of the company on p_day, and has every one of p_homes on that day.
-- p_day is the company's own day. The homes belong to the version that is read; an empty list asks about the person alone, a missing list or
-- a home without a number is a no.
CREATE FUNCTION app.owner_report_reader(p_statement uuid, p_user uuid, p_homes uuid[], p_day date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_homes IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.owner_statements s
      JOIN public.contacts c ON c.org_id=s.org_id AND c.id=s.owner_contact_id
      JOIN public.property_owners po ON po.org_id=c.org_id AND po.owner_contact_id=c.id
     WHERE s.id=p_statement AND s.status='issued' AND c.user_id=p_user AND c.is_owner AND c.archived_at IS NULL
       AND po.effective_from<=p_day AND (po.effective_to IS NULL OR po.effective_to>p_day)
  ) AND NOT EXISTS (
    SELECT 1 FROM unnest(p_homes) home(id) WHERE NOT EXISTS (
      SELECT 1 FROM public.owner_statements s
        JOIN public.property_owners po ON po.org_id=s.org_id AND po.property_id=home.id
        JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
       WHERE s.id=p_statement AND c.user_id=p_user AND c.is_owner AND c.archived_at IS NULL
         AND po.effective_from<=p_day AND (po.effective_to IS NULL OR po.effective_to>p_day)
    )
  )
$$;
REVOKE ALL ON FUNCTION app.owner_report_reader(uuid,uuid,uuid[],date) FROM PUBLIC, anon, authenticated, service_role;

DO $patch$
DECLARE
  fn constant regprocedure := 'app.statement_document(uuid,text,uuid,text,uuid)'::regprocedure;
  body text;
  amended text;
BEGIN
  SELECT prosrc INTO STRICT body FROM pg_catalog.pg_proc WHERE oid = fn;
  IF md5(body) <> 'bdcf265be50cb865d002a7f595511827' THEN RAISE EXCEPTION 'one report reader: app.statement_document differs from the reviewed text'; END IF;
  amended := replace(body, $old$    IF s.status<>'issued' OR p_mode='roster' OR NOT EXISTS (
      SELECT 1 FROM public.contacts c JOIN public.property_owners po ON po.org_id=c.org_id AND po.owner_contact_id=c.id
       WHERE c.org_id=s.org_id AND c.id=s.owner_contact_id AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
         AND po.effective_from<=scope_day AND (po.effective_to IS NULL OR po.effective_to>scope_day)
    ) THEN RETURN NULL; END IF;
$old$, $new$    IF p_mode='roster' OR NOT app.owner_report_reader(s.id,actor,'{}',scope_day) THEN RETURN NULL; END IF;
$new$);
  amended := replace(amended, $old$  IF p_kind='owner' AND EXISTS (
    SELECT 1 FROM unnest(props) prop(id) WHERE NOT EXISTS (
      SELECT 1 FROM public.property_owners po JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
      WHERE po.org_id=s.org_id AND po.property_id=prop.id AND c.user_id=actor AND c.is_owner AND c.archived_at IS NULL
        AND po.effective_from<=scope_day AND (po.effective_to IS NULL OR po.effective_to>scope_day)
    )
  ) THEN RETURN NULL; END IF;
$old$, $new$  IF p_kind='owner' AND NOT app.owner_report_reader(s.id,actor,props,scope_day) THEN RETURN NULL; END IF;
$new$);
  IF md5(amended) <> 'c4c94b4e49fb2d2d74b98dec468fa9d1' THEN RAISE EXCEPTION 'one report reader: app.statement_document was not changed as reviewed'; END IF;
  EXECUTE replace(pg_get_functiondef(fn), body, amended);
END $patch$;
COMMIT;
