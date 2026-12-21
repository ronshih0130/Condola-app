"use client";
import React, { useState } from "react";
import { ToastRegion, type ToastMessage } from "../../kit/toast";
import Link from "next/link";
import { makeT, type Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { mgt172RoomStatus } from "./room-row-rules";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import { moneyLabel } from "../../../../server/format";
import type { RoomInviteRow } from "../../../../server/room-invite";
import type { MoneyMonthRowStatus } from "../../../../server/b3-money-month";
import { ManagerStatusTag } from "../status-tag";
import { RoomInvitePanel } from "./room-invite-panel";

export type Mgt172Room = {
  id: string; label: string; place: string; leaseId: string | null; leaseStatus: string | null;
  callingCode?:string; inviteAvailable?: boolean; tenantHref?: string; personName?: string; invite?: RoomInviteRow;
  /** R41: the existing B-040 invite link, only while room_invite_v1 is OFF and unit_line_invite is ON. */
  b040InviteHref?: string;
  rent?: { amount: string; currency: string; status: MoneyMonthRowStatus | null; dueDate?: string };
};
export type Mgt172Rooms = { rows: Mgt172Room[]; manage: boolean; money: boolean; month?: string };

export function Mgt172RoomRows({data,locale,groups,heading=true,roomHref}:{data:Mgt172Rooms;locale:Locale;groups?:Record<string,{id:string;label:string}>;
  /** MGT-178-AC2: the room page shows its own row with no card heading. */ heading?:boolean;
  /** MGT-178-AC8: the property page's row opens the room page. */ roomHref?:Record<string,string>}) {
  const c=mgt172Copy(locale), t=makeT(locale), m=moneyPageCopy(locale), p=propertyCopy(locale);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  return <div className="v3-property-card mgt172-rooms" data-testid="mgt172-room-rows">
    {heading && <h2>{t("i_room")}</h2>}
    <ToastRegion toast={toast} onDone={()=>setToast(null)} />
    <div className="mgt172-room-grid mgt172-room-header" aria-hidden="true" data-money={data.money} data-manage={data.manage} data-testid="mgt172-room-header">
      <span>{t("i_room")}</span><span>{p.status}</span><span>{t("s_74f19b0")}</span>
      {data.money && <><span className="mgt172-rent">{t("i_rent_label")}</span><span className="mgt172-month-status">{c.rentMonth.replace("{month}",data.month ?? "—")}</span></>}
      {data.manage && <><span>{t("i_nav_leases")}</span><span>{t("s_74f19b0")}</span></>}
    </div>
    {data.rows.map((row,index)=>{
      const {status,canonical}=mgt172RoomStatus(row,locale);
      const bill=row.rent?.status;
      const tone=bill==="paid"?"ok":bill==="reported"?"warn":bill==="overdue"?"danger":"info";
      // R41: room_invite_v1 OFF only. Leased rows keep their tenant entry and add the B-040 link after it.
      const b040=(className?:string)=>row.b040InviteHref ? <a className={className} href={row.b040InviteHref} data-testid="mgt172-b040-invite" aria-label={`${row.place} ${p.invite}`}>{p.invite}</a> : null;
      return <React.Fragment key={row.id}>{groups?.[row.id] && groups[row.id].id !== groups[data.rows[index-1]?.id]?.id && <p className="v3-property-group">{groups[row.id].label}</p>}<div className="mgt172-room-grid" data-testid="mgt172-room-row" data-room-id={row.id} data-money={data.money} data-manage={data.manage}>
        <strong data-testid="mgt172-room-label">{roomHref?.[row.id] ? <Link href={roomHref[row.id]} data-testid="mgt178-room-link">{row.label}</Link> : row.label}</strong>
        <div className="mgt172-room-state" data-testid="mgt172-room-status">
          <ManagerStatusTag status={canonical}>{status}</ManagerStatusTag>
        </div>
        <span className="mgt172-room-person" data-testid="mgt172-room-person">{row.invite?.name ?? row.personName ?? "—"}</span>
        {data.money && <><span className="mgt172-rent num" data-testid="mgt172-room-rent">{row.rent ? moneyLabel(row.rent.amount,row.rent.currency,locale) : "—"}</span>
          <span className="mgt172-month-status" data-testid="mgt172-room-rent-status" data-tone={bill && bill !== "stopped" ? tone : undefined}>
            {bill && bill !== "stopped" ? m[bill] : "—"}
          </span></>}
        {data.manage && <>
          <div className="mgt172-room-place" data-testid="mgt172-lease-place">
            {row.leaseId ? <Link href={`/m/leases/${row.leaseId}`} data-testid="mgt172-lease-link">{t("i_nav_leases")}</Link>
              : !row.leaseStatus ? <Link className="btn o" data-testid="mgt172-lease-create" href={`/m/leases/new?roomId=${encodeURIComponent(row.id)}${row.invite ? `&tenantId=${encodeURIComponent(row.invite.contactId)}` : ""}`}>{t("s_f426ede")}</Link> : <span>—</span>}
          </div>
          <div className="mgt172-room-place" data-testid="mgt172-tenant-place">
            {row.tenantHref ? <Link href={row.tenantHref} data-testid="mgt172-tenant-link">{t("s_74f19b0")}</Link>
              : row.invite?.state === "pending" || row.leaseStatus ? <span>{t("s_74f19b0")}</span>
              : row.inviteAvailable ? <RoomInvitePanel targetId={row.id} place={row.place} locale={locale} callingCode={row.callingCode} onQueued={maskedEmail => setToast({id: Date.now(), text: c.inviteSent.replace("{email}", maskedEmail)})}/>
              : b040("btn") ?? <span>—</span>}
            {row.b040InviteHref && (row.tenantHref || row.invite?.state === "pending" || row.leaseStatus) ? <> {b040()}</> : null}
          </div>
        </>}
      </div></React.Fragment>;
    })}
  </div>;
}
