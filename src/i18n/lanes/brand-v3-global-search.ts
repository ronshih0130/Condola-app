import { makeT, type Locale } from "../index";
import { archiveCopy } from "../record-archive";
import { brandV3OwnerStateCopy, brandV3TodayCopy } from "./brand-v3";
import { tenantsCopy } from "./brand-v3-tenants";

// B-074 / MGT-139: Ron-approved R6-SEARCH frame copy. English uses only
// existing templates; there is no standalone property-count template.
export function globalSearchCopy(locale: Locale) {
  const t = makeT(locale);
  const tenants = tenantsCopy(locale);
  const today = brandV3TodayCopy(locale);
  const owner = brandV3OwnerStateCopy(locale);
  const archived = archiveCopy(locale);
  const zh = locale === "zh-TW";
  return {
    managerPlaceholder: zh ? "搜尋租客、單位、電話" : tenants.search,
    privatePlaceholder: tenants.searchPrivate,
    properties: zh ? "單位與物件" : t("i_nav_props"),
    rooms: (n: number) => zh ? `${n} 間` : t("i_room_count", { count: n }),
    endDate: (date: string) => zh ? `租約到 ${date}` : today.renewalDate.replace("{date}", date),
    propertyCount: (n: number) => zh ? `${n} 個物件` : null,
    more: (n: number, group: string) => zh ? `查看全部 ${n} 筆${group}` : today.more.replace("{count}", String(n)),
    noResult: tenants.noResult,
    noResultHint: tenants.noResultHint,
    clearSearch: tenants.clearSearch,
    loading: tenants.loading,
    error: owner.error,
    retry: owner.retry,
    close: t("i_close"),
    archived: archived.archive,
    back: archived.back,
  };
}
