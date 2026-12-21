-- F02: short-lived acknowledgement of the exact ID notice, before staging.
CREATE TABLE public.id_upload_acknowledgements (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  lease_id uuid NOT NULL REFERENCES public.leases(id) ON DELETE CASCADE,
  notice_sha256 text NOT NULL CHECK (notice_sha256 ~ '^[0-9a-f]{64}$'),
  acknowledged_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, lease_id)
);
ALTER TABLE public.id_upload_acknowledgements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.id_upload_acknowledgements FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.id_upload_acknowledgements TO service_role;

-- F03: the audit_log receipt paired with identity_document_access_log is immutable.
CREATE FUNCTION app.id_photo_audit_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Immutable ID photo access audit' USING ERRCODE = '55000';
END
$$;
REVOKE ALL ON FUNCTION app.id_photo_audit_immutable() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER id_photo_audit_no_change
BEFORE UPDATE OR DELETE ON public.audit_log FOR EACH ROW
WHEN (OLD.event_type IN ('id_document_view', 'id_document_download'))
EXECUTE FUNCTION app.id_photo_audit_immutable();
