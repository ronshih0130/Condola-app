import { makeT, type Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import { mgt175Copy } from "../../../../i18n/lanes/brand-v3-mgt175";
import { letRoomsCopy } from "../../../../i18n/lanes/lease-let-rooms";
import { leaseEndCopy } from "../../../../i18n/lanes/b124-lease-end";
import { moneyLabel } from "../../../../server/format";
import { listDate } from "../wide-list-format";
import type { Mgt172Room } from "./room-rows";

export function mgt172RoomStatus(row: Mgt172Room, locale: Locale) {
  const c=mgt172Copy(locale), t=makeT(locale), p=propertyCopy(locale);
  const status=row.leaseStatus === "active" ? p.active : row.leaseStatus === "pending_signature" ? t("i_st_pending") : row.leaseStatus === "draft" ? p.draft : row.invite?.state === "pending" ? c.invited : row.invite?.state === "joined" ? c.joined : p.vacant;
  const canonical=row.leaseStatus === "active" ? "出租中" : row.leaseStatus === "pending_signature" ? "待簽署" : row.leaseStatus === "draft" ? "租約草稿" : row.invite?.state === "pending" ? "邀請中" : "待出租";
  return {status,canonical};
}

/** MGT-172-AC2 「邀請租客・{物件} {房間}」: a whole unit's row label is its 戶 label, so never print it twice. */
export function mgt172RoomPlace(...parts: (string | null | undefined)[]) {
  return parts.filter((part): part is string => !!part).filter((part, index, all) => index === 0 || part !== all[index - 1]).join(" ");
}

/** PLT-58-AC7: a room's list price before a lease; an absent or zero price is a missing value (「—」), never NT$0. */
export function mgt172ListPrice(value: string | number | null | undefined) {
  return value === null || value === undefined || value === "" || Number(value) === 0 ? undefined : String(value);
}

/** 「{date} 起租」 while the lease hasn't started, 「{date} 搬離」 while a move-out day is recorded: in place of the end date (MGT-202-AC5b, AC5c). */
export function roomDayWord(row: Pick<Mgt172Room, "startsOn" | "leavesOn">, locale: Locale) {
  const day = row.startsOn ?? row.leavesOn, c = letRoomsCopy(locale);
  return day ? (row.startsOn ? c.startsOn : c.leavesOn).replace("{date}", listDate(day, day, true)) : "";
}
/** 「已退租・待收 {amount}」: what the tenant who has left still owes (MGT-231). Never depends on lease_end_invoices. */
export const owedWords = (owed: { amount: string; currency: string }, locale: Locale) => `${leaseEndCopy(locale).leaseEnded} ${moneyLabel(owed.amount, owed.currency, locale)}`;

/** MGT-173-AC2 「租客・到期」: the row's person, with the lease's day (list format) when the room has a lease. Never the tenant who has left. */
export function mgt172RoomPerson(row: Pick<Mgt172Room, "invite" | "personName" | "leaseId" | "endDate" | "startsOn" | "leavesOn" | "tenantLeft">, locale: Locale) {
  const name = row.invite?.name ?? (row.tenantLeft ? undefined : row.personName);
  if (!name) return "—";
  const day = roomDayWord(row, locale) || (row.endDate && /^\d{4}-\d{2}-\d{2}$/.test(row.endDate) ? `${mgt175Copy(locale).due} ${listDate(row.endDate, row.endDate, true)}` : "");
  return row.leaseId && day ? `${name}${locale === "zh-TW" ? "・" : " · "}${day}` : name;
}

/** The way to the lease of a tenant who has left, in both looks: 「{租客}・{date} 已搬出」. Name, day and lease belong together, to the lease in `owed` if there is one. */
export function formerLease(row: Pick<Mgt172Room, "tenantLeft" | "leftOn" | "personName" | "leaseId" | "owed">, locale: Locale) {
  const id = row.owed?.leaseId ?? row.leaseId;
  if (!row.tenantLeft || !row.leftOn || !id) return undefined;
  const day = leaseEndCopy(locale).movedOut.replace("{date}", listDate(row.leftOn, row.leftOn, true));
  return { label: row.personName ? `${row.personName}${locale === "zh-TW" ? "・" : " · "}${day}` : day, href: `/m/leases/${encodeURIComponent(id)}` };
}

/** MGT-172 rent-roll colours: 已繳 ok, 已回報・待確認 warn, 逾期未繳 danger, 未到期 and 待繳 info. */
export function mgt172RentTone(status: NonNullable<Mgt172Room["rent"]>["status"] | undefined) {
  return !status || status === "stopped" ? undefined : status === "paid" ? "ok" : status === "reported" ? "warn" : status === "overdue" ? "danger" : "info";
}
