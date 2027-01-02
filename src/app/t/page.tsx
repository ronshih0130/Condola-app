import { joinedNoticeCookieName } from "@/lib/cookie-names";
import { cookies } from "next/headers";
import { LineJoinNotice } from "@/components/line-join-notice";
import { NotificationCenterEntry } from "@/components/notification-center-entry";
import { HandoverEntry } from "@/components/handover-entry";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { makeT } from "@/i18n";
import type { SignedWait3 } from "@/i18n/lanes/brand-v3-signer";
import { actionPickLease } from "@/server/actions";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { TenantHomeV3Route, UnsignedLease } from "@/components/v3/tenant/home-route";
import { leasesToSign3 } from "@/server/esign/signer-ui";
import { moneyLabel } from "@/server/format";
import { loadLeaseIdCheck } from "@/server/id-docs";
import { identityRequiredForSigningFor } from "@/server/id-sign-gate";
import { tenantLeaseMoney } from "@/server/queries";
import { displaySampleName } from "@/server/sandbox-data";
import { getSession } from "@/server/session";
import { LEASE_OPEN_PATH, openLeaseCompany } from "@/lib/lease-open";
import { tenantEndedLeaseBills } from "@/server/ended-lease-bills";
import { EndedBills } from "@/components/v3/tenant/ended-bills";
import { EndedBillsV4 } from "@/components/v4/tenant-past";
import { tenantDuePreference } from "@/server/tenant-reminder-preferences";
import { reminderCopy } from "@/i18n/lanes/reminders";
import { tenantPaymentHistory } from "@/server/tenant-payment-history";
import { TenantBillSummary } from "@/components/tenant-payment-history";
import { tenantPaymentHistoryCopy } from "@/i18n/tenant-payment-history";
import { tenantHomeLeases } from "@/server/tenant-account";
import { tenantAccountCopy } from "@/i18n/tenant-account";
import { LeasePickerV4 } from "@/components/v4/tenant-lease";
import { pageBrandV4 } from "@/server/brand-v4";
import type { ReactNode } from "react";
import type { Session } from "@/server/types";

export const dynamic = "force-dynamic";

