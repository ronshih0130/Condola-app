"use client";
import React, { useState } from "react";
import { ToastRegion, type ToastMessage } from "../../kit/toast";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { mgt172RoomStatus, mgt172RowTone, roomBills } from "./room-row-rules";
import { RoomPerson } from "./room-person";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import { moneyLabel } from "../../../../server/format";
import type { RoomInviteRow } from "../../../../server/room-invite";
import type { MoneyMonthRowStatus } from "../../../../server/b3-money-month";
import { ManagerStatusTag } from "../status-tag";
import { centerCopy } from "../../../../i18n/lanes/notification-center";
import { EmptyState } from "../../../empty-state";
import { RoomInvitePanel } from "./room-invite-panel";
import { Mgt179AddRoomEntry } from "./room-new";
import { mgt179Copy } from "../../../../i18n/lanes/brand-v3-mgt179";
import { mgt179OpenUnits, type Mgt179AddRoom } from "../../../../server/mgt179-room-new-rules";

export type Mgt172Room = {
  id: string; label: string; place: string; leaseId: string | null; leaseStatus: string | null;
  callingCode?:string; inviteAvailable?: boolean; tenantHref?: string; personName?: string; invite?: RoomInviteRow;
  /** MGT-231: the last tenant has left and no other lease follows: leaseId and leaseStatus are null and the room offers what every free room
   * offers. personName stays, only to say whose bill `owed` is. */
  tenantLeft?: true;
  /** What the tenant who has left still owes, for those who may see bills. late: the due day of the oldest bill, once it is past. reported: a
   * payment on one of those bills, of any month, waits for staff. The room's words, tone, count, link and thing to do all come from here. */
  owed?: { leaseId: string; amount: string; currency: string; late?: string; reported?: true };
  /** The shown lease starts after today, or its move-out day is recorded: said in place of the end date. */
  startsOn?: string | null; leavesOn?: string | null;
  /** MGT-173-AC2 「租客・到期」: the selected lease's end date. */
  endDate?: string | null;
  /** 「月租」 of that lease and its month; without a present or next one the list price and no month. */
  rent?: { amount: string; currency: string; status: MoneyMonthRowStatus | null; dueDate?: string;
    /** What 「待你處理」 names beside the word, never the monthly rent: overdue, what is still open of the month's bill; reported, the one payment that waits. */ waits?: { amount: string; currency: string } };
};
export type Mgt172Rooms = { rows: Mgt172Room[]; manage: boolean; money: boolean; month?: string;
  /** This person may see money, but the month's bills or payment reports could not be read. */ moneyUnread?: true;
  /** MGT-179-AC1: R41 only, for admin/manager on a property with a 分房 戶. */ addRoom?: Mgt179AddRoom };

export function Mgt172RoomRows({data,locale,groups,heading=true,roomHref}:{data:Mgt172Rooms;locale:Locale;groups?:Record<string,{id:string;label:string}>;
  /** MGT-178-AC2: the room page shows its own row with no card heading. */ heading?:boolean;
  /** MGT-178-AC8: the property page's row opens the room page. */ roomHref?:Record<string,string>}) {
  const c=mgt172Copy(locale), t=makeT(locale), m=moneyPageCopy(locale), p=propertyCopy(locale);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  return <div className="v3-property-card mgt172-rooms" data-testid="mgt172-room-rows">
    {heading && (data.addRoom && mgt179OpenUnits(data.addRoom.units).length > 0 ? <div className="mgt179-card-head"><h2>{t("i_room")}</h2>
      <Mgt179AddRoomEntry data={data.addRoom} locale={locale} onCreated={label => setToast({id: Date.now(), text: mgt179Copy.created.replace("{房間}", () => label)})}/>
    </div> : <h2>{t("i_room")}</h2>)}
    <ToastRegion toast={toast} onDone={()=>setToast(null)} />
    {data.moneyUnread && <p className="v3-property-urgent" data-tone="warn" data-testid="money-unread">{centerCopy(locale).unknown}</p>}
    {!data.rows.length && <EmptyState id="UNIT" locale={locale} compact />}
    {data.rows.length > 0 && <div className="mgt172-room-grid mgt172-room-header" aria-hidden="true" data-money={data.money} data-manage={data.manage} data-testid="mgt172-room-header">
      <span>{t("i_room")}</span><span>{p.status}</span><span>{t("s_74f19b0")}</span>
      {data.money && <><span className="mgt172-rent">{t("i_rent_label")}</span><span className="mgt172-month-status">{c.rentMonth.replace("{month}",data.month ?? "—")}</span></>}
      {/* Frame prop-0: the two fixed places are unlabelled (MGT-173-AC2). */}
      {data.manage && <><span/><span/></>}
    </div>}
    {data.rows.map((row,index)=>{
      const {status,canonical}=mgt172RoomStatus(row,locale);
      const bill=row.rent?.status, former=roomBills(row,locale);
      return <React.Fragment key={row.id}>{groups?.[row.id] && groups[row.id].id !== groups[data.rows[index-1]?.id]?.id && <p className="v3-property-group">{groups[row.id].label}</p>}<div className="mgt172-room-grid" data-testid="mgt172-room-row" data-room-id={row.id} data-money={data.money} data-manage={data.manage}>
        <strong data-testid="mgt172-room-label">{roomHref?.[row.id] ? <Link href={roomHref[row.id]} data-testid="mgt178-room-link">{row.label}</Link> : row.label}</strong>
        <div className="mgt172-room-state" data-testid="mgt172-room-status">
          <ManagerStatusTag status={canonical}>{status}</ManagerStatusTag>
        </div>
        <span className="mgt172-room-person" data-testid="mgt172-room-person"><RoomPerson row={row} locale={locale}/></span>
        {data.money && <><span className="mgt172-rent num" data-testid="mgt172-room-rent">{row.rent ? moneyLabel(row.rent.amount,row.rent.currency,locale) : "—"}</span>
          <span className="mgt172-month-status" data-testid="mgt172-room-rent-status" data-tone={mgt172RowTone(row)}>
            {former ? <Link href={former.href} data-testid="room-owed">{former.label}</Link> : bill && bill !== "stopped" ? m[bill] : "—"}
          </span></>}
        {data.manage && <>
          <div className="mgt172-room-place" data-testid="mgt172-lease-place">
            {row.leaseId ? <Link href={`/m/leases/${row.leaseId}`} data-testid="mgt172-lease-link">{t("i_nav_leases")}</Link>
              : !row.leaseStatus ? <Link className="btn o" data-testid="mgt172-lease-create" href={`/m/leases/new?roomId=${encodeURIComponent(row.id)}${row.invite ? `&tenantId=${encodeURIComponent(row.invite.contactId)}` : ""}`}>{t("s_f426ede")}</Link> : <span>—</span>}
          </div>
          <div className="mgt172-room-place" data-testid="mgt172-tenant-place">
            {row.tenantHref ? <Link href={row.tenantHref} data-testid="mgt172-tenant-link">{t("s_74f19b0")}</Link>
              : row.invite?.state === "pending" || row.leaseStatus ? <span>{t("s_74f19b0")}</span>
              : row.inviteAvailable ? <RoomInvitePanel targetId={row.id} place={row.place} locale={locale} callingCode={row.callingCode} onQueued={maskedEmail => setToast({id: Date.now(), text: c.inviteSent.replace("{email}", maskedEmail)})}/> : <span>—</span>}
          </div>
        </>}
      </div></React.Fragment>;
    })}
  </div>;
}
