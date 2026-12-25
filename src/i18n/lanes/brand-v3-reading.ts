import type { Locale } from "../index";
import { periodName, periodOf } from "../../lib/bill-period";
import { fill as put } from "./brand-v3-taipower";

const CJK = "[\\u3400-\\u9fff]", literal = (text: string) => text.replace(/[/.*+?^${}()|[\]\\]/g, "\\$&");
/** A period that isn't a calendar month ends in a figure, so it stands apart from the Chinese words around it: 「2026/11/1 至 12/31 已登記」. */
export function fill(text: string, values: Record<string, string>): string {
  return Object.values(values).filter(value => value.includes(" 至 ")).reduce((said, value) => said
    .replace(new RegExp(`(${CJK})(${literal(value)})`, "g"), "$1 $2").replace(new RegExp(`(${literal(value)})(${CJK})`, "g"), "$1 $2"), put(text, values));
}

/** A billed electricity reading is put right in the next month. {year}/{month} from readingMonth(). */
const zh = {
  // Beside an empty field, after a refusal.
  emptyPrev: "請填寫上期度數。", emptyCurr: "請填寫本期度數。",
  billed: "此筆電費已列入帳單，不能再修改。請在下個月的電費登記更正：上期度數沿用本次登記的本期度數，多收或少收的電費會在下期帳單補正。",
  next: "前往下個月的電費登記",
  billedContact: "此筆電費已列入帳單，不能再修改。如需更正，請聯絡租多啦。", contact: "聯絡租多啦",
  // Every part that stands in the way was taken from a deposit. {room} is the room, or the unit let as a whole.
  deducted: "此筆電費已從租客的押金扣抵，目前無法更正。請先在該租客的退租結算按「更正」，移除此筆電費扣款並重新送出。接著更正電費登記，最後再次更正結算，加入更正後的金額並送出。全部完成前，請勿退還押金。",
  toSettlement: "前往{room}的退租結算",
  lower: "本期度數低於上期度數。如果是上次填錯，請在本期度數填入與上期相同的度數，本期電費為 0；等電表超過該度數後，再依實際度數登記。如已更換電表，請將上期度數改為新電表的起始度數。",
  lowerContact: "如差距過大，或租客即將退租，請聯絡租多啦。",
  price: "如果本期度數包含上期的補正，請先將台電帳單金額留空。登記後，如由公司繳台電帳單，請再記入帳單金額。",
  filled: "已帶入上次登記的本期度數。即使上次填錯，也請勿修改，差額會在本期補正。",
  filledOther: "已帶入上次登記的本期度數。租客已不同，請確認是否為本期開始時的度數。",
  source: "上次登記：{month}，{kwh} 度",
  differs: "上期度數與上次登記不同，這期帳單不會接續上次的度數。",
  // MGT-239: one registration has one price. {rooms} names rooms with their saved price: beside the field every one, before 確認登記電費 those with another price than {price}.
  prices: "此戶別各房間的每度電價設定不同：{rooms}。登記時，所有依度數計費的房間都以上方的電價計算。",
  pricesConfirm: "所有依度數計費的房間都以每度 NT${price} 計算。以下房間的設定不同：{rooms}。如果和租客約定的電價不同，請先不要登記，並",
  pricesContact: "聯絡租多啦", pricesEnd: "。", roomPrice: "{room}（NT${price}）", roomNoPrice: "{room}（尚未設定）",
  // MGT-219-AC5: {other} is a month, earlier or later, whose readings overlap these. One sentence per month.
  overlaps: "度數與{other}的電費有部分重疊。",
  overlapsCheck: "如果更換過電表，且度數正確，即可繼續。如果沒有更換，請核對兩個月的度數；如果都正確，請先聯絡租多啦，以免重複收費。",
  // MGT-219: {this} is the month on the page, {other} the other one. AC1.
  order: "{other}的電費已從相同的上期度數登記，再確認會重複收費。",
  orderDo: "請先到{other}的電費登記，將上期度數改為{this}的本期度數，重新試算並確認登記電費，再回來確認{this}。",
  orderNext: "前往{other}的電費登記",
  // AC2: `orderSame` only for the same tenant in both months, `orderOther` only for another one.
  orderBilled: "{other}的帳單已從相同的上期度數計算電費，再確認會重複收費。",
  orderSame: "如果這兩個月是同一位租客，請將{this}的本期度數改為與上期度數相同，讓{this}的電費為 0，再重新試算並確認登記電費。",
  orderOther: "如果租客不同，請勿修改，請聯絡租多啦。",
  // AC3.
  orderEarlier: "{this}試算後，{other}的電費已登記，兩個月的度數重疊，再確認會重複收費。",
  orderEarlierDo: "請將{this}的上期度數改為{other}的本期度數，再重新試算並確認登記電費。",
  // AC4: the later month ends below the earlier one. `restartContact` until a registered month can be voided (MGT-220-AC8).
  restart: "{other}的電費已從相同的上期度數登記，本期度數卻低於{this}。",
  restartContact: "如果更換過電表，且兩個月的度數都正確，請勿修改，請聯絡租多啦。",
  restartBilled: "{other}的電費已列入帳單，請勿修改，請聯絡租多啦。",
  restartEarlier: "{this}試算後，{other}的電費已登記，{this}的本期度數卻低於{other}。",
  restartAgain: "如果更換過電表，且兩個月的度數都正確，請重新試算並確認登記電費。",
  restartCheck: "如果沒有更換電表，請核對兩個月的度數。",
};
const en: typeof zh = {
  emptyPrev: "Please enter the previous reading.", emptyCurr: "Please enter the current reading.",
  billed: "This electricity is already on a bill and can't be changed. Correct it in next month's registration: keep this month's current reading as the previous reading, and the next bill makes up the difference.",
  next: "Go to next month's registration",
  billedContact: "This electricity is already on a bill and can't be changed. To correct it, contact Condola support.", contact: "Contact Condola support",
  deducted: "Part of this electricity was deducted from a tenant's security deposit, so it can't be corrected yet. First choose “Correct” in that tenant's move-out settlement, remove the electricity deduction and send it again. Then correct the registration. Finally, correct the settlement again, add the corrected amount and send it. Don't refund the security deposit until all of this is done.",
  toSettlement: "Go to the move-out settlement for {room}",
  lower: "The current reading is below the previous one. If the last one was entered wrong, enter the same number as the previous reading, so this month's electricity is 0. Register the real reading once the meter has passed it. If the meter was replaced, change the previous reading to the new meter's starting number.",
  lowerContact: "If the difference is very large or the tenant is about to leave, contact Condola support.",
  price: "If this month includes a correction, leave the Taipower amount empty. After registering, enter the bill if the company pays it.",
  filled: "Filled in from the last registered reading. Keep it even if it was wrong, so the difference is made up.",
  filledOther: "Filled in from the last registered reading. The tenant is different now, so check that this was the reading at the start of this month.",
  source: "Last registered: {month}, {kwh} kWh",
  differs: "This differs from the last registered reading, so this bill won't continue from it.",
  prices: "The rooms in this unit have different rates per kWh: {rooms}. This registration charges every metered room at the rate above.",
  pricesConfirm: "Every metered room is charged at NT${price} per kWh. These rooms are set differently: {rooms}. If you agreed on different rates with your tenants, don't register yet. Please ",
  pricesContact: "contact Condola support", pricesEnd: ".", roomPrice: "{room} (NT${price})", roomNoPrice: "{room} (not set)",
  overlaps: "These readings partially overlap those registered for {other}.",
  overlapsCheck: "If the meter was replaced and the readings are correct, you can continue. If it wasn't, check the readings of both months. If both are correct, contact Condola support first, so that nothing is charged twice.",
  order: "{other} is already registered from the same previous reading. Confirming would charge the same electricity twice.",
  orderDo: "First open the {other} registration, change its previous reading to {this}'s current reading, review it and confirm it. Then come back and confirm {this}.",
  orderNext: "Go to the {other} registration",
  orderBilled: "The {other} bill already charges electricity from the same previous reading. Confirming would charge it twice.",
  orderSame: "If both months have the same tenant, change {this}'s current reading to the same number as its previous reading, so {this}'s electricity is 0. Then review and confirm again.",
  orderOther: "If the tenants are different, don't change anything and contact Condola support.",
  orderEarlier: "After {this} was reviewed, {other} was registered. The readings of the two months overlap, so confirming would charge the same electricity twice.",
  orderEarlierDo: "Change {this}'s previous reading to {other}'s current reading. Then review and confirm again.",
  restart: "{other} is already registered from the same previous reading, but its current reading is lower than {this}'s.",
  restartContact: "If the meter was replaced and both months are right, don't change anything and contact Condola support.",
  restartBilled: "The electricity for {other} is already on a bill. Don't change anything and contact Condola support.",
  restartEarlier: "After {this} was reviewed, {other} was registered, and {this}'s current reading is lower than {other}'s.",
  restartAgain: "If the meter was replaced and both months are right, review and confirm again.",
  restartCheck: "If the meter wasn't replaced, check the readings of both months.",
};

