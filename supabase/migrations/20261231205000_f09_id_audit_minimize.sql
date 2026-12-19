BEGIN;

-- F09: one canonical representation for generic, RPC and application audit
-- writers, including older review events written under auth_events.
CREATE FUNCTION public.f09_is_id_audit(a public.audit_log) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.table_name IN ('identity_documents', 'identity_document_access_log')
    OR (a.table_name = 'auth_events' AND a.event_type IN
      ('id_document_checked', 'id_document_returned'))
$$;

CREATE FUNCTION public.f09_minimal_id_audit(a public.audit_log) RETURNS public.audit_log
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE document_id text;
BEGIN
  IF a.table_name = 'identity_documents' THEN
    document_id := a.row_id;
  ELSIF a.table_name = 'identity_document_access_log' THEN
    a.event_type := coalesce(a.event_type, 'id_document_access');
    document_id := coalesce(a.new_row->>'document_id', a.old_row->>'document_id',
      a.new_row->>'documentId', a.old_row->>'documentId');
    IF document_id IS NULL THEN
      SELECT l.document_id::text INTO document_id
      FROM public.identity_document_access_log l
      WHERE l.org_id = a.org_id AND l.id::text = a.row_id;
    END IF;
  ELSE
    document_id := coalesce(a.new_row->>'documentId', a.old_row->>'documentId');
  END IF;
  -- Reject an unresolvable event rather than retain an access-log row ID.
  a.row_id := document_id::uuid::text;
  IF a.row_id IS NULL THEN
    RAISE EXCEPTION 'F09 identity audit has no document reference' USING ERRCODE = '23514';
  END IF;
  a.table_name := 'identity_documents';
  a.old_row := NULL;
  a.new_row := NULL;
  a.changed_cols := NULL;
  a.reason := NULL;
  a.request_id := NULL;
  a.active_role := NULL;
  a.context_revision := NULL;
  a.session_id := NULL;
  a.auth_method := NULL;
  a.auth_owner_id := NULL;
  a.context_targets := NULL;
  RETURN a;
END $$;

CREATE FUNCTION public.f09_id_audit_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF public.f09_is_id_audit(NEW) THEN
    NEW := public.f09_minimal_id_audit(NEW);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER f09_id_audit_insert BEFORE INSERT ON public.audit_log
FOR EACH ROW EXECUTE FUNCTION public.f09_id_audit_insert();

-- Preserve append-only protection everywhere except the exact, irreversible
-- reduction of an ID audit row by the table owner (including the lifecycle
-- definer below). No session marker or caller-controlled bypass.
CREATE FUNCTION public.f09_audit_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND current_user = pg_get_userbyid(
       (SELECT relowner FROM pg_class WHERE oid = 'public.audit_log'::regclass))
  THEN
    IF public.f09_is_id_audit(OLD)
       AND to_jsonb(NEW) = to_jsonb(public.f09_minimal_id_audit(OLD)) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'audit_log is append-only: % not allowed', TG_OP
    USING ERRCODE = '23514';
END $$;

DROP TRIGGER trg_audit_log_append_only ON public.audit_log;
CREATE TRIGGER trg_audit_log_append_only BEFORE UPDATE OR DELETE ON public.audit_log
FOR EACH ROW EXECUTE FUNCTION public.f09_audit_guard();

CREATE FUNCTION public.f09_scrub_document_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- BEFORE DELETE keeps access-log references resolvable even during cascades.
  -- BEFORE UPDATE runs for the existing retention purge and soft deletion.
  UPDATE public.audit_log a SET
    table_name = 'identity_documents', row_id = OLD.id::text,
    event_type = CASE WHEN a.table_name = 'identity_document_access_log'
      THEN coalesce(a.event_type, 'id_document_access') ELSE a.event_type END,
    old_row = NULL, new_row = NULL, changed_cols = NULL, reason = NULL,
    request_id = NULL, active_role = NULL, context_revision = NULL,
    session_id = NULL, auth_method = NULL, auth_owner_id = NULL, context_targets = NULL
  WHERE a.org_id = OLD.org_id AND public.f09_is_id_audit(a)
    AND (
      (a.table_name = 'identity_documents' AND a.row_id = OLD.id::text)
      OR (a.table_name <> 'identity_documents' AND (
        a.new_row->>'document_id' = OLD.id::text OR a.old_row->>'document_id' = OLD.id::text
        OR a.new_row->>'documentId' = OLD.id::text OR a.old_row->>'documentId' = OLD.id::text
        OR (a.table_name = 'identity_document_access_log' AND EXISTS (
          SELECT 1 FROM public.identity_document_access_log l
          WHERE l.org_id = OLD.org_id AND l.document_id = OLD.id AND l.id::text = a.row_id
        ))
      ))
    )
    AND (a.table_name <> 'identity_documents' OR a.old_row IS NOT NULL
      OR a.new_row IS NOT NULL OR a.changed_cols IS NOT NULL OR a.reason IS NOT NULL
      OR a.request_id IS NOT NULL OR a.active_role IS NOT NULL
      OR a.context_revision IS NOT NULL OR a.session_id IS NOT NULL
      OR a.auth_method IS NOT NULL OR a.auth_owner_id IS NOT NULL OR a.context_targets IS NOT NULL);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER f09_scrub_document_delete BEFORE DELETE ON public.identity_documents
FOR EACH ROW EXECUTE FUNCTION public.f09_scrub_document_audit();
CREATE TRIGGER f09_scrub_document_purge BEFORE UPDATE ON public.identity_documents
FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL)
EXECUTE FUNCTION public.f09_scrub_document_audit();

REVOKE ALL ON FUNCTION public.f09_is_id_audit(public.audit_log),
  public.f09_minimal_id_audit(public.audit_log), public.f09_id_audit_insert(),
  public.f09_audit_guard(), public.f09_scrub_document_audit()
FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
