-- MGT-168-AC4: a stale writer can name the staff member who created the locked revision.
-- Do not reopen direct SELECT grants on the settlement tables (S1a).
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

CREATE FUNCTION app.b011_stale_editor(p_org uuid, p_live uuid, p_env text, p_session uuid,
 p_lease uuid, p_settlement uuid, p_revision bigint) RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE a record; editor_name text;
BEGIN
 SELECT * INTO a FROM app.b011_admit(p_org, p_live, p_env, p_session);
 IF a.actor IS NULL THEN RETURN NULL; END IF;
 -- The writer holds the document lock. Match its returned revision, never an arbitrary historical editor.
 -- Staff identity belongs to the admitted live org, including its sandbox environment.
 SELECT nullif(btrim(p.display_name),'') INTO editor_name
 FROM app.deposit_settlement_records h
 JOIN app.deposit_settlement_revisions r ON r.org_id=h.org_id AND r.lease_id=h.lease_id
  AND r.settlement_id=h.id AND r.revision=h.document_revision
 JOIN public.org_members m ON m.org_id=p_live AND m.user_id=r.created_by AND m.status='active'
 JOIN public.profiles p ON p.id=m.user_id
 WHERE h.org_id=p_org AND h.lease_id=p_lease AND h.id=p_settlement AND h.document_revision=p_revision;
 RETURN editor_name;
END $$;
REVOKE EXECUTE ON FUNCTION app.b011_stale_editor(uuid,uuid,text,uuid,uuid,uuid,bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.b011_stale_editor(uuid,uuid,text,uuid,uuid,uuid,bigint) TO service_role;

COMMIT;
