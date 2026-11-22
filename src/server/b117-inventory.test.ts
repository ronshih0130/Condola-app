import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// B-117 tripwire (PR-060 a). Every file outside tests that names a B-117 status, column, table, gateway or reader must be
// in this allowlist with the reason it is safe: the gated writer, a gated reader, a renderer of gated data, a static
// exclusion, a staff-writer refusal, or registry/pin text. A new reader of B-117 data that is not listed breaks the build;
// a listed file that no longer matches must be removed (no stale entries).
export const B117_PATTERN = new RegExp([
  String.raw`['"\`](?:withdrawn|replaced)['"\`]`,
  String.raw`\b(?:replaces_payment_id|tenant_changed_at|b117_report_changes|b117_report_captures|b117_report_capture_rows|b117_event_seq|b117_withdrawn_notices|b117_capture(?:_report|_sent)?|b117_change_report|b117_edit_enabled|b117_report_bill_rows)\b`,
  String.raw`\b(?:TENANT_CHANGED(?:_STATUSES)?|B117_HIDDEN_STATUSES_SQL|withdrawnLine|editedLine|replacedAt|withdrawnAt)\b`,
].join("|"));

export const B117_ALLOWLIST: Record<string, string> = {
  "supabase/migrations/20261121170000_b117_payment_status_values.sql": "writer: adds the two enum values (nothing uses them in that file)",
  "supabase/migrations/20261121170001_b117_report_edit.sql": "writer + gate + gated SQL readers: app.b117_edit_enabled is the full rule; the change gateway, the capture trigger/function and app.b117_withdrawn_notices all require it",
  "scripts/write-pr-migrations.mjs": "registry text only (migration reasons)",
  "src/server/domain.ts": "staff writers refuse a tenant-changed report (confirm/reject/approveMatch); a safety refusal that must hold whatever the flag says",
  "src/server/b090-tenant-pay-reader.ts": "gated reader: with the gate OFF every query leaves withdrawn/replaced out (B117_HIDDEN_STATUSES_SQL); tenantPayView passes the full gate",
  "src/server/b090-tenant-pay-rules.ts": "pure rules over the gated reader's rows",
  "src/components/v3/tenant/pay.tsx": "renders gated rows only; HistoryReport also drops them when the gate is OFF",
  "src/server/b117-money-lines.ts": "gated reader: tenantReportEditEnabledForOrg in TS and app.b117_withdrawn_notices' own gate in SQL",
  "src/components/v3/m/money/money.tsx": "renders the gated change lines (empty when the gate is OFF)",
  "src/server/b117-report-change.ts": "gated writer (TS gate + the gateway's SQL gate)",
  "src/server/queries.ts": "static exclusion: listMatches never offers a withdrawn/replaced report (shows nothing B-117)",
  "src/server/b117-match-candidates.ts": "byte-pin helper text for the queries.ts and tenant-payment-history.tsx exclusions",
  "src/components/legacy-payments-list.tsx": "static exclusion: the legacy staff list never shows a withdrawn/replaced report",
  "src/components/tenant-payment-history.tsx": "static exclusion: the flag-OFF tenant page never shows a withdrawn/replaced report",
  "src/i18n/lanes/brand-v3-money.ts": "copy only (the approved 來源 line words); rendered only from gated data",
  "src/i18n/lanes/brand-v3-tenant-pay.ts": "copy only (the approved 已撤回／已修改 words); rendered only from gated data",
};

const SKIP = new Set(["node_modules", ".next", ".open-next", ".git", "coverage", "playwright-report", "test-results", ".wrangler", "out", "dist", ".tmp"]);
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (SKIP.has(name)) return [];
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}
export function b117Hits(root = "."): string[] {
  return ["src", "scripts", "supabase/migrations"].flatMap(dir => walk(join(root, dir)))
    .filter(path => /\.(ts|tsx|mjs|js|sql)$/.test(path) && !/\.(test|spec)\.(ts|tsx|mjs)$/.test(path))
    .map(path => path.replace(/^\.\//, ""))
    .filter(path => B117_PATTERN.test(readFileSync(join(root, path), "utf8")))
    .sort();
}

test("B-117 tripwire: every reader or writer of B-117 data is a listed, gated (or not-applicable) file", () => {
  const hits = b117Hits();
  const unlisted = hits.filter(path => !(path in B117_ALLOWLIST));
  assert.deepEqual(unlisted, [], `Ungated B-117 reference: gate it on the full rule (effective brand v2 AND brand_v3 AND tenant_report_edit), then list it here with the reason:\n${unlisted.join("\n")}`);
  const stale = Object.keys(B117_ALLOWLIST).filter(path => !hits.includes(path));
  assert.deepEqual(stale, [], `Stale B-117 allowlist entries:\n${stale.join("\n")}`);
});
