import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import test, { mock } from "node:test";
import { Client, type QueryResult } from "pg";
import { withClient } from "./db";
import { createTicket } from "./domain";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { __setVendorLinkKillSwitchForTests, approveVendorSharing, dispatchVendor, loadVendorJob, loadVendorDispatch } from "./vendor-repair";
import { submitVendorEstimate, managerVendorEstimates, vendorEstimateContext } from "./vendor-estimates";
import { decideEstimate, recordVendorAppointment, repairApprovalsEnabled, managerApprovalView } from "./repair-approval";
import { hashVendorToken } from "./vendor-repair-rules";
import { PHOTO_BUCKET, ticketPhotoPath } from "./repair-rules";
import { POST } from "../app/api/vendor-estimate/route";
import type { VendorEstimateInput } from "./vendor-estimate-rules";
import type { Session } from "./types";
import { ticketDetail } from "./queries";
import { withoutBrandV4HostEdits } from "./brand-v4-reviewed-edits";
import { ApprovalPanel } from "../app/m/tickets/[id]/approval-panel";
import { VendorEstimatePanel } from "../app/m/tickets/[id]/vendor-estimate-panel";
import { isValidElement, type ReactNode } from "react";

async function renderEstimateChildren(node: ReactNode): Promise<void> {
  if (Array.isArray(node)) { for (const child of node) await renderEstimateChildren(child); }
  else if (isValidElement<{ children?: ReactNode }>(node)) {
    if (node.type === VendorEstimatePanel) {
      await VendorEstimatePanel(node.props as Parameters<typeof VendorEstimatePanel>[0]);
    } else await renderEstimateChildren(node.props.children);
  }
}
async function trace(work: () => Promise<unknown>) {
  const spy = mock.method(Client.prototype, "query");
  try { await work(); return spy.mock.calls.map(call => String(call.arguments[0])); }
  finally { spy.mock.restore(); }
}


disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "http://127.0.0.1:43123";
const admin: Session = { userId: USERS.admin, orgId: ORG_ID, liveOrgId: ORG_ID, sessionId: randomUUID(),
  email: "staff@demo", name: "Staff", kind: "staff", role: "admin", environment: "live",
  locale: "zh-TW", calendar: "gregorian", leaseId: null };
const tenant: Session = { ...admin, userId: USERS.tenant2, sessionId: randomUUID(), kind: "tenant", role: null };
const foreign: Session = { ...admin, userId: USERS.coastAdmin, sessionId: randomUUID() };
const tables = ["public.maintenance_tickets", "public.repair_vendor_jobs", "public.repair_vendor_secrets",
  "public.repair_vendor_job_shared_photos", "public.files", "public.ticket_attachments", "public.ticket_comments",
  "public.expenses", "public.audit_log", "app.b026_vendor_estimates", "app.b013_estimate_heads",
  "app.b013_estimate_versions", "app.b013_estimate_decisions", "app.b013_repair_commands",
  "app.b013_repair_appointments", "app.b013_repair_emergencies", "app.b013_repair_event_outbox"];
