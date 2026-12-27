import { PaymentRecords } from "@/components/v3/owner/payment-records";
import { ownerPaymentRecords } from "@/server/b062-owner-payments";
import { ownerPaymentsEnabled, isOwnerPaymentPersona } from "@/server/b062-owner-payment-context";
import { ownerPendingPaymentsAction } from "@/server/b062-owner-payment-actions";
import { Suspense } from "react";
import { OwnerSigningHome3 } from "@/components/esign-signer-v3-route";
import { OwnerHomeV3 } from "@/components/v3/owner/home";
import { OwnerUnitsView, shownNext } from "@/components/v3/owner/units";
import { OwnerHomeV4 } from "@/components/v4/owner-home";
import { OwnerReportRowV4, OwnerUnitsV4 } from "@/components/v4/owner-units";
import { pageBrandV4 } from "@/server/brand-v4";
import { OwnerSettlementCard } from "@/components/v3/topup/entry";
import { OWNER_OVERVIEW_HREF, OwnerSummaryLoading, ownerOverviewLandingHref } from "@/components/v3/owner/overview";
import { OwnerSummaryRow } from "@/components/v3/o/overview/page";
import { ownerHomeV1EnabledForOrg } from "@/server/b062-owner-overview";
import { ownerLanding } from "@/components/v3/notifications/owner-landing";
import { ownerUnits } from "@/server/b092-owner-units";
import { ownerHomeEstimates } from "@/server/owner-home-v3";
import { ownerRenewalHome, maskOwnerRenewalTenants, type OwnerRenewalHome } from "@/server/b094-owner-renewal";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { NotificationCenterEntry } from "@/components/notification-center-entry";
import { requireCurrentConsent } from "@/server/consent-gate";
import { makeT } from "@/i18n";
import { ownerPrivacy } from "@/server/auth";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { moneyLabel } from "@/server/format";
import { ownerHome } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { LineJoinNotice } from "@/components/line-join-notice";
import { joinedNoticeCookieName } from "@/lib/cookie-names";

export const dynamic = "force-dynamic";

