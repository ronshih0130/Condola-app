import { Fragment, type ComponentProps } from "react";
import { ManagementEmptyState } from "@/components/management-empty-state";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "@/components/link";
import { connection } from "next/server";
import { j32Copy } from "@/i18n/lanes/brand-v3-j32";
import { makeT } from "@/i18n";
import { archiveCopy } from "@/i18n/record-archive";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { actionPrepareUtility, actionVoidUtility } from "@/server/actions";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { brandV3ReadForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { UtilitiesV4 } from "@/components/v4/utilities";
import { PendingSubmit, UtilityConfirmForm } from "@/components/utility-confirm";
import { UtilityUnitSelect } from "@/components/utility-unit-select";
import { signedMoney } from "@/server/format";
import { monthDay } from "@/server/utility-post";
import { monthBounds, taipeiToday, toMinor } from "@/server/money";
import { can } from "@/server/perms";
import { listUtilityBoard, registeredElectricityGoesTo, utilityRunDetail } from "@/server/utility-posting";
import { getSession } from "@/server/session";
import { TaipowerChoice } from "@/components/v3/m/utilities/taipower-form";
import { TaipowerPanel } from "@/components/v3/m/utilities/taipower-panel";
import { taipowerCopy } from "@/i18n/lanes/brand-v3-taipower";
import { expenseCorrectStaffCopy } from "@/i18n/lanes/brand-v3-expense-correct-staff";
import { taipowerView, type TaipowerEffect } from "@/server/taipower-bill";
import { olderText } from "@/server/expense-correction-view";
import { readExpenseCorrections, unpaidBillFor } from "@/server/statement-corrections";
import type { Session } from "@/server/types";
import { actionRecordTaipowerBill } from "@/server/taipower-action";
import { ElectricityFields, type FieldValues, type SplitKind } from "@/components/v3/m/utilities/electricity-fields";
import { againCopy } from "@/i18n/lanes/brand-v3-electricity-again";
import { ReadingOverlap, ReadingRefusal, readingRefusal } from "@/components/v3/m/utilities/reading-refusal";
import { fill, readingCopy, readingMonth } from "@/i18n/lanes/brand-v3-reading";
import { plainRate, roomRateCopy } from "@/i18n/lanes/brand-v3-room-rate";
import { readingView } from "@/server/utility-last-reading";
import { electricityReview, openElectricity, typedElectricity } from "@/server/utility-correction";
import { takenDays } from "@/server/utility-taken-days";
import { billDaysCopy, longBillText, takenBillText, takenDaysText } from "@/i18n/lanes/brand-v3-bill-days";
import { electricityPeriodLabel, isDay, periodKey } from "@/lib/bill-period";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

function utilityStatusLabel(t: (key: string) => string, status: string | undefined) {
  if (status === "posted") return t("i_utility_posted");
  if (status === "pending_repost") return t("i_utility_pending");
  if (status === "void") return t("i_utility_voided");
  return t("i_utility_draft");
}

const dayWords = (part: { from: string; to: string; days: number }) => ({ from: monthDay(part.from), to: monthDay(part.to), n: String(part.days) });

function utilityMonth(raw: string | undefined) {
  const today = taipeiToday().slice(0, 7);
  if (!raw || !/^\d{4}-\d{2}$/.test(raw)) return today;
  const month = Number(raw.slice(5));
  if (!Number.isInteger(month) || month < 1 || month > 12) return today;
  return raw;
}

function utilityHref(query: Record<string, string | number | undefined>) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const text = params.toString();
  return text ? `/m/rent/utilities?${text}` : "/m/rent/utilities";
}

function methodLabel(t: (key: string) => string, method: string | null) {
  if (method === "even") return t("s_ecf0e25");
  if (method === "by_reading") return t("i_elec_reading");
  if (method === "submeter") return t("s_9f8b19c");
  return t("i_elec_unset");
}

function readingValue(value: number | null | undefined) {
  return value == null || Number.isNaN(value) ? "" : String(value);
}

