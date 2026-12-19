# F09 — ID audit minimization

Privacy v2.1 §4.3.5 and the 1213 privacy draft require primary ID metadata
to disappear with its parent. General audit history may retain the event
kind/action, actor, occurrence time, organization and document row ID.
On photo purge or document deletion, historical audit events for that
document must be reduced to that same representation, preserving event IDs.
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
