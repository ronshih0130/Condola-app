import React, { Suspense } from "react";
import { notFound } from "next/navigation";
import { FlowError, logServerError } from "../../../server/errors";
import { assertTenantHandoverAdmitted, readTenantHandover, tenantHandoverPhase, type TenantHandoverRead } from "../../../server/handover";
import { tenantLeases } from "../../../server/queries";
import type { Session } from "../../../server/types";
import { tenantHandoverScreen } from "./handover-screen";
import { handoverHref, TenantHandoverEmpty, TenantHandoverError, TenantHandoverList, TenantHandoverLoading, TenantHandoverRecord } from "./handover";

type Props = { session: Session; leaseId: string; phase: unknown };

/**
 * B-114 v3 branch of /t/handover/[leaseId] (TEN-58, TEN-58-AC10 routing):
 *  - no / unknown `phase`: none → 「還沒有點交紀錄。」; one phase → that phase directly; both → the R10-HO-PHASES list;
 *  - `phase=move_in|move_out`: that phase, or 「還沒有點交紀錄。」 when it has no record;
 *  - another lease, a malformed id or the handover gate off → notFound() (TEN-58-AC7 amended: 404, as today).
 */
async function TenantHandoverBody({ session, leaseId, phase }: Props) {
  const wanted = tenantHandoverPhase(phase);
  let data: TenantHandoverRead;
  try { data = await readTenantHandover(session, leaseId, wanted); }
  catch (error) {
    if (refused(error)) notFound();
    logServerError("b114_tenant_handover", error);
    return <TenantHandoverError locale={session.locale} href={handoverHref(leaseId, wanted ?? undefined)} />;
  }
  const screen = tenantHandoverScreen(data, wanted);
  if (screen.kind === "record") {
    const company = (await tenantLeases(session).catch(() => [])).find(l => l.lease_id === leaseId)?.firm_name ?? "";
    return <TenantHandoverRecord detail={screen.detail} company={company} locale={session.locale} leaseId={leaseId} />;
  }
  if (screen.kind === "list") return <TenantHandoverList phases={screen.phases} locale={session.locale} leaseId={leaseId} />;
  return <TenantHandoverEmpty locale={session.locale} />;
}

const refused = (error: unknown) => error instanceof FlowError && (error.key === "errors.notFound" || error.key === "errors.forbidden");

/**
 * Called by the page before anything streams, so another lease's handover is a real 404 response (TEN-58-AC7): the same
 * answer for a lease that does not exist, so nothing reveals that it does. Any other failure is left to the body, which
 * shows the read-error state.
 */
export async function admitTenantHandover(session: Session, leaseId: string): Promise<void> {
  try { await assertTenantHandoverAdmitted(session, leaseId); }
  catch (error) { if (refused(error)) notFound(); }
}

export function TenantHandoverV3Route(props: Props) {
  return <Suspense fallback={<TenantHandoverLoading />}><TenantHandoverBody {...props} /></Suspense>;
}
