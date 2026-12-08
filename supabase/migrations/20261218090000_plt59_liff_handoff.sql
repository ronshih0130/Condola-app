-- PLT-59 fix 2: private handoff history, no RPC/function or flag changes.
CREATE UNIQUE INDEX plt59_invitation_scope ON public.invitations(org_id,id);
CREATE TABLE app.plt59_liff_handoffs (
 code_hash text PRIMARY KEY CHECK (code_hash ~ '^[a-f0-9]{64}$'),
 org_id uuid NOT NULL,
 invitation_id uuid NOT NULL,
 mint_flow_id uuid NOT NULL UNIQUE REFERENCES app.b033_line_flows(id) ON DELETE CASCADE,
 redeemed_flow_id uuid UNIQUE REFERENCES app.b033_line_flows(id) ON DELETE SET NULL,
 minted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT statement_timestamp()+interval '15 minutes',
 used_at timestamptz,
 used_subject_hash text,
 voided_at timestamptz,
 restarted_at timestamptz,
 recovery_subject_hash text,
 recovery_browser_hash text,
 recovery_csrf_hash text,
 FOREIGN KEY (org_id,invitation_id) REFERENCES public.invitations(org_id,id) ON DELETE CASCADE,
 CHECK ((used_at IS NULL) = (used_subject_hash IS NULL)),
 CHECK (restarted_at IS NULL OR used_at IS NOT NULL),
 CHECK ((recovery_subject_hash IS NULL AND recovery_browser_hash IS NULL AND recovery_csrf_hash IS NULL) OR
  (recovery_subject_hash IS NOT NULL AND recovery_browser_hash IS NOT NULL AND recovery_csrf_hash IS NOT NULL))
);
CREATE INDEX plt59_handoff_invite_mints ON app.plt59_liff_handoffs(org_id,invitation_id,minted_at DESC);
ALTER TABLE app.plt59_liff_handoffs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.plt59_liff_handoffs FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT,INSERT,UPDATE,DELETE ON app.plt59_liff_handoffs TO service_role;
