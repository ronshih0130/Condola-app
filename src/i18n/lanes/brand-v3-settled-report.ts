import type { Locale } from "../index";
import { monthName } from "./brand-v3-taipower";

// MGT-236 (adopted, CoS 2026-12-24), hub 07-brand/brand-3.0-1113/stories.md. Money of a move-out settlement in the owner's report: AC7, AC12 and AC15.
// Neither the report nor any notice names the deposit (OWN-25-AC1). Months come as 「12 月」 / "December" and amounts with their currency.
const zh = {
  rent: "{month}租金（退租結算）", utility: "電費（退租結算）", other: "其他費用（退租結算）",
  open: "{property}的退租結算已更正。先前計入的租金尚有 {amount} 未扣回，將從之後的月報扣除，管理費也會一併調整。",
  openNoFee: "{property}的退租結算已更正。先前計入的租金尚有 {amount} 未扣回，將從之後的月報扣除。",
  taken: "{property}的退租結算已更正，此份報表已扣回先前多計入的金額。",
  takenOpen: "{property}的退租結算已更正，此份報表已扣回先前多計入的部分金額。租金尚有 {amount} 未扣回，將從之後的月報扣除，管理費也會一併調整。",
  takenOpenNoFee: "{property}的退租結算已更正，此份報表已扣回先前多計入的部分金額。租金尚有 {amount} 未扣回，將從之後的月報扣除。",
  feeReturned: "管理費退回",
  feePercent: "已確認租金的 {n}%，減去退租結算更正後退回的 {amount}", feeLess: "已減去退租結算更正後退回的 {amount}", feeAfter: "{fee}，減去退租結算更正後退回的 {amount}",
};
const en: typeof zh = {
  rent: "{month} rent (move-out settlement)", utility: "Electricity (move-out settlement)", other: "Other charges (move-out settlement)",
  open: "The move-out settlement for {property} was corrected. {amount} of rent counted earlier is still to be taken back and will be deducted from later reports, with the management fee adjusted to match.",
  openNoFee: "The move-out settlement for {property} was corrected. {amount} of rent counted earlier is still to be taken back and will be deducted from later reports.",
  taken: "The move-out settlement for {property} was corrected. This report takes back the amount that was counted in excess.",
  takenOpen: "The move-out settlement for {property} was corrected. This report takes back part of the amount that was counted in excess. {amount} of rent is still to be taken back and will be deducted from later reports, with the management fee adjusted to match.",
  takenOpenNoFee: "The move-out settlement for {property} was corrected. This report takes back part of the amount that was counted in excess. {amount} of rent is still to be taken back and will be deducted from later reports.",
  feeReturned: "Management fee returned",
  feePercent: "{n}% of confirmed rent, less {amount} returned after the move-out settlement was corrected", feeLess: "Less {amount} returned after the move-out settlement was corrected", feeAfter: "{fee}, less {amount} returned after the move-out settlement was corrected",
};
const copy = { "zh-TW": zh, en };

export type SettledLine = { settled?: "rent" | "utility" | "other"; month?: string };
/** AC7: the row's name; null for any other row. */
export const settledName = (line: SettledLine, locale: Locale) =>
  line.settled ? copy[locale][line.settled].replace("{month}", () => line.month ? monthName(line.month, locale) : "").trim() : null;
/** What an issued report stores for its sentences. `taken`: it also takes something back for this home. */
export type SettledNotes = { settledTaken?: readonly string[] | null; settledOpen?: readonly { property: string; rent: string; fee: boolean; taken?: boolean }[] | null };
/** AC12 and AC15: one sentence for each home with a corrected settlement. A home that is taken back in part has a paragraph of its own. */
export const settledNotes = ({ settledTaken, settledOpen }: SettledNotes, money: (minor: bigint) => string, locale: Locale) => [
  ...(settledTaken ?? []).map(property => copy[locale].taken.replace("{property}", () => property)),
  ...(settledOpen ?? []).map(open => copy[locale][open.taken ? open.fee ? "takenOpen" : "takenOpenNoFee" : open.fee ? "open" : "openNoFee"]
    .replace("{property}", () => open.property).replace("{amount}", () => money(BigInt(open.rent)))),
];
/** AC15: the fee's row when more of the fee comes back than this report charges. */
export const feeReturnedName = (locale: Locale) => copy[locale].feeReturned;
/** AC15: how the fee came about when part of it comes back at other terms. `percent`: this report's own rate. */
export const feeReturnedText = (amount: string, percent: string | null, locale: Locale) =>
  copy[locale][percent === null ? "feeLess" : "feePercent"].replace("{n}", () => percent ?? "").replace("{amount}", () => amount);
/** The same for a fee of two parts (MGT-243): `fee` is its row. */
export const feeReturnedAfter = (fee: string, amount: string, locale: Locale) => copy[locale].feeAfter.replace("{fee}", () => fee).replace("{amount}", () => amount);
