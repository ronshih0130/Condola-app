# F09 — ID audit minimization

Privacy v2.1 §4.3.5 and the 1213 privacy draft require primary ID metadata
to disappear with its parent. General audit history may retain the event
kind/action, actor, occurrence time, organization and document row ID.
On photo purge or document deletion, historical audit events for that
document must be reduced to that same representation, preserving event IDs.

### F03 view and download receipts (CoS, 2026-12-19)

Given a historical photo receipt with a resolvable document and a payload,
purge, parent deletion and the separately approved cleanup must use the same
audit-owner-only definer. It binds a private marker to one transaction and
one audit ID for the duration of the update. The F03 trigger permits only a
real change to the exact F09 reduction of the original receipt. This preserves
the event, actor, action, time and organization. A caller-set session variable
cannot create a marker.

Every other receipt update (including a no-op or a direct canonical rewrite)
and every receipt delete that reaches F03 must raise `55000`. Existing table
privileges and RLS still apply before the trigger.

### Historical cleanup

No general historical rewrite is part of migration 20261231205000.
The separate count and update below require an operator with table-owner
authority; execute the update only after the separate historical cleanup GO.

Count-only: scripts/f09-id-audit-count.sql.
Exact later-GO update: scripts/f09-id-audit-minimize.sql.

Legacy review payloads may use either documentId or document_id. Purge uses
document-specific index lookups, including legacy access-log references.
Missing or malformed document references are skipped by purge and counted
separately for operator follow-up. New ID audit inserts still require a valid
document reference. Historical cleanup also skips unresolved references.
