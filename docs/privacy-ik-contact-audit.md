# Privacy I/K — contact audit minimization (pending Ron GO)

The supplied I/K plan changes the B-005 contact audit contract for ordinary
and QR contacts alike. INSERT, UPDATE and DELETE snapshots retain internal
IDs, role booleans, preferred channel and lifecycle timestamps only.
An update to a sensitive field still records its column name. The migration
scrubs historical generic contact and LINE link/channel snapshots, leaving
typed vendor evidence and unrelated audit events intact.

This supersedes the B-005 QR placeholder and ordinary full-row snapshot
expectations. It also supersedes the historic masked phone value expectation
in MGT-76-AC3/AC12 for contact audit events: the change event, actor and
timestamp remain, and the old/new values are unavailable (null).

Decision proposed for Ron: approve the historical scrub and a 365-day ordinary
operational audit horizon subject to legal confirmation and separate evidence
and hold rules. No general deletion job is included.
