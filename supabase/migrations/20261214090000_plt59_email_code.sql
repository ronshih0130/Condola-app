-- PLT-59 AC1-AC6: private, hash-only challenges and rolling send history.
-- No flag activation, RPC, role switch, backfill or existing function replacement.
CREATE TABLE app.plt59_email_codes (
 id uuid PRIMARY KEY,
 org_id uuid NOT NULL REFERENCES public.organizations(id),
 invitation_id uuid NOT NULL REFERENCES public.invitations(id),
 flow_id uuid NOT NULL REFERENCES app.b033_line_flows(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
 subject_hash text NOT NULL,
 email_hash text NOT NULL,
 code_hash text NOT NULL CHECK (code_hash ~ '^[a-f0-9]{64}$'),
 sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes',
 wrong_attempts integer NOT NULL DEFAULT 0 CHECK (wrong_attempts BETWEEN 0 AND 5),
 voided_at timestamptz,
 consumed_at timestamptz,
 delivery text NOT NULL DEFAULT 'pending' CHECK (delivery IN ('pending','captured','accepted','failed'))
);
CREATE INDEX plt59_email_codes_account_sends ON app.plt59_email_codes(user_id,sent_at DESC);
CREATE INDEX plt59_email_codes_flow ON app.plt59_email_codes(flow_id,sent_at DESC);
ALTER TABLE app.plt59_email_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.plt59_email_codes FROM PUBLIC,anon,authenticated;
GRANT SELECT,INSERT,UPDATE,DELETE ON app.plt59_email_codes TO service_role;
COMMENT ON TABLE app.plt59_email_codes IS 'PLT-59 private email proof and per-account rolling send budget; never plaintext codes or addresses';
