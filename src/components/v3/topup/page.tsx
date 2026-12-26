import React from "react";
import { notFound, redirect } from "next/navigation";
import { leaseOpenHref } from "../../../lib/lease-open";
import { pageBrandV4 } from "../../../server/brand-v4";
import { depositTopupView } from "../../../server/mf3-deposit-topup";
import type { Session } from "../../../server/types";
import { sentSettlement } from "../../../server/sent-settlement";
import { SentSettlementV4, SettlementErrorV4, SettlementNoneV4, type SettlementWay } from "../../v4/sent-settlement";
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
    // Brand 4.0 draws the same three answers; everybody else gets the 404 below.
    if ((sent.state === "ready" || sent.state === "unavailable" || (sent.state === "none" && session.kind === "owner")) && await pageBrandV4(session.orgId)) {
      const way: SettlementWay = { kind: session.kind, locale: session.locale, leaseId, messagesHref, leaseHref: messagesHref && (session.leaseId === leaseId ? "/t/lease" : leaseOpenHref(leaseId, "/t/lease")) };
      return sent.state === "ready" ? <SentSettlementV4 view={sent.view} way={way} /> : sent.state === "none" ? <SettlementNoneV4 firm={sent.firm} way={way} /> : <SettlementErrorV4 way={way} retryHref={retryHref} />;
    }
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