export default async function OwnerHomePage({ searchParams }: { searchParams: Promise<{ estimate?: string | string[]; [key: string]: string | string[] | undefined }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await guardEffectiveSession(await getSession(), null);
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const legacyData = await Promise.all([ownerHome(session), ownerPrivacy(session.orgId)]).catch(error => {
    if (!v3) throw error;
    return null;
  });
  if (!legacyData) return <OwnerHomeV3 name={session.name} locale={session.locale} state={{ status: "error" }} />;
  const [rows, privacy] = legacyData;
  const legacy = (
    <div data-v2-page={v2 ? "o-home" : undefined}>
      <h2>{t("i_hello", { name: session.name })}</h2>
      <NotificationCenterEntry session={session} />
      <p className="small" data-testid="managed-by">{t("i_managed_by", { firm: privacy.name, brand: t("i_brand") })}</p>
      <table className="t">
        <tbody>
          {rows.map((row) => (
            <tr key={row.lease_id}>
              <td>
                <b data-testid="tenant-name">{privacy.showName ? displaySampleName(row.tenant_name) : t("i_tenant_hidden")}</b>
                <div className="small muted">
                  {displaySampleName([row.property_name, row.unit_label, row.room_label].filter(Boolean).join(" "))}
                </div>
              </td>
              <td className="num" data-v2-negative={v2 && Number(row.rent) < 0 ? "true" : undefined}>{moneyLabel(Number(row.rent), row.currency, session.locale)}</td>
              <td
                data-testid="tenant-phone"
                data-visible={privacy.showPhone && row.phone_visible ? "true" : "false"}
              >
                {privacy.showPhone && row.phone_visible && row.tenant_phone ? row.tenant_phone : t("i_phone_hidden")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  if (!v3) return legacy;
  const [state, renewal] = await Promise.all([
    ownerHomeEstimates(session),
    ownerRenewalHome(session).then(result => maskOwnerRenewalTenants(result, privacy.showName, displaySampleName))
      .catch((): OwnerRenewalHome => ({ state: "unavailable" })),
  ]);
  // B-062 (PENDING-RON PR-008 a): owner_home_v1 OFF, or a failed lookup, renders 首頁 exactly as before.
  const overview = await ownerHomeV1EnabledForOrg(session.orgId);
  const params = (await searchParams) ?? {};
  const paymentEnabled = isOwnerPaymentPersona(session) && await ownerPaymentsEnabled(session);
  if (paymentEnabled && params.paymentRecords === "1") return <PaymentRecords locale={session.locale} rows={await ownerPaymentRecords(session)} />;
  const payments = paymentEnabled ? await ownerPendingPaymentsAction(null, typeof params.payment === "string" ? params.payment : null) : undefined;
  // B-064 notification landing (via=n only): N-DEEP, O-EST, the unit page, or 首頁 with the PLT-43-AC8 line.
  const landing = await ownerLanding(session, params, state.status === "ready" ? state.rows.map(row => row.ticketId) : null, privacy.name);
  if (landing.kind === "denied") return landing.page;
  // B-062 OWN-29-AC6 / OWN-33-AC1: while 總覽 is live the property parent is 總覽, scrolled to that property's 我的物件.
  if (overview && landing.kind === "parent") redirect(ownerOverviewLandingHref(params, landing.property));
  const listed = overview && state.status === "ready" ? await ownerUnits(session) : undefined;
  const upcoming = listed?.state === "ready" ? listed.rows.filter(shownNext) : [];
  const estimate = landing.kind === "estimate" ? landing.ticket : landing.kind === "parent" ? undefined : params.estimate;
  const joined = joinedNoticeCookieName();
  if (await pageBrandV4(session.orgId)) return <>
    {(await cookies()).get(joined)?.value === session.orgId ? <LineJoinNotice cookieName={joined} company={privacy.name} locale={session.locale} /> : null}
    {landing.kind === "parent" ? landing.notice : null}
    {/* The estimate panel, the renewal question and the waiting summary keep their 3.0 sheets. */}
    {/* eslint-disable-next-line @next/next/no-css-tags -- as below */}
    <link rel="stylesheet" href="/brand/v3/ticket-relay.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags -- as below */}
    {renewal.state === "ready" ? <link rel="stylesheet" href="/brand/v3/owner-renewal.css" /> : null}
    {/* eslint-disable-next-line @next/next/no-css-tags -- as below */}
    {overview ? <link rel="stylesheet" href="/brand/v3/owner-overview.css" /> : null}
    {/* The same readers as below. The homes stand here in both cases: with 總覽 they were read above for the summary. */}
    <OwnerHomeV4 name={session.name} locale={session.locale} state={state} estimate={typeof estimate === "string" ? estimate : undefined}
      payments={payments} payment={typeof params.payment === "string" ? params.payment : undefined} renewal={renewal} firm={privacy.name} {...await OwnerSigningHome3(session)}
      overviewHref={overview ? OWNER_OVERVIEW_HREF : undefined} report={<OwnerReportRowV4 session={session} />}
      units={state.status === "ready" ? <><OwnerUnitsV4 result={listed ?? await ownerUnits(session)} locale={session.locale} calendar={session.calendar} anchorProperty={landing.kind === "parent" ? landing.property : undefined}
        summary={overview ? <Suspense fallback={<OwnerSummaryLoading />}><OwnerSummaryRow session={session} units={listed} /></Suspense> : undefined} /><OwnerSettlementCard session={session} /></> : undefined} />
  </>;
  return <>
    {(await cookies()).get(joined)?.value === session.orgId ? <LineJoinNotice cookieName={joined} company={privacy.name} locale={session.locale} /> : null}
    {landing.kind === "parent" ? landing.notice : null}
    {/* PLT-52-AC6…AC8: the O-EST relay reuses the TK-RELAY rail styles (ON-only asset, like /m/tickets/[id]). */}
    {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, scoped to html[data-brand-v3] */}
    <link rel="stylesheet" href="/brand/v3/ticket-relay.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags -- ready-only stylesheet, scoped to html[data-brand-v3] */}
    {renewal.state === "ready" ? <link rel="stylesheet" href="/brand/v3/owner-renewal.css" /> : null}
    {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, scoped to html[data-brand-v3] */}
    {overview ? <link rel="stylesheet" href="/brand/v3/owner-overview.css" /> : null}
    {/* B-062 O-HOME / O-EMPTY / O-STATES: the summary row streams in (a skeleton with no amount meanwhile) and shows
        only with data; 「看總覽」 on O-EMPTY while 總覽 is live (owner_home_v1). */}
    <OwnerHomeV3 name={session.name} locale={session.locale} state={state} estimate={typeof estimate === "string" ? estimate : undefined}
      payments={payments} payment={typeof params.payment === "string" ? params.payment : undefined}
      renewal={renewal} firm={privacy.name} {...await OwnerSigningHome3(session)} overviewHref={overview ? OWNER_OVERVIEW_HREF : undefined}
      summary={overview ? <Suspense fallback={<OwnerSummaryLoading />}><OwnerSummaryRow session={session} units={listed} /></Suspense> : undefined} />
    {/* B-092 RO-UNITS (OWN-33, OQ-095): 「我的物件」 replaces the interim tenant card under v3 (首頁 until 總覽 exists).
        Unauthorised spaces are absent and no phone is shown (phones belong to the RO-UNIT panel). */}
    {/* B-062 OWN-33-AC1/AC3: while 總覽 is live (owner_home_v1) 「我的物件」 sits below its cards and leaves 首頁. */}
    {state.status === "ready" && !overview ? <OwnerUnitsView result={await ownerUnits(session)} locale={session.locale} calendar={session.calendar}
      anchorProperty={landing.kind === "parent" ? landing.property : undefined} /> : null}
    {/* OWN-22: the sent settlements stay with 「我的物件」. */}
    {state.status === "ready" && !overview ? <OwnerSettlementCard session={session} /> : null}
    {/* OWN-39-AC1: while 總覽 holds 「我的物件」, 首頁 still says how far a lease has come, for exactly those spaces. */}
    {upcoming.length ? <OwnerUnitsView result={{ state: "ready", rows: upcoming }} locale={session.locale} calendar={session.calendar} /> : null}
  </>;
}
