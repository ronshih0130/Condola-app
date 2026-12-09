import { makeT, type Locale } from "../../../../i18n";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { brandV3TodayCopy } from "../../../../i18n/lanes/brand-v3";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import type { Mgt172Room } from "./room-rows";

export function mgt172RoomStatus(row: Mgt172Room, locale: Locale) {
  const c=mgt172Copy(locale), t=makeT(locale), p=propertyCopy(locale);
  const status=row.leaseStatus === "active" ? p.active : row.leaseStatus === "pending_signature" ? t("i_st_pending") : row.leaseStatus === "draft" ? p.draft : row.invite?.state === "pending" ? c.invited : row.invite?.state === "joined" ? c.joined : brandV3TodayCopy(locale).vacantBadge;
  const canonical=row.leaseStatus === "active" ? "出租中" : row.leaseStatus === "pending_signature" ? "待簽署" : row.leaseStatus === "draft" ? "租約草稿" : row.invite?.state === "pending" ? "邀請中" : "待出租";
  return {status,canonical};
}

