# B-128 implementation note — TEN-56-AC11

PR-087 a (Ron 2026-11-24): 類別 also fills the old category: 漏水→plumbing, 電力→electrical, 冷氣→hvac, 熱水器→appliance, 門鎖→other, 其他→other; null/empty keeps `input.category || "other"`, and undefined preserves legacy SQL and values.

Source: hub `07-brand/brand-3.0-1113/stories.md` Round 25, `screens.md` R25-TEN-REPAIR-TIP, and `brand-3.0.html` 第二十五輪 (Ron O6 A). Product map repair creation is BUILT; no repair state transition changes.

Both Brand 3.0 new-repair variants share six optional toggle chips and the five verbatim tips. The initial selection is empty; tapping the selected chip clears it. Tips are informational only. Existing title/description and visit validation stay intact. Keep the selected category across the visit form's failed-save recovery.

Store the exact selected label in nullable `maintenance_tickets.repair_category`. Preserve the existing `category` enum, v2 form, staff UI and legacy create payloads. Add only the timestamped migration, with a transaction, local lock timeout and six-value CHECK. No data backfill, SQL function change, grants, flags or outbound changes.

Both existing create actions validate the new FormData field; the domain repeats validation and admits it only for Brand 3.0 tenants. Insert the new value in the same tenant INSERT/transaction as the repair and optional visit. Omitted new field uses the existing SQL byte-for-byte. Never update the ticket afterwards or widen tenant UPDATE rights.

Validation: copy/render/action/domain unit coverage; DB red witness imports only base-existing modules and checks the new column before round-tripping values, NULL and CHECK failures. DB tests will be authored and registered but not run, per executor scope. Existing form/parity assertions change only for TEN-56-AC11; cite `Spec-Change: 07-brand/brand-3.0-1113/stories.md § Round 25` in the integrating PR.

Integrator owns the hub product-map regeneration/commit and Product-Map receipt (hub is outside this worktree), DB runs and non-author review. No new English copy or staff display is invented.
