import React from "react";
import { notFound, redirect } from "next/navigation";
import { depositTopupView } from "../../../server/mf3-deposit-topup";
import type { Session } from "../../../server/types";
import { sentSettlement } from "../../../server/sent-settlement";
import { SentSettlementNone, SentSettlementView } from "./sent";
import { TopupError, TopupStaffView } from "./topup";

/**
 * 退租結算 for the three apps. Staff: MO-TOPUP, only while the sent settlement owes a top-up. Tenant and owner: the whole
 * sent settlement, read only (TEN-48, OWN-22). brand_v3 or `deposit_settlement` OFF is a 404, and so is
 * nothing sent, except for the owner, who is told (OWN-22-AC5); a staff
 * role without pay.record goes to the existing no-permission page; anybody not entitled to this lease gets a 404.
 */
export async function TopupPage({ session, leaseId, retryHref, messagesHref }: { session: Session; leaseId: string; retryHref: string; messagesHref?: string }) {
  if (session.kind === "tenant" || session.kind === "owner") {
    const sent = await sentSettlement(session, leaseId);
    if (sent.state === "unavailable") return <TopupError locale={session.locale} retryHref={retryHref} />;
    if (sent.state === "none" && session.kind === "owner") return <SentSettlementNone firm={sent.firm} locale={session.locale} />;
    if (sent.state !== "ready") return notFound();
    return <SentSettlementView view={sent.view} kind={session.kind} locale={session.locale} messagesHref={messagesHref} />;
  }
  const read = await depositTopupView(session, leaseId);
  if (read.state === "forbidden") redirect("/m/noperm?need=pay.record");
  if (read.state === "unavailable") return <TopupError locale={session.locale} retryHref={retryHref} />;
  if (read.state !== "ready") return notFound();
  return <TopupStaffView view={read.view} locale={session.locale} />;
}
