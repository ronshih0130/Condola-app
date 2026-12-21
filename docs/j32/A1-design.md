# A1 full-bill preview planner

MGT-169-AC6 amended and MGT-170 use the same plan bytes for preview and issue. Preview plans the candidate set in one read-only query. Issue still derives and checks the digest with the scalar planner under its existing locks.

The private batch function raises `22023` for a null organization or planning date, or a null, non-finite, or non-first-of-month billing month, even with an empty lease list. Validation runs once before the set-based query. The preview gateway retains its existing input and admission behavior.