export default async function UtilityPostingPage({
  searchParams,
}: {
  searchParams: Promise<{ unit?: string; run?: string; error?: string; saved?: string; page?: string; month?: string; bill?: string; kwh?: string; runPage?: string; historyUnit?: string; rate?: string; typed?: string | string[]; review?: string; again?: string; meters?: string; from?: string; to?: string; billFrom?: string; billTo?: string; billAmount?: string; held?: string; open?: string }>;
}) {
  await requireCurrentConsent(undefined, "page");
  await connection();
  const session = await getSession();
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const params = await searchParams;
  const month = utilityMonth(params.month);
  const period = monthBounds(month);
  const page = Number(params.page ?? "1");
  const runPage = Number(params.runPage ?? "1");
  const v3 = await brandV3ReadForOrg(session.orgId);
  const opened = params.run ? await utilityRunDetail(session, params.run) : null;
  // 3.0: the unit the address names, on whichever page of the list it is. Never another one in its place.
  const asked = v3 ? opened?.run.unit_id ?? params.unit : undefined;
  const board = await listUtilityBoard(session, period.start, period.end, Number.isInteger(page) ? page : 1, undefined, Number.isInteger(runPage) ? runPage : 1, params.historyUnit, asked);
  const canPost = can(session, "leases.edit"), v4 = v3 && await pageBrandV4(session.orgId);
  const units = new Map<string, { id: string; propertyId: string; label: string; currency: string; rate: string; spaces: typeof board.spaces }>();
  for (const space of board.spaces) {
    const current = units.get(space.unit_id) ?? {
      id: space.unit_id,
      propertyId: space.property_id,
      label: `${space.property_name} · ${space.unit_label}`,
      currency: space.currency,
      rate: space.rate ?? "",
      spaces: [],
    };
    if (!current.rate && space.rate) current.rate = space.rate;
    current.spaces.push(space);
    units.set(space.unit_id, current);
  }
  const resultUnit = opened?.run;
  if (resultUnit && !units.has(resultUnit.unit_id)) {
    units.set(resultUnit.unit_id, {
      id: resultUnit.unit_id,
      propertyId: resultUnit.property_id,
      label: `${resultUnit.property_name} · ${resultUnit.unit_label}`,
      currency: resultUnit.currency,
      rate: "",
      spaces: [],
    });
  }
  const selected = (resultUnit ? units.get(resultUnit.unit_id) : undefined) ?? (params.unit ? units.get(params.unit) : undefined) ?? (asked || v4 ? undefined : [...units.values()][0]);
  // MGT-220: a month that is registered shows its registration, however the page was opened.
  // MGT-198-AC4c: days that were refused stay in the form they were typed in, whatever is registered in that month.
  const refusedDays = v3 && params.error && !params.run && params.unit === selected?.id && params.from !== undefined && params.to !== undefined ? { start: params.from, end: params.to } : undefined;
  const open = v3 && !opened && selected ? await openElectricity(session, selected.id, month, refusedDays) : null;
  const registration = opened ?? (open?.id ? await utilityRunDetail(session, open.id) : null);
  // A month with only a 試算, chosen again: its form opens with what was typed for it. A blank one could be registered without the bill. The
  // result isn't shown: it stands as it was at that 試算. After a refusal, what was typed last stands in the form instead.
  const kept = v3 && canPost && selected && !registration && !params.error && open ? await typedElectricity(session, selected.id, open.period) : null;
  const savedRun = params.saved === "posted" && registration?.run.status === "posted" ? registration.run.id : null;
  const goesTo = savedRun ? await registeredElectricityGoesTo(session, savedRun) : null;
  const correctionDetail = registration && (registration.run.status === "posted" || registration.run.status === "pending_repost") ? registration : null;
  const formSpaces = correctionDetail ? correctionDetail.correctionSpaces : selected?.spaces ?? [];
  const canPrepare = !!selected && (correctionDetail ? correctionDetail.correctionAvailable : selected.spaces.length > 0);
  const money = (minor: number, currency: string) => signedMoney(minor, currency, session.locale, v2);
  // MGT-198, 3.0 only: null keeps this page as it was.
  // MGT-220: a correction that was worked out and isn't confirmed. Nothing of it is registered yet.
  const review = v3 && canPost && correctionDetail ? await electricityReview(session, correctionDetail.run.id, params.review) : null;
  const detail = review?.detail ?? registration;
  const taipower = selected ? await taipowerView(session, selected.propertyId, registration?.run.id ?? null) : null;
  const tc = taipowerCopy(session.locale);
  const unanswered = params.error === "errors.taipowerPayer" && taipower?.payer === null;
  const statusLabel = utilityStatusLabel(t, review ? undefined : registration?.run.status);
  const formPeriod = registration
    ? { start: registration.run.period_start, end: registration.run.period_end }
    : kept?.period ?? open?.period ?? period;
  // 3.0 only, as above: the figures to continue from, what was typed, and the way on after a refusal.
  // What was typed goes back only into the form it was typed in: the same unit and month.
  // And only after a refusal: a link on its own puts nothing into the form.
  const typedHere = !!params.error && (!v3 || (params.unit === selected?.id && (refusedDays ? !correctionDetail || params.error === "errors.utilityAgain" : params.month === formPeriod.start.slice(0, 7))));
  const reading = selected ? await readingView(session, { unitId: selected.id, spaceIds: formSpaces.map((space) => space.space_id), month: registration || (isDay(formPeriod.start) && isDay(formPeriod.end) && formPeriod.end >= formPeriod.start) ? periodKey(formPeriod) : month, error: params.error, reviewed: review?.inputs, ...(typedHere ? { typed: params.typed, rate: params.rate } : {}) }) : null;
  // 3.0: the empty field is named. 「請輸入金額」 names no field of this form. A row with one of its two figures first: that one is certain.
  const refusedAmount = v3 && typedHere && params.error === "errors.amount", kind: SplitKind = formSpaces.every((space) => space.method === "even") ? "even" : formSpaces.every((space) => space.space_id === selected?.id) ? "whole" : "rooms";
  const noRate = refusedAmount && kind === "even" && params.rate !== undefined && !params.rate.trim();
  const typedRows = Object.entries(reading?.typed ?? {}), emptyRow = typedRows.find(([, row]) => !row.prev !== !row.curr) ?? typedRows.find(([, row]) => !row.prev && !row.curr);
  // MGT-241: each room without a price is named too.
  const unpriced = new Set(refusedAmount && kind !== "even" ? typedRows.flatMap(([id, row]) => (row.rate !== undefined && !plainRate(row.rate) ? [id] : [])) : []);
  const empty = refusedAmount && !noRate && emptyRow ? `${emptyRow[1].prev ? "curr" : "prev"}:${emptyRow[0]}` : null;
  // The parts that the refusal named, as they are now: a settlement that was sent again without the deduction no longer stands in the way.
  const held = v3 && params.held ? params.held.split(",") : null;
  const deposits = held && (registration?.lines ?? []).flatMap((line) => line.lease_id && line.deductedFromDeposit && held.includes(line.id) ? [{ leaseId: line.lease_id, room: line.space_label }] : []);
  const rc = readingCopy(session.locale);
  // Any month a registration covers opens it, and stays the chosen one.
  const covered = registration && params.month === month && registration.run.period_start <= period.end && registration.run.period_end >= period.start;
  const monthValue = (covered ? period.start : registration?.run.period_start ?? period.start).slice(0, 7), periodValue = registration ? periodKey(formPeriod) : monthValue;
  // The refusal beside the two days, and the one of 「記入台電帳單」 in place of the general sentence.
  const taken = selected && refusedDays && params.error === "errors.utilityOverlap" ? (await takenDays(session, selected.id, refusedDays))?.registered : null;
  const takenBill = v3 && selected && params.error === "errors.taipowerBillExists" && params.billFrom && params.billTo ? (await takenDays(session, selected.id, { start: params.billFrom, end: params.billTo }))?.bill : null;
  const bdc = billDaysCopy(session.locale);
  const wrongDays = !refusedDays ? null : params.error === "errors.billDaysOrder" ? bdc.order : params.error === "errors.billDaysLong" ? longBillText(session.locale)
    : params.error === "errors.date" ? t("i_date_invalid") : taken ? takenDaysText(session.locale, taken, formSpaces.every((space) => space.method === "even") ? "even" : taken.rest) : null;
  const billSentence = takenBill?.kind === "first" || takenBill?.kind === "all" ? takenBillText(session.locale, takenBill.days) : null;
  const ec = againCopy(session.locale);
  const again = (typedHere ? params.again : undefined) ?? review?.again;
  const registered = v3 ? correctionDetail : null;
  // As it is today: its cost can have been corrected or voided on 支出.
  const registeredBill = registered && registered.correctionBillMajor !== null ? toMinor(Number(registered.correctionBillMajor)) : null;
  const kindKey = kind === "whole" ? "Whole" as const : kind === "rooms" ? "Rooms" as const : "Even" as const;
  // 4.0: 確認登記電費 was refused, so the address has no figures: the form keeps those of the 試算, never the registered ones it was to replace.
  const reviewed = review && (!params.error || (v4 && params.bill === undefined && params.kwh === undefined && params.typed === undefined)) ? review : null;
  const typedFields: FieldValues = reviewed ? {
    bill: readingValue(reviewed.typed.billTotalMajor), total: readingValue(reviewed.typed.totalKwh),
    ...Object.fromEntries(reviewed.typed.readings.flatMap((row) => [[`prev:${row.spaceId}`, readingValue(row.previousKwh)], [`curr:${row.spaceId}`, readingValue(row.currentKwh)], [`rate:${row.spaceId}`, plainRate(row.rateMajor ?? reviewed.typed.rateMajor)]])),
  } : {
    ...(typedHere && params.bill !== undefined && { bill: params.bill }), ...(typedHere && params.kwh !== undefined && { total: params.kwh }),
    ...Object.fromEntries(Object.entries(reading?.typed ?? {}).flatMap(([id, row]) => [[`prev:${id}`, row.prev], [`curr:${id}`, row.curr], ...(row.rate === undefined ? [] : [[`rate:${id}`, row.rate]])])),
  };
  const fields = formSpaces.map((space) => {
    const prior = registration?.lines.find((line) => (line.room_id ?? registration.run.unit_id) === space.space_id);
    const saved = correctionDetail?.correctionSpaces.find((item) => item.space_id === space.space_id);
    const last = reading?.last[space.space_id], before = kept?.readings.get(space.space_id);
    // MGT-241: the price it was registered with, or typed for this bill, and otherwise the room's own.
    const own = selected?.spaces.find((item) => item.space_id === space.space_id)?.rate, rate = plainRate(registration ? saved?.rate ?? prior?.rateMajor : (kept?.priced ? before?.rateMajor : null) ?? own);
    return { space, last, rate, unset: !plainRate(own), kwh: String(saved?.kwh ?? prior?.usage ?? ""),
      prev: readingValue(saved?.previousKwh ?? prior?.previousKwh ?? before?.previousKwh ?? (registration || last?.blank ? null : last?.kwh)), curr: readingValue(saved?.currentKwh ?? prior?.currentKwh ?? before?.currentKwh) };
  });
  // 平均分攤 in 3.0, and every split outside it: the form has one price. MGT-241: in 3.0 each room that is read has its own, in its row.
  const rate = reading?.rate ?? (v4 && reviewed ? String(reviewed.detail.rateMajor) : null) ?? (registration ? String(registration.rateMajor) : kept?.priced && fields[0] ? plainRate(kept.readings.get(fields[0].space.space_id)?.rateMajor) : selected?.rate ?? "");
  const head = selected ? <>
          <div className="row wrap" data-testid="utility-method" style={{ gap: 16, alignItems: "center", background: "#F6EEE6", borderRadius: 10, padding: "10px 14px" }}>
            <span>{t("i_split")}：<b>{methodLabel(t, formSpaces[0]?.method ?? null)}</b></span>
            {v3 && kind !== "even" ? null : <span className="row" style={{ gap: 16, alignItems: "center" }}><span style={{ whiteSpace: "nowrap" }}>{t("i_rate")}：<b>NT$</b></span>
              <input className="inp" name="rate" data-testid="utility-rate" inputMode="decimal" defaultValue={rate} style={{ maxWidth: 120 }} /></span>}
            <Link href={`/m/properties/${selected.propertyId}/edit`} style={{ marginLeft: "auto" }}>{t("i_utility_settings")}</Link>
          </div>
          <h3 style={{ marginTop: 16 }}>{t("i_utility_section_bill")}</h3>
          {taipower && !correctionDetail ? taipower.payer ? (
            <p data-testid="taipower-answer">{tc.question} <b>{tc[taipower.payer]}</b></p>
          ) : <TaipowerChoice copy={tc} refused={unanswered} /> : null}
  </> : null;
  // The form's figures, answers and words, for 3.0 and 4.0 alike.
  const form: Omit<ComponentProps<typeof ElectricityFields>, "head"> | null = !v3 ? null : {
    locale: session.locale, copy: ec, kind, support: <a href="mailto:service@condola.app">{rc.contact}</a>, again: again === "correct" || again === "second" ? again : null, refused: params.error === "errors.utilityAgain",
    days: correctionDetail ? null : { from: formPeriod.start, to: formPeriod.end, fromLabel: tc.from, toLabel: tc.to, help: bdc.help, wrong: wrongDays },
    labels: { bill: t("i_bill_total"), total: t("i_utility_total_kwh"), rooms: t("i_utility_section_rooms"), evenHelp: t("i_utility_even_help"), prev: t("i_utility_prev_kwh"), curr: t("i_utility_curr_kwh") },
    registered: registered && fill(registeredBill === null ? ec.registeredNoBill : ec.registered, { month: readingMonth(periodValue, session.locale), bill: money(registeredBill ?? 0, registered.run.currency),
      tenants: money(registered.lines.reduce((sum, line) => line.bearer === "tenant" ? sum + Number(line.amount) : sum, 0), registered.run.currency) }),
    sums: reading?.sums ? fill(ec[`later${kindKey}`], { month: readingMonth(reading.sums, session.locale) }) : null,
    one: typedHere && params.meters !== undefined ? params.meters !== "2" : review ? !review.typed.twoMeters : reading?.one === true,
    values: { bill: (registered ? registered.correctionBillMajor : (registration ?? kept)?.typed?.billMajor) ?? "", total: readingValue(registered ? registered.correctionTotalKwh : (registration ?? kept)?.typed?.totalKwh),
      ...Object.fromEntries(fields.flatMap(({ space, prev, curr, rate }) => [[`prev:${space.space_id}`, prev], [`curr:${space.space_id}`, curr], [`rate:${space.space_id}`, rate]])) },
    typed: typedFields, empty, asks: { prev: rc.emptyPrev, curr: rc.emptyCurr },
    spaces: fields.map(({ space, last, kwh, unset }) => ({ id: space.space_id, name: space.space_label, label: `${space.space_label} · ${space.tenant || t("i_vacant")} · ${methodLabel(t, space.method)}`, kwh,
      rate: { href: `/m/units/${space.space_id === selected?.id ? "whole" : "room"}/${space.space_id}`, unset, last: plainRate(reading?.lastRates?.[space.space_id]) || null, missing: unpriced.has(space.space_id) },
      last: last ? { kwh: last.kwh, sums: last.sums === true, source: fill(rc.source, { month: readingMonth(last.month, session.locale), kwh: String(last.kwh) }),
        filled: correctionDetail || last.blank ? null : last.sameTenant ? rc.filled : rc.filledOther, differs: rc.differs } : null })),
  };
  const formKey = v3 && selected ? `${selected.id} ${formPeriod.start} ${registration?.run.id ?? kept?.id ?? ""} ${review?.id ?? ""} ${params.saved ?? ""} ${params.error ?? ""}` : undefined;
  const unconfirmed = canPost && detail && detail.run.status !== "void" && detail.run.status !== "posted" ? detail : null;
  const checks = unconfirmed ? <>
    {unconfirmed.lines.filter((line, index, all) => all.findIndex((other) => other.room_id === line.room_id) === index).map((line) => {
      const id = line.room_id ?? unconfirmed.run.unit_id;
      const last = reading?.last[id], overlaps = reading?.overlaps?.[id];
      // Only a whole unit's own reading can be the sum of two meters.
      const differs = (last && (line.room_id || !!last.sums === !!unconfirmed.twoMeters) && line.previousKwh !== null && line.previousKwh !== last.kwh) || reading?.below?.includes(id);
      return <Fragment key={line.id}>
        {differs ? <p className="alert warn" data-testid="reading-differs">{line.space_label}：{rc.differs}</p> : null}
        {overlaps ? <ReadingOverlap locale={session.locale} label={line.space_label} months={overlaps} /> : null}
      </Fragment>;
    })}
  </> : null;
  const said = noRate || empty || unpriced.size > 0 || unanswered || wrongDays || billSentence || (v3 && (readingRefusal(params.error) || (registered && params.error === "errors.utilityAgain"))) ? undefined : params.error;
  const refusal = v3 ? <ReadingRefusal locale={session.locale} error={params.error} billed={reading?.billed ?? null} order={reading?.order} unit={selected ?? null}
    deposits={deposits} opensSettlements={can(session, "pay.record")}
    rooms={formSpaces.filter((space) => space.space_id !== selected?.id && reading?.order?.spaces.includes(space.space_id)).map((space) => space.space_label)} /> : null;
  const savedText = savedRun ? (goesTo ? j32Copy(session.locale).registered[goesTo] : t("i_utility_saved")) : null;
  const correct = async () => (review || !detail || !taipower?.effect ? null : await correctBill(session, detail.run, taipower.effect));
  const typedBill = params.error && params.billFrom !== undefined ? { amount: params.billAmount ?? "", from: params.billFrom, to: params.billTo ?? "" } : undefined;
  if (v4) {
    const editable = canPost && canPrepare && selected ? selected : null, effect = (review ?? taipower)?.effect ?? null;
    // Why a reading was refused stands under its room, where it is changed. Without such a room it stays above.
    const lower = params.error === "errors.utilityLower" ? typedRows.find(([, row]) => row.prev && row.curr && Number(row.curr) < Number(row.prev))?.[0] : undefined;
    const refusedRoom = editable && kind !== "even" ? formSpaces.find((space) => space.space_id === lower || reading?.order?.spaces.includes(space.space_id))?.space_id : undefined;
    const home = selected?.spaces[0] ?? resultUnit;
    // One refusal about several rooms names them all; about one room, the row above names it.
    const several = params.error === "errors.utilityOrder" && (reading?.order?.spaces.length ?? 0) > 1;
    const here = (part?: "edit" | "void") => `${utilityHref({ run: params.run, unit: selected?.id, month: monthValue, review: review?.id, open: part })}${part === "edit" ? "#utility-edit" : ""}`;
    const listed = (at: { page?: number; runPage?: number }) => utilityHref({ month, historyUnit: params.historyUnit, ...at });
    return <UtilitiesV4 locale={session.locale} money={money} units={[...units.values()].map((unit) => ({ id: unit.id, label: unit.label }))} chosen={selected && home ? { id: selected.id, property: home.property_name, unit: home.unit_label } : null} month={monthValue} period={isDay(formPeriod.start) && isDay(formPeriod.end) && formPeriod.end >= formPeriod.start ? formPeriod : period} canPost={canPost}
      pages={{ back: board.page > 1 ? listed({ page: board.page - 1 }) : null, next: board.hasMore ? listed({ page: board.page + 1 }) : null }}
      runs={{ rows: board.runs, href: (run) => utilityHref({ run: run.id, unit: run.unit_id, month: run.period_start.slice(0, 7), historyUnit: params.historyUnit }),
        back: board.runPage > 1 ? listed({ runPage: board.runPage - 1 }) : null, next: board.runHasMore ? listed({ runPage: board.runPage + 1 }) : null }}
      empty={<ManagementEmptyState session={session} page="UTIL" />} billed={params.error === "errors.utilityBilled" && !deposits} archived={canPost && correctionDetail && !canPrepare ? archiveCopy(session.locale).unavailable : null}
      answer={[params.run, params.review, params.saved, params.error].join(" ")}
      notices={!billSentence && !said && (refusedRoom || !readingRefusal(params.error)) ? null : <>{billSentence ? <div className="alert bad" role="alert" data-testid="taipower-bill-taken">{billSentence}</div> : null}<ErrorBanner t={t} error={said} />{refusedRoom ? null : refusal}</>}
      saved={savedText ?? (params.saved === "void" ? t("i_utility_voided") : null)} editing={params.open === "edit" || !!refusedRoom} voiding={!!unconfirmed && params.open === "void"} here={here}
      form={editable && form ? { key: formKey!, action: actionPrepareUtility, method: methodLabel(t, formSpaces[0]?.method ?? null), noRate, settings: `/m/properties/${editable.propertyId}/edit`,
        hidden: { unitId: editable.id, ...(correctionDetail && { sourceRunId: correctionDetail.run.id, periodStart: formPeriod.start, periodEnd: formPeriod.end }) },
        // 「5」, not the 「5.0000」 that is saved: the same number.
        rate: /^\d+\.\d*$/.test(rate) ? rate.replace(/\.?0*$/, "") : rate,
        payer: taipower && !correctionDetail ? taipower.payer ? <dl key="payer" className="b4-facts" data-testid="taipower-answer"><div><dt>{tc.question}</dt><dd>{tc[taipower.payer]}</dd></div></dl> : <TaipowerChoice key="payer" copy={tc} refused={unanswered} /> : null,
        fields: { ...form, labels: { ...form.labels, rooms: form.labels.rooms.replace(/^\d\s+/, "") }, spaces: form.spaces.map((space, index) => ({ ...space, label: fields[index].space.tenant || t("i_vacant") })), refusal: refusedRoom ? { id: refusedRoom, says: several ? refusal : <div className="b4-power-own">{refusal}</div> } : null } } : null}
      result={detail ? { detail, review, status: statusLabel, effect, correct: await correct(), typed: typedBill, record: actionRecordTaipowerBill, discard: actionVoidUtility, checks, sent: review?.id ?? detail.review, month: (detail.run.period_start || monthValue).slice(0, 7) } : null} />;
  }
  // MGT-241-AC5: 公共用電 without a price. With a bill its cost is in 帳單差額.
  const unpricedInBill = !!detail?.adjustments.publicUnpriced && detail.correctionBillMajor !== null;
  return (
    <>
      <PageHeader title={t("i_utility_title")} crumb={<Link href="/m/rent">{t("i_rentroll_title")}</Link>} />
      {taipower || v3 ? <link rel="stylesheet" href="/brand/v3/taipower.css" /> : null}
      {noRate ? <div className="alert bad" role="alert" data-testid="utility-incomplete" style={{ marginBottom: 12 }}>{t("i_field_incomplete", { field: t("i_rate") })}</div> : null}
      {billSentence ? <div className="alert bad" role="alert" data-testid="taipower-bill-taken">{billSentence}</div> : null}
      <ErrorBanner t={t} error={said} />
      {refusal}
      {savedRun ? <div className="alert ok" data-testid="utility-saved">{savedText}</div> : null}
      {params.saved === "void" ? <div className="alert ok">{t("i_utility_voided")}</div> : null}
      <p className="small">{t("i_utility_hint")}</p>
      <form method="get" action="/m/rent/utilities" className="card pad" data-testid="utility-month-form" style={{ maxWidth: 760 }}>
        <div className="grid2">
          <div className="fg">
            <label className="f" htmlFor="utility-unit">{t("i_property_name")}</label>
            <UtilityUnitSelect
              units={[...units.values()].map((unit) => ({ id: unit.id, label: unit.label }))}
              selectedId={selected?.id ?? ""}
            />
          </div>
          <div className="fg">
            <label className="f" htmlFor="utility-month">{t("i_utility_month")}</label>
            <input id="utility-month" className="inp" type="month" name="month" data-testid="utility-month" key={monthValue} defaultValue={monthValue} />
          </div>
        </div>
        <p className="small" data-testid="utility-period">{formPeriod.start} – {formPeriod.end}</p>
        <button className="btn sm" type="submit">{t("i_utility_month_apply")}</button>
      </form>
      {units.size === 0 ? <ManagementEmptyState session={session} page="UTIL" /> : null}
      {board.page > 1 || board.hasMore ? (
        <div className="row" style={{ margin: "8px 0" }}>
          {board.page > 1 ? (
            <Link className="btn sm" href={utilityHref({ month, unit: selected?.id, page: board.page - 1 })}>
              {t("i_utility_prev")}
            </Link>
          ) : null}
          {board.hasMore ? (
            <Link className="btn sm" href={utilityHref({ month, unit: selected?.id, page: board.page + 1 })}>
              {t("i_utility_next")}
            </Link>
          ) : null}
        </div>
      ) : null}
      {canPost && correctionDetail && !canPrepare && <p role="status">{archiveCopy(session.locale).unavailable}</p>}
      {canPost && selected && canPrepare ? (
        <form className="card pad" action={actionPrepareUtility} style={{ maxWidth: 760 }} data-testid="utility-form" key={formKey}>
          <input type="hidden" name="unitId" value={selected.id} />
          {correctionDetail && <input type="hidden" name="sourceRunId" value={correctionDetail.run.id} />}
          {v3 && !correctionDetail ? null : <><input type="hidden" name="periodStart" value={formPeriod.start} />
          <input type="hidden" name="periodEnd" value={formPeriod.end} /></>}
          {form ? <ElectricityFields {...form} head={head} /> : <>
          {head}
          <div className="grid2">
            <div className="fg">
              <label className="f">{t("i_bill_total")}</label>
              <input className="inp" name="billTotal" data-testid="utility-bill" inputMode="decimal" defaultValue={(typedHere ? params.bill : undefined) ?? (correctionDetail ? correctionDetail.correctionBillMajor ?? "" : "")} />
            </div>
            <div className="fg">
              <label className="f">{t("i_utility_total_kwh")}</label>
              <input className="inp" name="totalKwh" data-testid="utility-total-kwh" inputMode="decimal" defaultValue={(typedHere ? params.kwh : undefined) ?? (correctionDetail ? readingValue(correctionDetail.correctionTotalKwh) : "")} />
            </div>
          </div>
          {formSpaces.length > 0 && formSpaces.every((space) => space.method === "even") ? (
            <p className="small">{t("i_utility_even_help")}</p>
          ) : (
            <>
              <h3>{t("i_utility_section_rooms")}</h3>
              {fields.map(({ space, kwh, prev, curr }) => (
                  <div className="fg" key={space.space_id}>
                    <label className="f">
                      {space.space_label} · {space.tenant || t("i_vacant")} · {methodLabel(t, space.method)}
                    </label>
                    <input type="hidden" name="spaceId" value={space.space_id} />
                    <input type="hidden" name="kwh" value={kwh} />
                    <div className="grid2">
                      <input
                        className="inp"
                        name="prevKwh"
                        data-testid={`kwh-prev-${space.space_label}`}
                        inputMode="decimal"
                        defaultValue={prev}
                        placeholder={t("i_utility_prev_kwh")}
                        aria-label={`${space.space_label} ${t("i_utility_prev_kwh")}`}
                      />
                      <input
                        className="inp"
                        name="currKwh"
                        data-testid={`kwh-curr-${space.space_label}`}
                        inputMode="decimal"
                        defaultValue={curr}
                        placeholder={t("i_utility_curr_kwh")}
                        aria-label={`${space.space_label} ${t("i_utility_curr_kwh")}`}
                      />
                    </div>
                  </div>
              ))}
            </>
          )}
          </>}
          <div className="row" style={{ justifyContent: "flex-end", marginTop: 12 }}>
            <PendingSubmit label={t("i_utility_preview")} pendingLabel={t("i_utility_working")} testId="utility-preview" />
          </div>
        </form>
      ) : null}
      {detail ? (
        <div className="card" style={{ marginTop: 16 }} data-testid="utility-review" key={`${detail.run.id}-${detail.run.status}-${params.saved ?? ""}-${review?.id ?? ""}`}>
          <div className="hd">
            <h3>{t("i_utility_section_result")}</h3>
            <span className="chip" data-testid="utility-status">{statusLabel}</span>
          </div>
          {review ? null : detail.run.status === "posted" ? (
            <div className="alert ok" data-testid="utility-posted-lock">{t("i_utility_posted_locked")}</div>
          ) : detail.run.status === "pending_repost" ? (
            <p className="small" data-testid="utility-repost">{t("i_utility_repost")}</p>
          ) : null}
          {detail.adjustments.publicKwhMilli < 0 ? (
            <div className="alert warn" data-testid="utility-public-warn">{t("i_utility_public_warn")}</div>
          ) : null}
          {detail.adjustments.billGapWarn ? (
            <div className="alert warn" data-testid="utility-gap-warn">{t("i_utility_gap_warn")}</div>
          ) : null}
          <table className="t">
            <tbody>
              {detail.lines.map((line) => line.empty ? line.empty.map((gap) => (
                <tr key={`${line.id}-${gap.from}`} data-testid="utility-share-empty">
                  <td>
                    {t("i_utility_part_empty", dayWords(gap))}
                    <div className="small muted">{electricityPeriodLabel({ start: detail.run.period_start, end: detail.run.period_end }, line.description, session.locale)}</div>
                  </td>
                  <td className="num">{money(gap.amountMinor, detail.run.currency)}</td>
                </tr>
              )) : (
                <tr key={line.id} data-testid="utility-share">
                  <td>
                    {line.bearer === "owner" ? t("i_utility_owner_vacant") : line.part ? t("i_utility_part", { tenant: line.tenant || t("i_vacant"), ...dayWords(line.part) }) : line.tenant || t("i_vacant")}
                    <div className="small muted" data-testid="utility-share-desc">{electricityPeriodLabel({ start: detail.run.period_start, end: detail.run.period_end }, line.description, session.locale)}</div>
                    {line.noMoveOut && line.part ? <div className="small muted" data-testid="utility-no-move-out">{t("i_utility_no_move_out", { day: dayWords(line.part).to })}</div> : null}
                    {line.deductedFromDeposit&&<div className="small muted">{line.deductedMinor ? j32Copy(session.locale).deductedPart.replace("{amount}", money(Number(line.deductedMinor), detail.run.currency)) : j32Copy(session.locale).reasons.deducted_from_deposit}</div>}
                  </td>
                  <td className="num">{money(Number(line.amount), detail.run.currency)}</td>
                </tr>
              ))}
              {detail.adjustments.publicAmountMinor !== 0 || detail.adjustments.publicUnpriced ? (
                <tr data-testid="utility-public">
                  <td>{t("i_utility_owner_public")}<div className="small muted">{t("i_utility_public_help", { kwh: String(detail.adjustments.publicKwhMilli / 1000) })}</div></td>
                  <td className="num">{detail.adjustments.publicUnpriced ? null : money(detail.adjustments.publicAmountMinor, detail.run.currency)}</td>
                </tr>
              ) : null}
              {detail.adjustments.billGapMinor !== 0 || unpricedInBill ? (
                <tr data-testid="utility-gap">
                  <td>{t("i_utility_gap")}{unpricedInBill ? <div className="small muted" data-testid="utility-gap-rates">{roomRateCopy(session.locale).gap}</div> : null}</td>
                  <td className="num">{money(detail.adjustments.billGapMinor, detail.run.currency)}</td>
                </tr>
              ) : null}
              {detail.adjustments.remainderMinor !== 0 ? (
                <tr data-testid="utility-remainder">
                  <td>{t("i_utility_remainder")}</td>
                  <td className="num">{money(detail.adjustments.remainderMinor, detail.run.currency)}</td>
                </tr>
              ) : null}
            </tbody>
          </table>
          {review && review.voided !== null ? <p className="alert warn" data-testid="electricity-voided">{fill(ec.voided, { amount: money(review.voided, detail.run.currency) })}</p> : null}
          {(review ?? taipower)?.effect ? (
            <TaipowerPanel locale={session.locale} effect={(review ?? taipower)!.effect!} money={money} canPost={canPost && !review} unitId={detail.run.unit_id} runId={detail.run.id} record={actionRecordTaipowerBill} typed={typedBill}
              correct={await correct()} />
          ) : null}
          {unconfirmed ? (
            <div className="bd">
              {checks}
              <UtilityConfirmForm
                runId={detail.run.id}
                review={review?.id ?? (v3 ? detail.review : undefined)}
                month={(detail.run.period_start || monthValue).slice(0, 7)}
                unitId={detail.run.unit_id}
                label={t("i_utility_confirm")}
                pendingLabel={t("i_utility_working")}
              />
              {review ? null : <form action={actionVoidUtility} style={{ marginTop: 12 }}>
                <input type="hidden" name="runId" value={detail.run.id} />
                <label className="f">{t("i_utility_void_reason")}</label>
                <input className="inp" name="reason" data-testid="utility-void-reason" />
                <button className="btn" type="submit" data-testid="utility-void" style={{ marginTop: 8 }}>
                  {t("i_utility_void")}
                </button>
              </form>}
            </div>
          ) : null}
        </div>
      ) : null}
      {/* Nothing registered yet says nothing about the split: 「尚未設定電費」 stands above, only when no unit has one. */}
      {board.runs.length === 0 && board.runPage === 1 ? null : <div className="card" style={{ marginTop: 16 }}>
        <div className="hd">
          <h3>{t("i_utility_runs")}</h3>
        </div>
        <div className="row">
          {board.runPage > 1 && <Link className="btn sm" href={utilityHref({month, unit: selected?.id, historyUnit: params.historyUnit, runPage: board.runPage - 1})}>{t("i_utility_prev")}</Link>}
          {board.runHasMore && <Link className="btn sm" href={utilityHref({month, unit: selected?.id, historyUnit: params.historyUnit, runPage: board.runPage + 1})}>{t("i_utility_next")}</Link>}
        </div>
        {board.runs.length === 0 ? null : (
          <table className="t">
            <tbody>
              {board.runs.map((run) => (
                <tr key={run.id}>
                  <td>
                    <Link href={utilityHref({ run: run.id, unit: run.unit_id, month: run.period_start.slice(0, 7), historyUnit: params.historyUnit, runPage: board.runPage })}>
                      {run.property_name} · {run.unit_label}
                    </Link>
                    <div className="small muted">
                      {run.period_start} – {run.period_end}
                    </div>
                  </td>
                  <td>{utilityStatusLabel(t, run.status)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>}
    </>
  );
}

/** MGT-198-AC8e/AC8f: where 更正 of a registered Taipower bill leads, or why there is none (AC8n). */
async function correctBill(session: Session, run: { id: string; status: string }, { expenseId, payer }: TaipowerEffect) {
  if (run.status !== "posted" || !can(session, "exp.add") || !expenseId && payer !== "owner") return null;
  const found = expenseId ? (await readExpenseCorrections(session, [expenseId])).get(expenseId) : await unpaidBillFor(session, run.id);
  if (!found) return null;
  return found.older.length ? { text: olderText(found.older, session.locale) }
    : { href: expenseId ? `/m/expenses/${expenseId}` : `/m/expenses/bill?run=${run.id}`, label: expenseCorrectStaffCopy(session.locale).correct };
}
