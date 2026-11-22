import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const golden = [
  "return (",
  '  <div data-v2-page={v2 ? "o-approvals" : undefined}>',
  '    <h2>{t("i_approvals")}</h2>',
  '    <p>{t("i_no_approvals")}</p>',
  "  </div>",
  ");",
].join("\n");

test("OFF keeps the exact placeholder JSX and returns before any reader call", () => {
  // OWN-35-AC4 (LPQ-20 = A; Ron 2026-11-21): under brand_v3 the ticket page's OFF block first opens the RO-DECIDED
  // read-only view (decided reader only: no pending or legacy history read); the brand_v3 OFF placeholder stays golden.
  const AC4 = `  // OWN-35-AC4 (LPQ-20 = A): under brand_v3 a past decision still opens the RO-DECIDED read-only view (the reader
  // admits only the owner's own decided ticket; anything else is B1-NOPERM). brand_v3 OFF keeps today's placeholder.
  if (await brandV3EnabledForOrg(session.orgId)) {
    const { ticketId } = await params;
    if (!isUuid(ticketId)) notFound();
    return <Suspense fallback={<DecidedLoading locale={session.locale} detail />}>
      <DecidedTicketPage session={session} ticketId={ticketId} />
    </Suspense>;
  }
`;
  for (const file of ["page.tsx", "[ticketId]/page.tsx"]) {
    let source = readFileSync(new URL(file, import.meta.url), "utf8");
    if (file === "[ticketId]/page.tsx") {
      assert.equal(source.split(AC4).length, 2, "the AC4 branch is present exactly once");
      assert.doesNotMatch(AC4, /ownerPending|ownerHistory/);
      source = source.replace(AC4, "");
    } else assert.ok(!source.includes("OWN-35-AC4"), "the list page OFF block is unchanged");
    const start = source.indexOf("if (!(await repairApprovalsEnabled(session.orgId))) {");
    assert.ok(start > 0);
    const block = source.slice(start).match(/\{\n([\s\S]*?)\n  \}/)?.[1];
    assert.ok(block);
    assert.equal(block.split("\n").map(line => line.slice(2)).join("\n"), golden);
    for (const call of source.matchAll(/await (?:ownerPending|ownerHistory)\(/g)) {
      assert.ok(call.index! > start + block.length);
    }
    const calls = [
      'await requireCurrentConsent(undefined, "page")', "await getSession()",
      "await brandV2EnabledForOrg(session.orgId)", "makeT(session.locale)",
    ].map(call => source.indexOf(call));
    assert.ok(calls.every((index, i) => index >= 0 && (i === 0 || index > calls[i - 1])));
    assert.ok(calls[3] < start);
  }
});
test("manager block returns nothing before reading when OFF", () => {
  const source = readFileSync(new URL("../../m/tickets/[id]/approval-panel.tsx", import.meta.url), "utf8");
  const policy = source.indexOf("await repairApprovalPanelPolicy(session.orgId, true)");
  const guard = source.indexOf("if (!policy.approvals) return null;");
  assert.ok(policy >= 0 && guard > policy && guard < source.indexOf("await managerApprovalView("));
  assert.ok(source.includes("enabled={policy.estimates}"));
});
