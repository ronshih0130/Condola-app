# B001-S3 send-form read edge case

MGT-158-AC11/AC14: Given an admitted e-sign send-form reader, when computing
`onlineSendBlocked`, then a fully signed lease, a legacy `lease_signed_pdfs`
row, or a live 3.0 paper contract blocks online sending. Read the latter only
through `paperContractAvailableFor` followed by `paperContractView3`; never
query private paper tables directly. Paper admission OFF, no live contract,
or a denied paper read contributes false without failing the send form.
Existing database send guards remain authoritative.

Regression coverage: `src/server/esign/v3-send-form.test.ts`.
