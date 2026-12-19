# ID photo privacy v2.1 defect cases (F02 / F03)

- Given a tenant has not acknowledged the current ID-specific notice for their lease, when they attempt to upload an image, then the server rejects it before reading the photo body or storing ciphertext. An acknowledgement by another user, for another lease, or for an obsolete notice version is insufficient.
- Given the tenant explicitly acknowledges the current notice, when the acknowledgement commits, then they may stage photos for that lease for 24 hours. Starting a new acknowledgement discards previous staged slots, including pre-fix slots. Abandonment removes staged slots; the existing daily purge deletes slots older than 24 hours. Expired acknowledgements cannot authorize staging or finalization.
- Given an authorized ID photo view or download, when its access audit statement fails, then the server returns no signed URL or bytes. Each successful authorization or delivery commits exactly one corresponding audit event before returning its result.

- Given a successful finalize, its acknowledgement is consumed atomically. A subsequent photo upload requires a new acknowledgement, while a finalize retry for a locked document remains idempotent. An outdated notice version returns a distinct error prompting the tenant to reload.
- Given a Worker context that drops deferred work, successful photo authorization and delivery still commit both audit records before returning, and audit failure prevents disclosure.

- The legacy lease status reader keeps the existing SQL, effective permission guard, org scope, and result projection in `src/server/id-docs-reader.ts`. Its existing export in `id-docs.ts` continues to resolve to that reader. The B-090 flag-OFF parity check pins the entire reader module to the extracted original source so the photo privacy changes can stay in the ID document operations.
