import type { SignedWait3 } from "../../../i18n/lanes/brand-v3-signer";
import { TenantSigningHome3 } from "../../esign-signer-v3-route";
import React, { Suspense, type ReactNode } from "react";
import { tenantHomeView } from "../../../server/b090-tenant-home";
import { FlowError, logServerError } from "../../../server/errors";
import { tenantHandoverCards } from "../../../server/handover";
import type { Session } from "../../../server/types";
import { tenantIntentEntry } from "./intent-entry";
import { TenantHomeLoading, TenantHomeState } from "./home";
import { pageBrandV4 } from "../../../server/brand-v4";
import { TenantHomeV4, tenantHomeFitsV4 } from "../../v4/tenant-home";
export { UnsignedLease } from "./home";

/** RT-HOME data in its own boundary so the skeleton shows while the readers run (TEN-54-AC4). */
async function TenantHomeBody({ session, leaseId, company, legacy }: { session: Session; leaseId: string; company: string; legacy: (signing: ReactNode, signed?: SignedWait3) => Promise<ReactNode> }) {
  const [view, handover] = await Promise.all([tenantHomeView(session, leaseId), handoverCards(session, leaseId)]);
  const { signing, signed } = await TenantSigningHome3(session, leaseId);
  const intent = view.state !== "error" ? (await tenantIntentEntry(session, leaseId, company, true))?.node : null;
  const waitsForOthers = view.state === "ready" && view.headline.kind === "none" && view.headline.state === "unsigned" && signed;
  if (tenantHomeFitsV4(view, [signing, intent, waitsForOthers, ...handover]) && await pageBrandV4(session.orgId)) return <TenantHomeV4 view={view} locale={session.locale} company={company} />;
  return <TenantHomeState view={view} locale={session.locale} name={session.name} company={company} legacy={view.state === "off" ? await legacy(signing, signed) : null}
    handover={handover} leaseId={leaseId} intent={intent} signing={signing} signed={signed} />;
}

/** B-114 TEN-58-AC1: an optional read. The handover gate being off (notFound) hides the card; any other failure is logged and also only hides it. */
async function handoverCards(session: Session, leaseId: string) {
  try { return await tenantHandoverCards(session, leaseId); }
  catch (error) { if (!(error instanceof FlowError)) logServerError("b114_tenant_home_handover", error); return []; }
}

export function TenantHomeV3Route(props: { session: Session; leaseId: string; company: string; legacy: (signing: ReactNode, signed?: SignedWait3) => Promise<ReactNode> }) {
  return <Suspense fallback={<TenantHomeLoading />}><TenantHomeBody {...props} /></Suspense>;
}
