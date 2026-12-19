# Privacy I/K — contact audit minimization (pending Ron GO)

The supplied I/K plan changes the B-005 contact audit contract for ordinary
and QR contacts alike. INSERT, UPDATE and DELETE snapshots retain internal
IDs, role booleans, preferred channel, lifecycle timestamps and masked phone
values only. An update to a sensitive field still records its column name.
The migration scrubs historical generic contact and LINE link/channel
snapshots, leaving typed vendor evidence and unrelated audit events intact.

This supersedes the B-005 QR placeholder and ordinary full-row snapshot
expectations. MGT-76-AC3/AC12 retain their existing masked phone history:
canonical Taiwan mobiles show `09xx‑•••‑xxx`, other values with at least eight
digits show only the last three digits, shorter values are fully masked,
and NULL or blank stays NULL. Already masked values are preserved exactly.
Historical placeholders cannot recover phone digits that were previously
redacted. Names, emails, full phones and LINE identifiers are excluded.
The historical scrub compares projected snapshots with stored snapshots and
rewrites only changed rows. Its notices contain counts only.

Decision proposed for Ron: approve the historical scrub and a 365-day ordinary
operational audit horizon subject to legal confirmation and separate evidence
and hold rules. No general deletion job is included.