export default async function TenantHome(props: { searchParams?: Promise<{ leases?: string | string[]; to?: string | string[] }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  // B-090 (OQ-107, REVIEW-CHECKLIST 13): the flag is read right after consent and session, before any data read.
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  // B047 TEN-30/Q9. The account flag remains OFF until the queue ships.
  // Keep the exact prior tree when this separate account entry is unavailable.
  const { leases, accountAllowed, cancellationMessage } = await tenantHomeLeases(session, v3);
  const joinedCookie = joinedNoticeCookieName();
  const joinedOrg = (await cookies()).get(joinedCookie)?.value;
  let joinedCompany: string | undefined;
  const withAccount = (body: ReactNode) => {
   const content = joinedCompany ? <><LineJoinNotice cookieName={joinedCookie} company={joinedCompany} locale={session.locale} />{body}</> : body;
   return accountAllowed ? <>{content}
    <p><Link className="small" href="/t/account" data-testid="tenant-account-entry">{tenantAccountCopy(session.locale).homeLink}</Link></p>
  </> : content;
  };
  if (joinedOrg === session.orgId) joinedCompany = leases[0]?.firm_name;
  // TEN-63-AC2: 更多 → 切換租約 opens the same list when a lease is already chosen.
  if (leases.length > 1 && (!session.leaseId || (v3 && (await props?.searchParams)?.leases === "choose"))) {
    // The page that needed a lease first: the choice then goes through the route that opens a lease and leads on to a tenant page.
    const asked = v3 ? (await props?.searchParams)?.to : undefined, to = typeof asked === "string" ? asked : undefined;
    const toSign = v3 ? await leasesToSign3(session) : [];
    if (v3 && await pageBrandV4(session.orgId)) return withAccount(<LeasePickerV4 pick={actionPickLease} to={to} toSign={toSign} locale={session.locale}
      leases={leases.map(lease => ({ lease_id: lease.lease_id, firm_name: lease.firm_name, place: displaySampleName([lease.property_name, lease.unit_label, lease.room_label].filter(Boolean).join(" ")) }))} />);
    return withAccount(
      <div data-testid="lease-picker" data-v2-page={v2 ? "t-home" : undefined}>
        <h2>{t("i_select_lease")}</h2>
        <p className="small">{t("i_pick_hint")}</p>
        {leases.map((lease) => (
          <form key={lease.lease_id} {...(to ? { action: LEASE_OPEN_PATH } : { action: actionPickLease })}>
            {to ? <><input type="hidden" name="lease" value={lease.lease_id} /><input type="hidden" name="to" value={to} /></>
              : <input type="hidden" name="leaseId" value={lease.lease_id} />}
            <button className="card pad" type="submit" style={{ width: "100%", textAlign: "left", marginBottom: 8 }}>
              <b>{lease.firm_name}</b>
              <div className="small">
                {displaySampleName([lease.property_name, lease.unit_label, lease.room_label].filter(Boolean).join(" "))}
              </div>
              {toSign.includes(lease.lease_id) ? <div className="small" data-testid="lease-to-sign">{t("i_pick_to_sign")}</div> : null}
            </button>
          </form>
        ))}
      </div>
    );
  }
  const lease = leases.find((item) => item.lease_id === session.leaseId) ?? leases[0];
  if (v3 && lease) openLeaseCompany(session, lease, "/t");
  // TEN-64-AC5 (Brand 3.0 only): without a running lease, the open bills of leases that have ended. No jump from here.
  const ended = v3 && !lease ? await tenantEndedLeaseBills(session) : null;
  if (ended && (ended.state !== "ready" || ended.bills.length)) {
    const Bills = await pageBrandV4(session.orgId) ? EndedBillsV4 : EndedBills;
    return withAccount(<>{cancellationMessage ? <p>{cancellationMessage}</p> : null}
      <Bills result={ended} locale={session.locale} href="/t" /></>);
  }
  if (v3 && !lease && cancellationMessage) return withAccount(<p>{cancellationMessage}</p>);
  if (!lease) return withAccount(<p data-v2-page={v2 ? "t-home" : undefined}>{t("i_empty")}</p>);
  // B-090 slice 1, RT-HOME (TEN-54): under brand_v3 the 首頁 sentence and cards. While the tenant payment-history
  // gate is not live for the org the v3 reader answers "off" and the existing body below renders inside the v3 shell.
  if (v3) return withAccount(<TenantHomeV3Route session={session} leaseId={lease.lease_id} company={lease.firm_name} legacy={(signing, signed) => legacyTenantHome(session, lease, v2, t, signing, signed)} />);
  return withAccount(await legacyTenantHome(session, lease, v2, t));
}

type TenantLease = Awaited<ReturnType<typeof tenantHomeLeases>>["leases"][number];

/** The v3 payment-history fallback still uses the admitted signing task, including null for no signing. */
async function legacyTenantHome(session: Session, lease: TenantLease, v2: boolean, t: ReturnType<typeof makeT>, signing?: ReactNode, signed?: SignedWait3) {
  const [history, idCheck, reminderPreference] = await Promise.all([
    tenantPaymentHistory(session, lease.lease_id, { view: 'current' }),
    signing === undefined ? loadLeaseIdCheck(session, lease.lease_id) : null,
    tenantDuePreference(session,lease.lease_id),
  ]);
  const idRequired = signing === undefined && await identityRequiredForSigningFor(session);
  const money = history.state === "off" ? await tenantLeaseMoney(session, lease.lease_id) : null;
  const rentMinor = money?.lease.rent ?? "0";
  const depositMinor = money?.lease.deposit ?? "0";
  const dueMinor = money?.dueMinor ?? 0;
  const currency = money?.lease.currency ?? "TWD";
  const pendingUnsigned = (money?.lease.status ?? lease.lease_status) === "pending_signature";
  // TEN-60-AC3: the unsigned line below already says who is left to sign.
  const signedLead = signed && pendingUnsigned && history.state === "off";
  return (
    <div data-v2-page={v2 ? "t-home" : undefined}>
      <h2>{t("i_hello", { name: session.name })}</h2>
      <p>
        {lease.firm_name} · {displaySampleName(`${lease.property_name} ${lease.room_label ?? ""}`)}
      </p>
      {signedLead ? null : signing}
      {idCheck && !idCheck.ready && idRequired ? (
        <p>
          <Link className="btn block" href="/t/id" data-testid="idv-home-link">
            {t("idv_start")}
          </Link>
          <span className="small">{t("idv_gate")}</span>
        </p>
      ) : null}
      {history.state === 'unavailable' ? <p role="status">{tenantPaymentHistoryCopy(session.locale).unavailable}</p> : history.state === 'ready' ? <div data-testid="rent-due-notice"><TenantBillSummary data={history} locale={session.locale} /><Link className="fbtn" href="/t/pay">{t("i_rich_pay")}</Link></div> : pendingUnsigned ? (
        signing !== undefined ? <UnsignedLease company={lease.firm_name} signing={signing} signed={signed} locale={session.locale} /> :
        <p className="small" data-testid="unsigned-rent-note">{t("i_pay_unsigned_bill")}</p>
      ) : (
        <div className="flex" data-testid="rent-due-notice">
          <div className="fh">{t("i_pay_total")}</div>
          <div className="fb">
            <div className="big" data-testid="rent-due-amount" data-minor={dueMinor}>
              {moneyLabel(dueMinor, currency, session.locale)}
            </div>
            <div className="small" data-testid="rent-due-rent" data-minor={rentMinor}>
              {t("s_b6c3113")} {moneyLabel(rentMinor, currency, session.locale)}
            </div>
            <div className="small" data-testid="rent-due-deposit" data-minor={depositMinor}>
              {t("s_8b17769")} {moneyLabel(depositMinor, currency, session.locale)}
            </div>
          </div>
          <Link className="fbtn" href="/t/pay">
            {t("i_rich_pay")}
          </Link>
        </div>
      )}
      {reminderPreference !== null ? <p><Link href={`/t/reminders/${lease.lease_id}`} data-testid="tenant-reminder-settings">{reminderCopy(session.locale).tenantTitle}</Link></p> : null}
      <HandoverEntry session={session} leaseId={lease.lease_id} />
      <NotificationCenterEntry session={session} />
      <p className="small">{t("i_addr_managed", { address: displaySampleName(lease.address_display ?? lease.property_name), firm: lease.firm_name })}</p>
      <p className="fn">{t("i_pay_direct", { brand: t("i_brand") })}</p>
    </div>
  );
}