async function snapshot(on?: Client) {
  const read = async (client: Client) => {
    const out: Record<string, string> = {};
    for (const name of tables) out[name] = (await client.query(`SELECT md5(coalesce(string_agg(row_to_json(r)::text,'' ORDER BY row_to_json(r)::text),'')) hash FROM ${name} r`)).rows[0].hash;
    return out;
  };
  return on ? read(on) : withClient(read);
}
async function setting(value: unknown, orgFlag: unknown = true) {
  await withClient(async client => {
    await client.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='vendor_estimates'", [JSON.stringify(value)]);
    await client.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('vendor_estimates',$2::jsonb) WHERE id=$1", [ORG_ID, JSON.stringify(orgFlag)]);
  });
}
const on = () => setting({ enabled: true, allowed_org_ids: [ORG_ID] });
async function issue() {
  await withClient(client => client.query("UPDATE organizations SET feature_flags=feature_flags||'{\"repair_approvals\":false}' WHERE id=$1", [ORG_ID]));
  const lease = await withClient(client => client.query(`SELECT l.id FROM leases l JOIN lease_parties lp ON lp.lease_id=l.id
    JOIN contacts c ON c.id=lp.contact_id WHERE c.user_id=$1 AND l.org_id=$2 AND l.status='active' ORDER BY l.id LIMIT 1`, [USERS.tenant2, ORG_ID]));
  const ticketId = await createTicket(tenant, { leaseId: lease.rows[0].id, category: "plumbing", title: "Estimate fixture", description: "Private request" });
  const job = await dispatchVendor(admin, ticketId, { vendorName: `B026-${randomUUID()}`, vendorPhone: "0912000111",
    vendorTrade: "plumbing", contactWindow: "Monday" }, origin);
  __setVendorLinkKillSwitchForTests(true);
  await approveVendorSharing(admin, ticketId, job.jobId, { description: "Approved work", attachmentIds: [] });
  await withClient(client => client.query("UPDATE organizations SET feature_flags=feature_flags||'{\"repair_approvals\":true}' WHERE id=$1", [ORG_ID]));
  const token = new URL(job.url).pathname.slice(3);
  const region = await withClient(async client => (await client.query(`SELECT p.currency::text currency,r.minor_unit FROM maintenance_tickets t
    JOIN properties p ON p.id=t.property_id JOIN organizations o ON o.id=t.org_id
    JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency WHERE t.id=$1`, [ticketId])).rows[0]);
  const input: VendorEstimateInput = { requestId: randomUUID(), expectedHeadId: null, amountMinor: BigInt(500001),
    currency: region.currency.trim(), minorUnit: region.minor_unit, workScope: "Replace valve", evidence: [] };
  return { ...job, ticketId, token, input };
}
type Job = Awaited<ReturnType<typeof issue>>;
async function attachment(job: Job) {
  const id = randomUUID(), fileId = randomUUID();
  await withClient(async client => {
    await client.query(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes)
      VALUES($1,$2,$3,$4,'estimate.jpg','image/jpeg',4)`, [fileId, ORG_ID, PHOTO_BUCKET, ticketPhotoPath(ORG_ID, job.ticketId, fileId, "image/jpeg")]);
    await client.query(`INSERT INTO ticket_attachments(id,org_id,ticket_id,file_id,is_internal,vendor_job_id)
      VALUES($1,$2,$3,$4,false,$5)`, [id, ORG_ID, job.ticketId, fileId, job.jobId]);
  });
  return { id };
}
async function http(job: Job, input = job.input) {
  return POST(new Request(origin + "/api/vendor-estimate", { method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ token: job.token, ...input, amountMinor: input.amountMinor.toString() }) }));
}
async function waitForLock(client: Client, fragment: string, polling = false) {
  for (let i = 0; i < 100; i++) {
    await client.query("SELECT pg_stat_clear_snapshot()");
    const result = await client.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND (CASE WHEN $2 THEN wait_event='PgSleep' ELSE wait_event_type='Lock' END) AND position($1 in query)>0", [fragment, polling]);
    if (result.rowCount) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("Expected observed PostgreSQL lock wait");
}

test("B-026 vendor estimate submission and manager comparison", async t => {
  const clone = await cloneTestDatabase();
  try {
    await withClient(async client => {
      const flag = (await client.query("SELECT value FROM platform_settings WHERE key='vendor_estimates'")).rows[0].value;
      assert.deepEqual(flag, { enabled: false, allowed_org_ids: [] });
      for (const session of [admin, tenant, foreign]) await client.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
        VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [session.sessionId, session.userId, randomUUID()]);
      await client.query("UPDATE organizations SET feature_flags=feature_flags||'{\"vendor_dispatch\":true,\"vendor_link\":true}' WHERE id=$1", [ORG_ID]);
      await client.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='repair_approvals'", [ORG_ID]);
      await client.query("UPDATE property_owners SET repair_approval_threshold_minor=500000 WHERE org_id=$1", [ORG_ID]);
    });
    const job = await issue();
    await t.test("OFF and malformed flags: zero writes; legacy response and source unchanged", async () => {
      const legacy = JSON.stringify(await loadVendorJob(job.token));
      for (const [global, org] of [
        [{ enabled: false, allowed_org_ids: [ORG_ID] }, true],
        [{ enabled: "true", allowed_org_ids: [ORG_ID] }, true],
        [{ enabled: true, allowed_org_ids: ORG_ID }, true],
        [{ enabled: true, allowed_org_ids: [ORG2_ID] }, true],
        [{ enabled: true, allowed_org_ids: [ORG_ID] }, "true"],
        [{ enabled: true, allowed_org_ids: [ORG_ID] }, false], [null, true], [{}, null],
      ] as [unknown, unknown][]) {
        await setting(global, org);
        const before = await snapshot();
        assert.deepEqual(await submitVendorEstimate(job.token, job.input), { status: "rejected_disabled" });
        assert.equal(await vendorEstimateContext(job.token), null);
        assert.deepEqual(await managerVendorEstimates(admin, job.ticketId), []);
        assert.equal((await http(job)).status, 200);
        assert.deepEqual(await snapshot(), before);
        assert.equal(JSON.stringify(await loadVendorJob(job.token)), legacy);
      }
      const file = "src/app/v/[token]/page.tsx";
      // B-035 (#83) adds a strictly flag-gated "Continue in LINE" entry to this page. Strip exactly
      // those reviewed additions; everything else must still equal the B-026 baseline byte for byte.
      // B-085 part 2 / app #180 adds the brand_v3 V-TOKEN shell and notification resolver.
      // Strip only its exact reviewed imports, reads, wrapper and call-site changes before B-035.
      // B-101 (VEN-31 vendor LINE sign-in) adds a gated entry to the V-TOKEN shell; strip exactly those lines too.
      // B-105 (vendor_job_v3 RV case) adds two imports, one gated case read and one early case return; strip exactly those.
      // B-097 (vendor close / RV report) adds one import name and one report prop on the ready case view; strip exactly those.
      // B-064 (VEN-16-AC6, Round 10 batch 2): the 3.0 token shell has no bell, so the page no longer resolves the
      // notification entry for it. Put exactly those removed lines back first; the chain below then strips B-085 as before.
      const withoutB064 = (source: string) => source
        .replace('import { VendorNotificationCenterEntry } from "@/components/notification-center-entry";',
          'import { VendorNotificationCenterEntry, resolveVendorNotificationEntry } from "@/components/notification-center-entry";')
        .replace(`  const vendorCase = tokenBrand && job.vendorLink?.sharingApproved ? await loadVendorCase(token) : null;
`, `  const vendorCase = tokenBrand && job.vendorLink?.sharingApproved ? await loadVendorCase(token) : null;
  // Legacy VendorLinkDetails hides its notification child until sharing is approved.
  const notificationEntry = tokenBrand && (!job.vendorLink || job.vendorLink.sharingApproved)
    ? await resolveVendorNotificationEntry(token) : null;
`)
        .replace("    return <VendorTokenShell locale={prefs.locale} context={tokenBrand}\n      loginEntry={caseMatch}",
          "    return <VendorTokenShell locale={prefs.locale} context={tokenBrand} notificationHref={notificationEntry?.href ?? null}\n      loginEntry={caseMatch}")
        .replace("    return <VendorTokenShell locale={prefs.locale} context={tokenBrand}\n      loginEntry={matchEntry}",
          "    return <VendorTokenShell locale={prefs.locale} context={tokenBrand}\n      notificationHref={notificationEntry?.href ?? null}\n      loginEntry={matchEntry}");
      // B-095/B-118: approved v3-only visit reader/props in the already gated RV case.
      // Each exact addition must occur once. Preserve every other byte and all runtime OFF tests.
      const withoutB095 = (source: string) => {
        const exact = (text: string, before: string, after: string) => {
          assert.equal(text.split(before).length, 2, "exact reviewed B095 addition occurs once");
          return text.replace(before, after);
        };
        source = exact(source, 'import { loadVendorVisit } from "@/server/b095-vendor-visit";\n', "");
        source = exact(source, '  searchParams: Promise<{ error?: string; visit?: string }>;\n',
          '  searchParams: Promise<{ error?: string }>;\n');
        source = exact(source, `    const visitRead = vendorCase.state === "ready" && vendorCaseStage(vendorCase.value) === "open"
      ? await loadVendorVisit(token).then(value=>({value,failed:false})).catch(()=>({value:null,failed:true}))
      : {value:null,failed:false};
    const visit = visitRead.value;
`, "");
        return exact(source, ' relay={relay} visit={visit} visitUnavailable={visitRead.failed} visitSent={query.visit==="sent"} ',
          ' relay={relay} ');
      };
      // Spec-Change: B-119 B4 (MGT-152-AC4): the ready case view gains one prop, the read's optional proxy date.
      const withoutB119 = (source: string) => {
        const before = "      proxy={vendorCase.value.proxy} scheduledOn={vendorCase.value.scheduledOn}";
        assert.equal(source.split(before).length, 2, "exact reviewed B119 addition occurs once");
        return source.replace(before, "      scheduledOn={vendorCase.value.scheduledOn}");
      };
      // RM-REOPEN adds the reopened-case lead, reason and property-local date, plus the schedule fallback.
      // Restore the original stage checks and visit props before stripping the B-095 and relay additions.
      // Spec-Change: CoS 2026-12-10/11 RM-REOPEN (VEN-29 reopen lead on the vendor page)
      const withoutRmReopen = (source: string) => {
        const exact = (text: string, before: string, after: string) => {
          assert.equal(text.split(before).length, 2, `exact reviewed RM-REOPEN edit occurs once: ${before}`);
          return text.replace(before, after);
        };
        source = exact(source, `import { vendorTenantPhone } from "@/server/b098-vendor-phone";
import { loadVendorReopenFacts } from "@/server/b097-vendor-close";
import { estimateDay } from "@/lib/b066-estimate";
`, "");
        source = exact(source, '    const stage = vendorCase.state === "ready" ? vendorCaseStage(vendorCase.value) : "unavailable";\n', "");
        source = exact(source, '    const relay = vendorCase.state === "ready" && stage === "open"\n',
          '    const relay = vendorCase.state === "ready" && vendorCaseStage(vendorCase.value) === "open"\n');
        source = exact(source, '    const visitRead = stage === "open"\n',
          '    const visitRead = vendorCase.state === "ready" && vendorCaseStage(vendorCase.value) === "open"\n');
        source = exact(source, `    const reopenRead = (stage === "open" || stage === "accept") && !visitRead.failed
      && (!visit || visit.state === "none")
      ? await loadVendorReopenFacts(token).then(facts => ({
        value: facts ? { date: estimateDay(facts.date, facts.timezone), reason: facts.reason } : null, failed: false,
      })).catch(() => ({ value: null, failed: true }))
      : { value: null, failed: false };
    const reopened = reopenRead.value ?? undefined;
    // The existing time page also supports a phone-only turn when B095 is unavailable.
    const reopenCanSchedule = stage === "open" && !!reopened && (visit?.choice === "home" && visit.blocker === null ||
      !!await vendorTenantPhone(token).catch(() => null));
`, "");
        source = exact(source, '      company={vendorCase.value.company} stage={stage} presetDate={null}\n',
          '      company={vendorCase.value.company} stage={vendorCaseStage(vendorCase.value)} presetDate={null}\n');
        return exact(source, ' visitUnavailable={visitRead.failed || reopenRead.failed} reopened={reopened} reopenCanSchedule={reopenCanSchedule} ',
          ' visitUnavailable={visitRead.failed} ');
      };
      // VEN-01 / J5.2 (#558): the case heading drops the tenant's private title, the case view gets the
      // manager-approved shared description and the shell title is blank. Undo exactly those three edits first.
      const withoutVen01 = (source: string) => {
        // Each reviewed VEN-01 edit is a whole line that must occur exactly once; a moved or reverted edit fails here.
        const once = (text: string, before: string, after: string) => {
          assert.equal(text.split(before).length, 2, "exact reviewed VEN-01 edit occurs once");
          return text.replace(before, after);
        };
        // VEN-01 / J5.3 review: owner_wait also reads the visit for the 約定到場 row; its error stays open-only.
        source = once(source, `    // J5.3: owner_wait also reads the visit, only so the 約定到場 row keeps an agreed time; every
    // other visit use (lead, picker, primary, error banner) stays open-stage only.
    const visitRead = stage === "open" || stage === "owner_wait"
`, '    const visitRead = stage === "open"\n');
        source = once(source, ' visitUnavailable={(stage === "open" && visitRead.failed) || reopenRead.failed} ',
          ' visitUnavailable={visitRead.failed || reopenRead.failed} ');
        // VEN-01 / J5.3: dispatch details moved from the shell to the active case only.
        let out = once(source, 'import { ErrorBanner, statusKey } from "@/components/ui";\n', 'import { ErrorBanner } from "@/components/ui";\n');
        out = once(out, `      dispatch={job.vendorLink?.capability === "write" && (stage === "accept" || stage === "open" || stage === "owner_wait")
        ? { address: job.address, contactWindow: job.window, status: t(statusKey(tokenBrand.status)) } : undefined}
`, "");
        out = once(out, `    // VEN-01 / J5.2: the admitted link's description is the manager-approved work text.
    const heading = tokenBrand.property || t("i_vendor_page_title");
`, `    const heading = [tokenBrand.property, job.title].filter(Boolean).join("・") || t("i_vendor_page_title");
`);
        out = once(out, `    const caseView = vendorCase.state === "ready" ? <VendorCaseView locale={prefs.locale} token={token} heading={heading} sharedDescription={job.description}
`, `    const caseView = vendorCase.state === "ready" ? <VendorCaseView locale={prefs.locale} token={token} heading={heading}
`);
        out = once(out, `      loginEntry={caseMatch} title="" address="" window="" status=""
`, `      loginEntry={caseMatch} title={job.title} address={job.address} window={job.window} status=""
`);
        assert.equal(out.includes("sharedDescription"), false, "no other sharedDescription on the page");
        return out;
      };
      // PLT-55 PR 4 (通知 pages): both V-TOKEN shell returns gain one notificationHref to the token's
      // notification page. Remove exactly those two reviewed attributes first.
      const withoutPlt55Pr4 = (source: string) => {
        const attr = " notificationHref={`/v/${encodeURIComponent(token)}/notifications`}";
        assert.equal(source.split(attr).length, 3, "exact reviewed PLT-55 PR 4 attribute occurs twice");
        return source.split(attr).join("");
      };
      // Spec-Change: VEN-29-AC6 (CoS 2026-12-22): on the RV case one more token read, whether the reopened case waits for the
      // tenant's new answer; then the page has no way to a visit time. Undo exactly those four edits first.
      const withoutVisitWaits = (source: string) => {
        for (const [before, after] of [
          ['import { loadVendorVisit, vendorVisitWaits } from', 'import { loadVendorVisit } from'],
          [`      ? await Promise.all([stage === "open" && vendorVisitWaits(token),loadVendorVisit(token)])
        .then(([waits,value])=>({value,waits:waits&&value?.blocker!==null,failed:false})).catch(()=>({value:null,waits:false,failed:true}))
      : {value:null,waits:false,failed:false};
`, `      ? await loadVendorVisit(token).then(value=>({value,failed:false})).catch(()=>({value:null,failed:true}))
      : {value:null,failed:false};
`],
          [`    // After a reopen neither does anything until the tenant has chosen again (VEN-29-AC6).
    const reopenCanSchedule = stage === "open" && !!reopened && !visitRead.waits && (`,
            '    const reopenCanSchedule = stage === "open" && !!reopened && ('],
          [" visitWaits={visitRead.waits}", ""],
        ]) {
          assert.equal(source.split(before).length, 2, `exact reviewed VEN-29-AC6 edit occurs once: ${before}`);
          source = source.replace(before, after);
        }
        return source;
      };
      // Spec-Change: VEN-29-AC4a (CoS and Design 2026-12-23): how many photos go along, above the two buttons that finish the job, and
      // the sentence where the upload was once none can be added. Undo exactly those edits first.
      const withoutPhotoSentences = (source: string) => {
        for (const [before, after] of [
          [`    failed: t("i_repair_photo_failed"),
    over: t("i_vendor_photos_over"),
  };
  // VEN-29-AC4a: above each button that finishes the job, while photos wait to be sent with it.
  const photosGo = job.unsentPhotos
    ? <p data-testid="vendor-photos-go">{t(job.unsentPhotos === 1 ? "i_vendor_photo_goes" : "i_vendor_photos_go", { n: job.unsentPhotos })}</p> : null;
`, `    failed: t("i_repair_photo_failed"),
  };
`],
          [`    const upload = job!.photosOver !== undefined
      ? <p data-testid="vendor-photos-over">{t("i_vendor_photos_over", { company: job!.photosOver })}</p> : (
`, "    const upload = (\n"],
          ["            {photosGo}\n", ""],
          ["          {photosGo}\n", ""],
        ]) {
          assert.equal(source.split(before).length, 2, `exact reviewed VEN-29-AC4a edit occurs once: ${before}`);
          source = source.replace(before, after);
        }
        return source;
      };
      // Spec-Change: VEN-01 (2026-12-23): the loader always says whether staff shared the repair, so the layout for a link without
      // that answer is gone and no condition asks for it. The rest of the page's end is pinned; the earlier end stands in for it.
      const withoutUnsaidLink = (source: string) => {
        const end = (text: string, start: string) => {
          assert.equal(text.split(start).length, 2, `the page ends once: ${start}`);
          return text.slice(text.indexOf(start));
        };
        const last = end(source, "  return wrapTokenPage(\n    <VendorLinkDetails\n");
        assert.equal(createHash("sha256").update(last).digest("hex"), "603ece38cbcff7091bb05cb10ba56768c75fde5f063ed2e479495bf8b323e840");
        source = source.replace(last, () => end(execFileSync("git", ["show", `3cb0c1d3c:${file}`], { encoding: "utf8" }), "  if (job.vendorLink !== undefined) {\n"));
        for (const [before, after] of [
          ['  if (!job?.vendorLink || job.vendorLink.capability === "invalid") {', '  if (!job || job.vendorLink?.capability === "invalid") {'],
          ["await vendorTokenBrand(token, job.vendorLink.sharingApproved);", "await vendorTokenBrand(token, !job.vendorLink || job.vendorLink.sharingApproved);"],
          ["tokenBrand && job.vendorLink.sharingApproved ?", "tokenBrand && job.vendorLink?.sharingApproved ?"],
          ['dispatch={job.vendorLink.capability === "write"', 'dispatch={job.vendorLink?.capability === "write"'],
          ['  const vendorState = !job.vendorLink.sharingApproved || job.vendorLink.capability !== "write"\n',
            '  const vendorState = job.vendorLink && (!job.vendorLink.sharingApproved || job.vendorLink.capability !== "write")\n'],
          ["function renderReportControls() {", "function renderReportControls(enhanced = false) {"],
          ['{t("i_vlink_done")}', '{t(enhanced ? "i_vlink_done" : "i_vendor_done")}'],
          ['if (!job!.vendorLink!.sharingApproved || job!.vendorLink!.capability !== "write") return null;',
            'if (job!.vendorLink && (!job!.vendorLink.sharingApproved || job!.vendorLink.capability !== "write")) return null;'],
          ["const shared = job!.vendorLink!.sharingApproved;", "const shared = !job!.vendorLink || job!.vendorLink.sharingApproved;"],
          ['const writable = job!.vendorLink!.capability === "write";', 'const writable = !job!.vendorLink || job!.vendorLink.capability === "write";'],
        ]) {
          assert.equal(source.split(before).length, 2, `exact reviewed VEN-01 edit occurs once: ${before}`);
          source = source.replace(before, after);
        }
        return source;
      };
      // Spec-Change: VEN-33 (hub #799): the accepted case offers 「用 LINE 接收通知」 and shows its result. Each edit is undone exactly.
      // Spec-Change: MGT-218-AC9, after the report the page says to whom the cost was sent or that it is checked, also on a link that only reads.
      const withoutCostSent = (source: string) => {
        const exact = (text: string, before: string, after: string) => {
          assert.equal(text.split(before).length, 2, `exact reviewed MGT-218 edit occurs once: ${before}`);
          return text.replace(before, () => after);
        };
        for (const [from, to] of [
          ["import { vendorCostLine } from \"@/i18n/lanes/brand-v3-party-relay\";\n", ""],
          ["      estimates={vendorCase.value.estimates} report={vendorCaseReportReady(vendorCase.value)} relay={relay} cost={job.costSent} visit={visit} visitUnavailable={(stage === \"open\" && visitRead.failed) || reopenRead.failed} reopened={reopened} reopenCanSchedule={reopenCanSchedule} visitWaits={visitRead.waits} visitSent={query.visit===\"sent\"} lineDone={<VendorLineDone locale={prefs.locale} line={line} returned={lineReturned} />} line={lineSection} {...b066CaseProps(vendorCase.value)} /> : <VendorCaseView locale={prefs.locale} token={token} heading={heading}\n", "      estimates={vendorCase.value.estimates} report={vendorCaseReportReady(vendorCase.value)} relay={relay} visit={visit} visitUnavailable={(stage === \"open\" && visitRead.failed) || reopenRead.failed} reopened={reopened} reopenCanSchedule={reopenCanSchedule} visitWaits={visitRead.waits} visitSent={query.visit===\"sent\"} lineDone={<VendorLineDone locale={prefs.locale} line={line} returned={lineReturned} />} line={lineSection} {...b066CaseProps(vendorCase.value)} /> : <VendorCaseView locale={prefs.locale} token={token} heading={heading}\n"],
          ["  const costLine = job.costSent\n    ? <p data-testid=\"vendor-sent\" data-v2-status={v2 ? \"sent\" : undefined}>{vendorCostLine(prefs.locale, job.costSent)}</p> : null;\n", ""],
          ["        {job!.reported ? costLine : (\n", "        {job!.reported ? (\n          <p data-testid=\"vendor-sent\" data-v2-status={v2 ? \"sent\" : undefined}>{t(\"i_vendor_sent\")}</p>\n        ) : (\n"],
          ["      status={job!.costSent?.checked && statusKey ? t(statusKey) : reported ? t(\"i_vendor_reported_awaiting_company\")\n", "      status={reported ? t(\"i_vendor_reported_awaiting_company\")\n"],
          ["      {job.vendorLink.capability !== \"write\" ? costLine : null}\n", ""],
        ]) source = exact(source, from, to);
        return source;
      };
      const withoutVen33 = (source: string) => {
        const exact = (text: string, before: string, after: string) => {
          assert.equal(text.split(before).length, 2, `exact reviewed VEN-33 edit occurs once: ${before}`);
          return text.replace(before, after);
        };
        source = exact(source, `import { vendorJobLine } from "@/server/line/vendor-connect";
import { VendorLineDone, VendorLineSection } from "@/components/v3/vendor/line-connect";
import { vendorLineReturn } from "@/lib/vendor-line-return";
import { cookieName, SESSION_COOKIE } from "@/lib/cookie-names";
import { cookies } from "next/headers";
`, "");
        source = exact(source, "visit?: string; line?: string }>;", "visit?: string }>;");
        source = exact(source, `    // VEN-33: read only where it can show. A connected vendor finds 「通知設定」 on a new job as well.
    const showLine = await vendorLineEntryEnabled(token, true);
    const lineReturned = vendorLineReturn(query.line);
    const line = stage === "accept" || stage === "open" || stage === "owner_wait"
      ? await vendorJobLine(token, (await cookies()).get(cookieName(SESSION_COOKIE))?.value, lineReturned === "connected") : { state: "none" as const };
    const lineSection = <VendorLineSection locale={prefs.locale} token={token} company={tokenBrand.company} line={line} offer={showLine}
      accepted={stage === "open" || stage === "owner_wait"} returned={lineReturned} failed={t("i_vendor_line_failed")} />;
`, "");
        source = exact(source, ' lineDone={<VendorLineDone locale={prefs.locale} line={line} returned={lineReturned} />} line={lineSection}', "");
        return exact(source, "    const caseMatch = showLine ?", "    const caseMatch = await vendorLineEntryEnabled(token, true) ?");
      };
      // Spec-Change: MGT-206-AC6 (Design 2026-12-23): on the RV case one more token read, whether this vendor's own report closed the
      // repair; then the page says so. Undo exactly those three edits first.
      const withoutClosedByReport = (source: string) => {
        for (const [before, after] of [
          ["import { loadVendorDone, loadVendorReopenFacts } from", "import { loadVendorReopenFacts } from"],
          [`    // MGT-206-AC6: closed by this vendor's own report, not by the company. Without an answer the page says neither.
    const closedByReport = stage === "closed" && (await loadVendorDone(token).catch(() => null))?.closedByThisJob === true;
`, ""],
          [" closedByReport={closedByReport}", ""],
        ]) {
          assert.equal(source.split(before).length, 2, `exact reviewed MGT-206-AC6 edit occurs once: ${before}`);
          source = source.replace(before, after);
        }
        return source;
      };
      // Spec-Change: MGT-184-AC2 (CoS 2026-12-24): the case view gets the photos staff ticked, from the same admitted job.
      const withoutSharedPhotos = (source: string) => {
        const added = " sharedPhotos={job.issuePhotos}\n";
        assert.equal(source.split(added).length, 2, "exact reviewed MGT-184-AC2 edit occurs once");
        return source.replace(added, "\n");
      };
      const withoutReviewedAdditions = (source: string) => withoutB064(withoutB095(withoutB119(withoutRmReopen(withoutVen01(withoutPlt55Pr4(withoutVisitWaits(withoutUnsaidLink(withoutPhotoSentences(withoutVen33(withoutCostSent(withoutClosedByReport(withoutSharedPhotos(withoutBrandV4HostEdits("src/app/v/[token]/page.tsx", source))))))))))))))
        // B-066 (VEN-19-AC1, AC8, AC10, AC11): one import and one prop spread from the same case read.
        .replace('import { b066CaseProps } from "@/server/b066-estimate-versions";\n', "")
        .replace(' {...b066CaseProps(vendorCase.value)} /> :', ' /> :')
        // PLT-52-AC9/AC10 (GS-62, GS-63): the ON-only relay read and prop.
        .replace('import { loadVendorCaseRelay, relayForPage } from "@/server/b3-vendor-case-relay";\n', "")
        .replace(`    // PLT-52-AC9/AC10: relay only for an open case, read again with the turn in one snapshot (null draws none).
    const relay = vendorCase.state === "ready" && vendorCaseStage(vendorCase.value) === "open"
      ? relayForPage(await loadVendorCaseRelay(token), vendorCaseReportReady(vendorCase.value)) : null;
`, "")
        .replace(' report={vendorCaseReportReady(vendorCase.value)} relay={relay} /> :', ' report={vendorCaseReportReady(vendorCase.value)} /> :')
        .replace('import { loadVendorCase, vendorCaseReportReady, vendorCaseStage } from "@/server/b105-vendor-case";\n',
          'import { loadVendorCase, vendorCaseStage } from "@/server/b105-vendor-case";\n')
        .replace('estimates={vendorCase.value.estimates} report={vendorCaseReportReady(vendorCase.value)} /> :',
          'estimates={vendorCase.value.estimates} /> :')
        .replace('import { loadVendorCase, vendorCaseStage } from "@/server/b105-vendor-case";\n', "")
        .replace('import { VendorCaseView } from "@/components/v3/vendor/vendor-case";\n', "")
        .replace(`  // B-105: the RV case replaces the V-TOKEN job content only when vendor_job_v3 admits this shared link.
  const vendorCase = tokenBrand && job.vendorLink?.sharingApproved ? await loadVendorCase(token) : null;
`, "")
        .replace(`  if (tokenBrand && vendorCase) {
    const heading = [tokenBrand.property, job.title].filter(Boolean).join("・") || t("i_vendor_page_title");
    const caseView = vendorCase.state === "ready" ? <VendorCaseView locale={prefs.locale} token={token} heading={heading}
      company={vendorCase.value.company} stage={vendorCaseStage(vendorCase.value)} presetDate={null}
      scheduledOn={vendorCase.value.scheduledOn} ownerWaitVersion={vendorCase.value.ownerWaitVersion}
      estimates={vendorCase.value.estimates} /> : <VendorCaseView locale={prefs.locale} token={token} heading={heading}
      company="" stage="unavailable" presetDate={null} scheduledOn={null} ownerWaitVersion={null} estimates={false} />;
    const caseMatch = await vendorLineEntryEnabled(token, true) ? <VendorLineMatchEntry token={token} /> : null;
    return <VendorTokenShell locale={prefs.locale} context={tokenBrand} notificationHref={notificationEntry?.href ?? null}
      loginEntry={caseMatch} title={job.title} address={job.address} window={job.window} status=""
      reported={false} canReport={false} caseView={caseView}>{null}</VendorTokenShell>;
  }
`, "")
        .replace('import { VendorLineMatchEntry } from "@/components/v3/vendor/line-match-entry";\n', "")
        .replace('  const matchEntry = tokenBrand && await vendorLineEntryEnabled(token, true) ? <VendorLineMatchEntry token={token} /> : null;\n', "")
        .replace(/\n +loginEntry=\{matchEntry\}/, "")
        .replace('import type { ReactNode } from "react";\n', "")
        .replace('import { VendorTokenShell } from "@/components/v3/vendor/token-shell";\n', "")
        .replace('import { vendorTokenBrand } from "@/server/vendor-token-brand";\n', "")
        .replace('import { VendorNotificationCenterEntry, resolveVendorNotificationEntry } from "@/components/notification-center-entry";\n',
          'import { VendorNotificationCenterEntry } from "@/components/notification-center-entry";\n')
        .replace('import { vendorLinkCopy } from "@/i18n/lanes/vendor-link";\n', "")
        .replace(`  const tokenBrand = await vendorTokenBrand(token, !job.vendorLink || job.vendorLink.sharingApproved);
  // Legacy VendorLinkDetails hides its notification child until sharing is approved.
  const notificationEntry = tokenBrand && (!job.vendorLink || job.vendorLink.sharingApproved)
    ? await resolveVendorNotificationEntry(token) : null;
`, "")
        .replace('  const showLine = !tokenBrand && await vendorLineEntryEnabled(token);\n',
          '  const showLine = await vendorLineEntryEnabled(token);\n')
        .replace(`  function wrapTokenPage(content: ReactNode) {
    if (!tokenBrand) return content;
    const reported = job!.reported || vendorState?.currentEvent === "vendor_completion_submitted";
    const shared = !job!.vendorLink || job!.vendorLink.sharingApproved;
    const writable = !job!.vendorLink || job!.vendorLink.capability === "write";
    const statusKey = {
      open: "i_st_open", triaged: "i_st_triaged", assigned: "i_st_assigned", in_progress: "i_st_progress",
      on_hold: "i_st_hold", resolved: "i_st_resolved", closed: "i_st_closed", cancelled: "i_st_cancelled",
    }[tokenBrand.status];
    return <VendorTokenShell locale={prefs.locale} context={tokenBrand}
      notificationHref={notificationEntry?.href ?? null}
      title={job!.title} address={job!.address} window={job!.window}
      status={reported ? t("i_vendor_reported_awaiting_company")
        : !shared ? vendorLinkCopy(prefs.locale).waiting : !writable ? t("i_vlink_read_only")
        : vendorState?.locked ? t("i_vendor_pending_owner_approval")  : statusKey ? t(statusKey) : t("i_vlink_status")}
      reported={reported} canReport={shared && writable && !vendorState?.locked && !reported}>
      {content}
    </VendorTokenShell>;
  }
`, "")
        .replace('    return wrapTokenPage(\n      <VendorLinkDetails\n', '    return (\n      <VendorLinkDetails\n')
        .replace('  return wrapTokenPage(\n    <div className="card pad"', '  return (\n    <div className="card pad"')
        .replaceAll('{tokenBrand ? null : lineEntry ? <><VendorNotificationCenterEntry token={token} locale={prefs.locale} />{lineEntry}</>',
          '{lineEntry ? <><VendorNotificationCenterEntry token={token} locale={prefs.locale} />{lineEntry}</>')
        .replace('import { vendorLineEntryEnabled } from "@/server/line/vendor-entry";\n', "")
        .replace('import { VendorLineEntry } from "./vendor-line-entry";\n', "")
        .replace(`  // B-035: only while every strict vendor LINE gate is ON. OFF keeps the original child slot, so even useId output is unchanged.
  const showLine = await vendorLineEntryEnabled(token);
  const lineEntry = showLine
    ? <VendorLineEntry token={token} copy={{ label: t("i_vendor_line_continue"), hint: t("i_vendor_line_hint"), failed: t("i_vendor_line_failed") }} />
    : null;
`, "")
        .replace(/\{lineEntry \? <><VendorNotificationCenterEntry token=\{token\} locale=\{prefs\.locale\} \/>\{lineEntry\}<\/>\n\s*: (<VendorNotificationCenterEntry token=\{token\} locale=\{prefs\.locale\} \/>)\}/g, "$1");
      assert.equal(withoutReviewedAdditions(readFileSync(file, "utf8")), execFileSync("git", ["show", `4c3f3f7:${file}`], { encoding: "utf8" }));
      await on();
    });
    await t.test("manager page estimate OFF retains baseline query count and transactions", async () => {
      for (const [global, org] of [
        [{ enabled: false, allowed_org_ids: [ORG_ID] }, true],
        [{ enabled: true, allowed_org_ids: [ORG_ID] }, false],
        [{ enabled: "true", allowed_org_ids: [ORG_ID] }, true],
        [{ enabled: true, allowed_org_ids: [ORG2_ID] }, true],
      ] as [unknown, unknown][]) {
        await setting(global, org);
        const pageData = async () => {
          await ticketDetail(admin, job.ticketId);
          await loadVendorDispatch(admin, job.ticketId, origin);
        };
        // The pre-slice manager page: detail, dispatch, then B-013 panel.
        const baseline = await trace(async () => {
          await pageData();
          if (await repairApprovalsEnabled(admin.orgId)) await managerApprovalView(admin, { ticketId: job.ticketId });
        });
        const current = await trace(async () => {
          await pageData();
          await renderEstimateChildren(await ApprovalPanel({ session: admin, ticketId: job.ticketId }));
        });
        assert.equal(current.length, baseline.length, "OFF must add zero client queries");
        t.diagnostic(`Manager OFF queries: baseline=${baseline.length}, current=${current.length}`);
        const withoutPolicy = (sql: string[]) => sql.filter(q => !q.includes("AS enabled"));
        assert.deepEqual(withoutPolicy(current), withoutPolicy(baseline), "all other SQL and transaction boundaries stay identical");
        assert.equal(current.filter(q => q.includes("AS enabled")).length, 1);
        assert.ok(!current.some(q => q.includes("b026_manager_estimates")));
      }
      await on();
      const enabled = await trace(async () => {
        await renderEstimateChildren(await ApprovalPanel({ session: admin, ticketId: job.ticketId }));
      });
      assert.equal(enabled.filter(q => q.includes("b026_manager_estimates")).length, 1, "ON control reaches the estimate reader");
      const page = readFileSync("src/app/m/tickets/[id]/page.tsx", "utf8");
      assert.ok(page.includes("<ApprovalPanel"));
      assert.ok(!page.includes("<VendorEstimatePanel"), "page must not mount an ungated second reader");
    });
    await t.test("concurrent platform/org disable during property contention rejects with zero writes", async () => {
      const blocked = await issue();
      for (const control of ["vendor_estimates", "repair_approvals", "org:vendor_estimates", "org:repair_approvals", "org:vendor_dispatch"]) {
        const blocker = new Client({ connectionString: process.env.DATABASE_URL }); await blocker.connect();
        let pending: ReturnType<typeof submitVendorEstimate> | undefined;
        try {
          await blocker.query("BEGIN");
          await blocker.query("SELECT p.id FROM properties p JOIN maintenance_tickets t ON t.property_id=p.id WHERE t.id=$1 FOR UPDATE OF p", [blocked.ticketId]);
          pending = submitVendorEstimate(blocked.token, blocked.input);
          await waitForLock(blocker, "b026_submit_vendor_estimate", true);
          // Every failed attempt releases flags and ticket, not just the last lock.
          await blocker.query("SELECT id FROM maintenance_tickets WHERE id=$1 FOR UPDATE NOWAIT", [blocked.ticketId]);
          if (control.startsWith("org:")) {
            await blocker.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE NOWAIT", [ORG_ID]);
            await blocker.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,false) WHERE id=$1", [ORG_ID, control.slice(4)]);
          } else {
            await blocker.query("SELECT key FROM platform_settings WHERE key=$1 FOR UPDATE NOWAIT", [control]);
            await blocker.query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key=$1", [control]);
          }
          // Include only the disabling transaction's own audit; the submission must add nothing.
          const before = await snapshot(blocker);
          await blocker.query("COMMIT");
          assert.deepEqual(await pending, { status: "rejected_disabled" });
          assert.deepEqual(await snapshot(), before);
        } finally {
          await blocker.query("ROLLBACK"); await blocker.end(); if (pending) await pending.catch(() => undefined);
          await on();
          await withClient(async client => {
            await client.query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','true') WHERE key='repair_approvals'");
            await client.query("UPDATE organizations SET feature_flags=feature_flags||'{\"repair_approvals\":true,\"vendor_dispatch\":true}' WHERE id=$1", [ORG_ID]);
          });
        }
      }
    });
    await t.test("successful admission holds both platform flags and organization through commit", async () => {
      const job = await issue();
      let head: string | null = null;
      for (const control of ["vendor_estimates", "repair_approvals", "organization"]) {
        const writer = new Client({ connectionString: process.env.DATABASE_URL });
        const disabler = new Client({ connectionString: process.env.DATABASE_URL });
        await writer.connect(); await disabler.connect();
        let pending: Promise<unknown> | undefined;
        try {
          await writer.query("BEGIN"); await disabler.query("BEGIN");
          const submitted: QueryResult<{ result: { status: string; version_id: string } }> = await writer.query(`SELECT app.b026_submit_vendor_estimate(
            $1::text,$2::uuid,$3::uuid,1::bigint,$4::text,$5::smallint,'Work','[]'::jsonb) result`,
          [hashVendorToken(job.token), randomUUID(), head, job.input.currency, job.input.minorUnit]);
          assert.equal(submitted.rows[0].result.status, "recorded");
          head = submitted.rows[0].result.version_id;
          if (control === "organization") {
            pending = disabler.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('vendor_estimates',false) WHERE id=$1", [ORG_ID]);
          } else {
            pending = disabler.query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key=$1", [control]);
          }
          await waitForLock(writer, control === "organization" ? "UPDATE organizations" : "UPDATE platform_settings");
          await writer.query("COMMIT");
          await pending;
        } finally {
          await writer.query("ROLLBACK");
          if (pending) await pending.catch(() => undefined);
          await disabler.query("ROLLBACK"); await writer.end(); await disabler.end();
        }
      }
    });
    await t.test("appointment job-first interleaves with estimate without deadlock", async () => {
      const concurrent = await issue();
      const first = await submitVendorEstimate(concurrent.token, { ...concurrent.input, amountMinor: BigInt(1) });
      const appointment = new Client({ connectionString: process.env.DATABASE_URL }); await appointment.connect();
      let pending: ReturnType<typeof submitVendorEstimate> | undefined;
      try {
        await appointment.query("BEGIN");
        await appointment.query("SET LOCAL statement_timeout='8s'");
        // Exact first lock in legacy b013_record_vendor_appointment.
        await appointment.query("SELECT id FROM repair_vendor_jobs WHERE id=$1 FOR SHARE", [concurrent.jobId]);
        pending = submitVendorEstimate(concurrent.token, { ...concurrent.input, requestId: randomUUID(),
          expectedHeadId: String(first.version_id), amountMinor: BigInt(2) });
        await waitForLock(appointment, "b026_submit_vendor_estimate", true);
        // The estimate acquired ticket before failing on job; NOWAIT retry must release ticket.
        await appointment.query("SELECT id FROM maintenance_tickets WHERE id=$1 FOR UPDATE NOWAIT", [concurrent.ticketId]);
        const result = await appointment.query(`SELECT app.b013_record_vendor_appointment(
          $1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,'vendor_proposed',
          '2026-11-08T09:00:00Z','2026-11-08T10:00:00Z',NULL,NULL,NULL,$6::bytea) result`,
        [ORG_ID, concurrent.jobId, hashVendorToken(concurrent.token), randomUUID(), first.version_id, Buffer.alloc(32, 1)]);
        assert.equal(result.rows[0].result.status, "recorded");
        await appointment.query("COMMIT");
        assert.equal((await pending).status, "recorded", "both real gateways finish; no 40P01");
      } finally {
        await appointment.query("ROLLBACK"); await appointment.end(); if (pending) await pending.catch(() => undefined);
      }
    });
    let first = "";
    await t.test("above threshold starts B-013 pending approval; scheduling/completion blocked until owner approves", async () => {
      const response = await http(job);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.state, "pending_approval"); first = result.version_id;
      const before = await snapshot();
      for (const eventKind of ["vendor_proposed", "vendor_completion_submitted"]) {
        if (eventKind === "vendor_proposed") await assert.rejects(recordVendorAppointment({ token: job.token, enhanced: false }, {
          orgId: ORG_ID, requestId: randomUUID(), versionId: first, vendorJobId: job.jobId, eventKind,
          proposedStart: "2026-11-08T09:00:00Z", proposedEnd: "2026-11-08T10:00:00Z",
        }));
        else {
          const r = await recordVendorAppointment({ token: job.token, enhanced: false }, {
            orgId: ORG_ID, requestId: randomUUID(), versionId: first, vendorJobId: job.jobId, eventKind, reason: "No photo",
          });
          assert.equal(r.status, "rejected_conflict");
        }
      }
      // Completion's existing B-013 ledger records its rejected command; domain stays unchanged.
      const after = await snapshot(); delete before["app.b013_repair_commands"]; delete after["app.b013_repair_commands"];
      assert.deepEqual(after, before);
      await assert.rejects(withClient(client => client.query("UPDATE maintenance_tickets SET scheduled_on='2026-11-08' WHERE id=$1", [job.ticketId])));
      await assert.rejects(withClient(client => client.query("UPDATE repair_vendor_jobs SET reported_at=clock_timestamp() WHERE id=$1", [job.jobId])));
      // QA r2: starting work (status -> in_progress, dates unchanged) is blocked too.
      await assert.rejects(withClient(client => client.query("UPDATE maintenance_tickets SET status='in_progress' WHERE id=$1 AND status::text<>'in_progress'", [job.ticketId])),
        (error: unknown) => (error as { code?: string }).code === "40001");
      const ownerId = await withClient(async client => (await client.query("SELECT designated_principal_id FROM app.b013_estimate_versions WHERE id=$1", [first])).rows[0].designated_principal_id);
      const owner = { ...admin, userId: ownerId, sessionId: randomUUID(), kind: "owner" as const, role: null };
      await withClient(client => client.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [owner.sessionId, owner.userId, randomUUID()]));
      assert.equal((await decideEstimate(owner, { versionId: first, requestId: randomUUID(), decision: "approved" })).status, "recorded");
      assert.equal((await recordVendorAppointment({ token: job.token, enhanced: false }, { orgId: ORG_ID, requestId: randomUUID(),
        versionId: first, vendorJobId: job.jobId, eventKind: "vendor_proposed", proposedStart: "2026-11-08T09:00:00Z", proposedEnd: "2026-11-08T10:00:00Z" })).status, "recorded");
      // After approval the same staff transition succeeds (rolled back to keep later fixtures intact).
      await withClient(async client => {
        await client.query("BEGIN");
        try {
          const started = await client.query("UPDATE maintenance_tickets SET status='in_progress' WHERE id=$1 AND status::text<>'in_progress'", [job.ticketId]);
          assert.equal(started.rowCount, 1);
        } finally { await client.query("ROLLBACK"); }
      });
    });
    await t.test("append revisions, exact replay, payload conflict, below/equal threshold and current document comparison", async () => {
      const photo = await attachment(job);
      const input = { ...job.input, requestId: randomUUID(), expectedHeadId: first, amountMinor: BigInt(500000), evidence: [photo] };
      const result = await submitVendorEstimate(job.token, input);
      assert.equal(result.state, "policy_qualified");
      const before = await snapshot();
      assert.deepEqual(await submitVendorEstimate(job.token, input), result);
      assert.equal((await submitVendorEstimate(job.token, { ...input, workScope: "Changed" })).status, "rejected_conflict");
      assert.equal((await http(job, { ...input, amountMinor: BigInt(1) })).status, 409);
      assert.deepEqual(await snapshot(), before);
      await setting({ enabled: false, allowed_org_ids: [ORG_ID] });
      const disabled = await snapshot();
      assert.deepEqual(await submitVendorEstimate(job.token, input), { status: "rejected_disabled" });
      assert.deepEqual(await snapshot(), disabled);
      await on();
      const lower = await submitVendorEstimate(job.token, { ...input, requestId: randomUUID(), expectedHeadId: String(result.version_id), amountMinor: BigInt(1) });
      assert.equal(lower.requires_owner_decision, false);
      const rows = await managerVendorEstimates(admin, job.ticketId);
      assert.equal(rows.length, 3); assert.equal(rows[0].amountMinor, "1"); assert.deepEqual(rows[0].photos, [photo]);
      assert.equal(rows[2].amountMinor, "500001"); assert.equal(rows[2].isCurrent, false);
      assert.deepEqual((await vendorEstimateContext(job.token))?.photos, [photo]);
      const audit = await withClient(async client => (await client.query("SELECT new_row FROM audit_log WHERE row_id=$1 AND event_type='vendor_estimate_comparison' ORDER BY occurred_at DESC LIMIT 1", [job.ticketId])).rows);
      // Reader audit never contains vendor text or attachment/storage/token details.
      assert.equal(audit.length, 1);
      assert.ok(!JSON.stringify(audit).includes("Replace valve"));
      assert.deepEqual(Object.keys(audit[0].new_row), ["version_ids"]);
      await withClient(async client => {
        await assert.rejects(client.query("UPDATE app.b013_estimate_versions SET amount_minor=0 WHERE id=$1", [first]));
        await assert.rejects(client.query("DELETE FROM app.b026_vendor_estimates WHERE version_id=$1", [first]));
      });
    });
    await t.test("token lifecycle, foreign photos/org and non-member manager denial; private tables inaccessible", async () => {
      const other = await issue(); const photo = await attachment(other);
      const head = (await vendorEstimateContext(job.token))!.headId;
      const input = { ...job.input, requestId: randomUUID(), expectedHeadId: head, evidence: [photo] };
      // A valid different job token cannot revise this job's head or replay its request.
      const versionsBefore = await withClient(client => client.query("SELECT row_to_json(v) row FROM app.b013_estimate_versions v ORDER BY id"));
      assert.equal((await submitVendorEstimate(other.token, { ...other.input, expectedHeadId: head })).status, "rejected_conflict");
      assert.deepEqual((await withClient(client => client.query("SELECT row_to_json(v) row FROM app.b013_estimate_versions v ORDER BY id"))).rows, versionsBefore.rows);
      let before = await snapshot();
      await assert.rejects(submitVendorEstimate(job.token, input));
      await assert.rejects(submitVendorEstimate("x".repeat(48), input));
      await assert.rejects(managerVendorEstimates(foreign, job.ticketId));
      await assert.rejects(managerVendorEstimates({ ...admin, orgId: ORG2_ID, liveOrgId: ORG2_ID }, job.ticketId));
      await assert.rejects(managerVendorEstimates(tenant, job.ticketId));
      assert.deepEqual(await snapshot(), before);
      await withClient(client => client.query("UPDATE repair_vendor_jobs SET revoked_at=clock_timestamp() WHERE id=$1", [other.jobId]));
      before = await snapshot(); await assert.rejects(submitVendorEstimate(other.token, other.input)); assert.deepEqual(await snapshot(), before);
      await withClient(async client => {
        await client.query("SET ROLE service_role");
        await assert.rejects(client.query("SELECT * FROM app.b026_vendor_estimates"));
        await client.query("RESET ROLE");
        for (const role of ["anon", "authenticated"]) {
          await client.query(`SET ROLE ${role}`);
          await assert.rejects(client.query("SELECT app.b026_vendor_estimate_context($1)", [hashVendorToken(job.token)]));
          await client.query("RESET ROLE");
        }
      });
    });
    await t.test("bigint roundtrip above Number.MAX_SAFE_INTEGER and missing/dependency OFF gates", async () => {
      const large = await issue();
      const result = await submitVendorEstimate(large.token, { ...large.input, amountMinor: BigInt("9007199254740993") });
      assert.equal(result.status, "recorded");
      assert.equal((await managerVendorEstimates(admin, large.ticketId))[0].amountMinor, "9007199254740993");
      for (const flag of ["repair_approvals", "vendor_dispatch", "vendor_estimates"]) {
        // Legacy vendor_dispatch deliberately falls back to the plan when absent.
        // Exercise its explicit OFF value; the new estimate/approval gates require a present true value.
        await withClient(client => client.query("UPDATE organizations SET feature_flags=CASE WHEN $2::text='vendor_dispatch' THEN feature_flags||jsonb_build_object($2::text,false) ELSE feature_flags-$2::text END WHERE id=$1", [ORG_ID, flag]));
        const before = await snapshot();
        assert.deepEqual(await submitVendorEstimate(large.token, large.input), { status: "rejected_disabled" });
        assert.deepEqual(await snapshot(), before);
        await withClient(client => client.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, flag]));
      }
      await withClient(client => client.query("DELETE FROM platform_settings WHERE key='vendor_estimates'"));
      const before = await snapshot();
      assert.deepEqual(await submitVendorEstimate(large.token, large.input), { status: "rejected_disabled" });
      assert.deepEqual(await snapshot(), before);
      await withClient(client => client.query("INSERT INTO platform_settings(key,value) VALUES('vendor_estimates',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))", [ORG_ID]));
    });
    await t.test("closed/cancelled jobs reject submission and replay without writes", async () => {
      for (const status of ["closed", "cancelled"]) {
        const closed = await issue();
        const input = { ...closed.input, amountMinor: BigInt(1) };
        assert.equal((await submitVendorEstimate(closed.token, input)).status, "recorded");
        await withClient(client => client.query("UPDATE maintenance_tickets SET status=$2 WHERE id=$1", [closed.ticketId, status]));
        const before = await snapshot();
        assert.equal((await http(closed, input)).status, 403);
        await assert.rejects(submitVendorEstimate(closed.token, { ...input, requestId: randomUUID() }));
        await assert.rejects(vendorEstimateContext(closed.token));
        assert.deepEqual(await snapshot(), before);
      }
    });
    await t.test("concurrent same request replays once; competing revisions serialize; request lock precedes ticket/jobs", async () => {
      const concurrent = await issue();
      const blocker = new Client({ connectionString: process.env.DATABASE_URL }); await blocker.connect();
      let pending: ReturnType<typeof submitVendorEstimate> | undefined;
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('b013/approval/request/' || $1::text || '/' || $2::text,0))", [concurrent.jobId, concurrent.input.requestId]);
        pending = submitVendorEstimate(concurrent.token, concurrent.input);
        await waitForLock(blocker, "b026_submit_vendor_estimate");
        await blocker.query("SELECT id FROM maintenance_tickets WHERE id=$1 FOR UPDATE NOWAIT", [concurrent.ticketId]);
        await blocker.query("SELECT id FROM repair_vendor_jobs WHERE ticket_id=$1 FOR UPDATE NOWAIT", [concurrent.ticketId]);
        const replay = submitVendorEstimate(concurrent.token, concurrent.input);
        await blocker.query("COMMIT");
        const [a, b] = await Promise.all([pending, replay]); assert.deepEqual(a, b); assert.equal(a.status, "recorded");
        const results = await Promise.all([1, 2].map(n => submitVendorEstimate(concurrent.token, {
          ...concurrent.input, requestId: randomUUID(), expectedHeadId: String(a.version_id), amountMinor: BigInt(n),
        })));
        assert.deepEqual(results.map(r => r.status).sort(), ["recorded", "rejected_conflict"]);
        const versions = await withClient(client => client.query("SELECT count(*)::int n FROM app.b013_estimate_versions WHERE ticket_id=$1", [concurrent.ticketId]));
        assert.equal(versions.rows[0].n, 2);
      } finally {
        await blocker.query("ROLLBACK"); await blocker.end(); if (pending) await pending.catch(() => undefined);
      }
    });
    await t.test("closure while waiting for ticket lock denies without writes", async () => {
      const closing = await issue();
      const blocker = new Client({ connectionString: process.env.DATABASE_URL }); await blocker.connect();
      let pending: Promise<unknown> | undefined;
      try {
        await blocker.query("BEGIN");
        await blocker.query("UPDATE maintenance_tickets SET status='closed' WHERE id=$1", [closing.ticketId]);
        pending = assert.rejects(submitVendorEstimate(closing.token, closing.input));
        await waitForLock(blocker, "b026_submit_vendor_estimate", true);
        await blocker.query("COMMIT");
        const before = await snapshot(); await pending; assert.deepEqual(await snapshot(), before);
      } finally { await blocker.query("ROLLBACK"); await blocker.end(); if (pending) await pending; }
    });
  } finally { await clone.cleanup(); }
});
