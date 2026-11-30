-- MGT-169-AC3 (J3 rent pilot; Codex round 3 BLOCKING, Ron PR-103 「Fix + 4th round」): the 收款 row a rejected tenant
-- report belongs to is decided ONCE, when it is rejected, and stored; the row's 看紀錄 and its temporary 「回報未通過」
-- line read this stored bill and never recompute it, so voiding or writing off that bill later (B-124) cannot move the
-- rejection to another month.
-- Additive: one nullable column, a composite foreign key to the bill (same organization) and a CHECK that only a
-- rejected payment carries it. Every existing row is NULL, so the FK and CHECK validate trivially. No trigger, function,
-- grant, policy, flag or data change. Only the 3.0 quiet rejection path (rejectPayment { quiet: true }) writes it, in
-- the same UPDATE that rejects the payment; every other writer is unchanged. Rejections without it (older ones, or the
-- legacy path) are shown in no row's 看紀錄.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS rejected_row_invoice_id uuid;
ALTER TABLE public.payments ADD CONSTRAINT payments_rejected_row_invoice_fk
  FOREIGN KEY (org_id, rejected_row_invoice_id) REFERENCES public.invoices(org_id, id);
ALTER TABLE public.payments ADD CONSTRAINT payments_rejected_row_status_ck
  CHECK (rejected_row_invoice_id IS NULL OR status = 'rejected');
CREATE INDEX IF NOT EXISTS payments_rejected_row_idx ON public.payments(org_id, rejected_row_invoice_id)
  WHERE rejected_row_invoice_id IS NOT NULL;
COMMENT ON COLUMN public.payments.rejected_row_invoice_id IS
  'MGT-169-AC3: the bill whose month row this rejected tenant report belongs to, fixed at rejection (3.0 path only).';

COMMIT;
