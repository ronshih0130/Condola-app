import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import test from "node:test";

const src = resolve(process.cwd(), "src");
const servicePath = join(src, "server", "repair-approval.ts");

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() ? [path] : [];
  });
}

test("B-021 production callers are confined to the owner decision and scoped views", () => {
  const callers: string[] = [];
  for (const path of files(src)) {
    const name = basename(path);
    const local = relative(src, path).replaceAll("\\", "/");
    if (/^repair-approval.*\.ts$/.test(name)
      || /\.(?:test|spec)\.[^.]+$/.test(name)
      || /(?:^|\/)(?:__tests__|tests?|e2e)\//.test(local)) continue;
    const source = readFileSync(path, "utf8");
    // Covers static imports/re-exports, side-effect imports, import(), and require().
    const imports = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["']([^"']+)["']/g;
    for (const match of source.matchAll(imports)) {
      if (/(?:^|\/)repair-approval(?:\.[cm]?[jt]sx?)?$/.test(match[1])) callers.push(local);
    }
  }
  assert.deepEqual([...new Set(callers)].sort(), [
    "app/api/owner-repair-decision/route.ts",
    "app/m/tickets/[id]/approval-panel.tsx",
    "app/o/approvals/[ticketId]/page.tsx",
    "app/o/approvals/approval-cards.tsx",
    "app/o/approvals/decision-form.tsx",
    "app/o/approvals/emergency.tsx",
    "components/v3/owner/home.tsx",
    "server/owner-home-v3.ts",
    "app/o/approvals/page.tsx",
    // B-093 RO-MORE: the rendering control only (repairApprovalsEnabled) decides whether 核准紀錄 is listed.
    "app/o/layout.tsx",
    // B-093 RO-DECIDED view: existing result/field labels from i18n/repair-approval only (no service import).
    "components/v3/o/decided/decided.tsx",
    // B-066 m-est gate (CEO 2026-11-21 16:55 PST): the existing repairApprovalPanelPolicy only; reads, no decision path.
    "server/b066-estimate-versions.ts",
    // MGT-166-AC4/AC5 (B-131 S2): bounded read-only batch; maintenance never calls it.
    "server/b057-repairs.ts",
    "server/vendor-job.ts",
    "server/vendor-repair.ts",
    // MGT-150 TK-RELAY: the existing scoped manager view (managerApprovalView) only, for admin/manager estimate viewers.
    "server/b3-ticket-relay.ts",
  ].sort());
});

test("B-021 service uses contracted gateways and the registered rendering control", () => {
  const full = readFileSync(servicePath, "utf8");
  const source = full.split("export async function repairApprovalsEnabled(")[0];
  const resolver = full.slice(source.length);
  const allowed = [
    "b013_submit_estimate",
    "b013_decide_estimate",
    "b013_authorize_emergency",
    "b013_record_appointment",
    "b013_record_vendor_appointment",
    "b013_emit_reminder",
    "b013_dispatch_allowed",
    "b013_manager_view", // MGT-166-AC4/AC5: batch retains the same manager gateway.
  ];
  const seen = new Set<string>();
  for (const match of source.matchAll(/\b(app|public)\.([a-z_][a-z0-9_]*)\b/gi)) {
    // O-HOME: only display columns joined to the owner gateway's admitted rows.
    // No independent table scan, alternate admission, private notes or write path.
    if (match[1] === "public") {
      const before = source.slice(Math.max(0, (match.index ?? 0) - 40), match.index ?? 0);
      if (["maintenance_tickets", "properties"].includes(match[2])) assert.match(before, /LEFT JOIN $/);
      // The home projection's read-only authority clause: the owner's CURRENT property_owners row
      // (ownerPropertyScope rule, bound to the session user). No other table and no write.
      else if (match[2] === "property_owners") assert.match(before, /WHERE EXISTS \(SELECT 1 FROM $/);
      else if (match[2] === "contacts") {
        // 12/12 CoS vendor display ruling: only the v3 home projection gets the assigned name.
        const after = source.slice(match.index! + match[0].length);
        if (after.startsWith(" vc ")) {
          assert.match(before, /LEFT JOIN $/);
          assert.match(after, /^ vc ON vc\.org_id=t\.org_id AND vc\.id=t\.assigned_vendor_contact_id"/);
        } else {
          assert.match(before, /property_owners hpo JOIN $/);
        }
      }
      // PR-015: the organization's time zone for the org-local current-owner date (same rule as the gateways).
      else if (match[2] === "organizations") assert.match(before, /" JOIN $/);
      else assert.fail(`unexpected public table ${match[2]}`);
      continue;
    }
    assert.equal(match[1], "app", "Only gateways and the two pinned home display joins");
    assert.ok(allowed.includes(match[2]), "Non-gateway reference: " + match[0]);
    assert.match(source.slice((match.index ?? 0) + match[0].length), /^\s*\(/);
    seen.add(match[2]);
  }
  assert.deepEqual([...seen].sort(), [...allowed].sort());
  assert.match(source, /svc\(session\.userId,/);
  assert.match(source, /homeDetails \? " LEFT JOIN public\.maintenance_tickets t ON t\.id=r\.ticket_id AND t\.org_id=\$1 AND t\.property_id=r\.property_id/);
  assert.match(source, /LEFT JOIN public\.properties p ON p\.id=r\.property_id AND p\.org_id=\$1/);
  assert.match(source, /homeDetails \? " \|\| jsonb_build_object\('property_name',p\.name,'item',t\.title,'vendor_name',vc\.display_name\)" : ""/);
  assert.match(source, /B-013 shared state; B-021 flag-gated/);
  const readerNames = [...source.matchAll(/"(b013_(?:owner_pending|owner_history|manager_view))"/g)].map(match => match[1]);
  assert.deepEqual([...new Set(readerNames)].sort(), ["b013_manager_view", "b013_owner_history", "b013_owner_pending"]);
  assert.match(source, /session.orgId, session.liveOrgId, session.environment, session.sessionId/);
  assert.match(resolver, /public.organizations o CROSS JOIN public.platform_settings f/);
  assert.match(resolver, /jsonb_typeof\(f.value->'allowed_org_ids'\)='array'/);
  assert.match(resolver, /f.value->'allowed_org_ids' @> jsonb_build_array\(o.id::text\)/);
  assert.match(resolver, /o.feature_flags->'repair_approvals'='true'::jsonb/);
  assert.match(resolver, /f.value->'enabled'='true'::jsonb/);
});

test("decision route parses the client request ID and delegates authorization to the gateway", () => {
  const route = readFileSync(join(src, "app/api/owner-repair-decision/route.ts"), "utf8");
  assert.match(route, /await requireCurrentConsent\(undefined, "api"\)/);
  assert.match(route, /session.kind !== "owner"/);
  assert.match(route, /import \{ parseRequestId \} from "\.\/request-id"/);
  assert.match(route, /const requestId = parseRequestId\(fields\.requestId\)/);
  assert.match(route, /if \(requestId === null\) throw new FlowError\("errors\.required"\)/);
  assert.match(route, /input = \{ requestId, versionId: fields\.versionId/);
  assert.match(route, /await decideEstimate\(session, \{ \.\.\.input, requestId: input\.requestId \}\)/);
  assert.doesNotMatch(route, /randomUUID|app\.|public\.|requestId:\s*(?:fields|value)\./);
  assert.match(route, /code === "40001"/);
});
