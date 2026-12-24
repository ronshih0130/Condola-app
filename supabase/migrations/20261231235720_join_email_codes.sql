-- PLT-81: a new account's address is confirmed with a code. Joining by invitation uses the private table of codes that
-- joining with LINE has (PLT-59). A code for joining by Email belongs to an invitation and an address: there is no LINE
-- flow, account or LINE subject, so these three are empty together. The app version before this one neither writes nor
-- reads such rows, and its own rows keep every check.
-- app.proved_emails: whose address was confirmed with a code or a mailed link. It holds for that address only.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='60s';

ALTER TABLE app.plt59_email_codes
  ALTER COLUMN flow_id DROP NOT NULL,
  ALTER COLUMN user_id DROP NOT NULL,
  ALTER COLUMN subject_hash DROP NOT NULL,
  ADD CONSTRAINT plt59_email_codes_line_or_email CHECK (num_nulls(flow_id, user_id, subject_hash) IN (0, 3));
CREATE INDEX plt59_email_codes_address_sends ON app.plt59_email_codes(email_hash, sent_at DESC);
CREATE INDEX plt59_email_codes_invitation_sends ON app.plt59_email_codes(invitation_id, sent_at DESC);
COMMENT ON TABLE app.plt59_email_codes IS 'PLT-59 and PLT-81 private email proof and rolling send budget; never plaintext codes or addresses. Without a flow, account and subject it is a code for joining by Email';

CREATE TABLE app.proved_emails (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email_hash text NOT NULL CHECK (email_hash ~ '^[a-f0-9]{64}$'),
  proved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE app.proved_emails ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.proved_emails FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.proved_emails TO service_role;
COMMENT ON TABLE app.proved_emails IS 'PLT-81-AC11: the account''s address was confirmed. Counts only while email_hash is the hash of the current address. For the server only';
COMMIT;
