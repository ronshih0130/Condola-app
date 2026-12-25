import { makeT, type Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import { mgt175Copy } from "../../../../i18n/lanes/brand-v3-mgt175";
import { listDate } from "../wide-list-format";
import type { Mgt172Room } from "./room-rows";

export function mgt172RoomStatus(row: Mgt172Room, locale: Locale) {
  const c=mgt172Copy(locale), t=makeT(locale), p=propertyCopy(locale);
  if (row.tenantLeft) return {status:p.vacant,canonical:"待出租"};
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

/** MGT-173-AC2 「租客・到期」: the row's person, with the lease end date (list format) when the room has a lease. */
export function mgt172RoomPerson(row: Pick<Mgt172Room, "invite" | "personName" | "leaseId" | "endDate" | "tenantLeft">, locale: Locale) {
  const name = row.invite?.name ?? row.personName;
  if (!name || row.tenantLeft) return "—";
  return row.leaseId && row.endDate && /^\d{4}-\d{2}-\d{2}$/.test(row.endDate)
    ? `${name}${locale === "zh-TW" ? "・" : " · "}${mgt175Copy(locale).due} ${listDate(row.endDate, row.endDate, true)}` : name;
}

/** MGT-172 rent-roll colours: 已繳 ok, 已回報・待確認 warn, 逾期未繳 danger, 未到期 and 待繳 info. */
export function mgt172RentTone(status: NonNullable<Mgt172Room["rent"]>["status"] | undefined) {
  return !status || status === "stopped" || status === "settled" ? undefined : status === "paid" ? "ok" : status === "reported" ? "warn" : status === "overdue" ? "danger" : "info";
}