export type ReadingCopy = typeof zh;
export const readingCopy = (locale: Locale): ReadingCopy => locale === "en" ? en : zh;
/** 「2026 年 11 月」 / "November 2026", from a period's word (lib/bill-period.ts). Any other period than a month by its days. */
export const readingMonth = (month: string, locale: Locale) => month.includes("/") ? periodName(periodOf(month), locale) : locale === "en"
  ? new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`))
  : `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`;

/** 電費登記 charges every room it reads one price. Null when their saved prices are the same; an empty one beside a price is another one.
 * 平均分攤 splits the bill and has no price. `price`: what the 試算 used, once it is fixed. */
export function roomPricesNote(locale: Locale, spaces: { space_label: string; method: string | null; rate: string | null }[], price?: number): string | null {
  const c = readingCopy(locale), rooms = spaces.filter(space => space.method !== "even").map(space => ({ room: space.space_label, saved: space.rate === null ? null : Number(space.rate) }));
  if (new Set(rooms.map(({ saved }) => saved)).size < 2) return null;
  const named = rooms.filter(({ saved }) => price === undefined || saved !== price).map(({ room, saved }) => saved === null ? put(c.roomNoPrice, { room }) : put(c.roomPrice, { room, price: String(saved) }));
  return put(price === undefined ? c.prices : c.pricesConfirm, { rooms: named.join(locale === "en" ? ", " : "、"), ...(price !== undefined && { price: String(price) }) });
}
