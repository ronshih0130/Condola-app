"use client";

import { useActionState, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "@/components/link";
import { useRouter } from "next/navigation";
import { dictionary } from "@/i18n";
import { formatDate } from "@/server/format";
import { errorText } from "@/i18n/errors";
import { confirmDeposit, confirmSpace, confirmSpaceFromSnapshot, depositAmountMinor, depositMonthsOnHalfStep, formatMajor, nextSpaceSnapshot, twdRentIsWhole } from "@/lease-confirm";
import { actionCreateLease, type ActionState } from "@/server/actions";
import { actionDepositPolicy } from "@/server/deposit-rules-actions";
import { depositPolicyCap, depositPolicyState, settleDepositPolicy, type DepositPolicy } from "@/server/deposit-rules";
import { normalizePhone, overlappingLease, wizardLeaseTerm } from "@/server/lease-rules";
import { taipeiToday } from "@/server/money";
import type { RoomOption } from "@/server/queries";
import { activeTenantPick, filterTenants, tenantByEmail, type TenantOption } from "@/tenant-pick";
import { useLocale, useT } from "./locale";
import { Stepper } from "./ui";
import { PhoneField } from "./phone-field";
import { ImplicitSubmitSink, blockImplicitEnter } from "./form-enter";
import { callSubmitAction, claimFormSubmit, ensureIdempotencyKey, releaseFormSubmit } from "./submit-once";
import { calculateFirstPeriod } from "@/server/first-period-calculation";
import { leasesCopy } from "@/i18n/lanes/brand-v3-leases";
import { WizardSigningFields } from "./v3/m/leases/esign-views";
import { createRefusalSentence, sendRefusal, writeWizardSigningFields, type SendForm } from "./v3/m/leases/esign-model";
import { esignCopy } from "@/i18n/lanes/brand-v3-esign";
import { mgt172Copy, mgt172Step8Sentence } from "@/i18n/lanes/brand-v3-mgt172";
import { actionMgt172SigningOptions } from "@/server/mgt172-actions";
import { firstPeriodCopy } from "@/i18n/first-period";
import { letRoomsCopy } from "@/i18n/lanes/lease-let-rooms";
import { brandV4LeaseNewCopy } from "@/i18n/lanes/brand-v4-lease-new";

function amountOk(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0;
}

function money(major: number, currency: string, locale: string) {
  return formatMajor(major, currency, locale);
}

/**
 * B-071 S2 / MGT-130-AC6 (design r2 §5): the gated renewal adapter renders this same wizard, prefilled from the
 * server-verified handoff, with the renewal save action. The negotiated five inputs, the space and the primary tenant
 * are the server's values (createLease ignores client copies), so they are shown read-only here. Absent → unchanged.
 */
export type LeaseWizardRenewal = {
  handoffId: string;
  roomId: string;
  tenantContactId: string;
  tenantName: string;
  start: string;
  months: string;
  rent: string;
  dueDay: string;
  depositMonths: string;
  depositReason: string;
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  /** Locale copy for the renewal action's own replies (b071.conflict / b071.saveFailed / b071.denied). */
  messages: Record<string, string>;
};

type WizardRoom = RoomOption & { isLet: boolean; note: string };
/** What another drawing of this wizard gets (Brand 4.0, v4/lease-new.tsx). The rules, the fields that are sent and the submit stay here.
 * Its pages are 1 房間, 2 租客, 3 條件 (steps 3 to 7) and 4 確認 (step 8). */
export type LeaseWizardView = {
  page: 1 | 2 | 3 | 4; first: boolean; next: () => void; back: () => void; nextBlocked: boolean;
  rooms: WizardRoom[]; room: RoomOption | undefined; roomId: string; chooseRoom: (id: string) => void; letNote: string | null;
  tenant: { mode: "new" | "existing"; chooseNew: () => void; chooseExisting: () => void; query: string; search: (value: string) => void; matches: TenantOption[]; pickedId: string; pick: (item: TenantOption) => void; pickBad: boolean;
    name: string; setName: (value: string) => void; nameBad: boolean; phone: string; setPhone: (value: string) => void; code: string; setCode: (value: string) => void; phoneBad: false | "required" | "format";
    email: string; setEmail: (value: string) => void; duplicate: TenantOption | null; adopt: (match: TenantOption) => void; line: { value: string; set: (value: string) => void } | null };
  terms: { start: string; setStart: (value: string) => void; startBad: boolean; months: string; setMonths: (value: string) => void; monthsBad: boolean; /** The first and last day, as written on the page. */ from: string; end: string; rent: string; setRent: (value: string) => void; rentBad: boolean;
    prorate: { on: boolean; set: (value: boolean) => void } | null; deposit: string; setDeposit: (value: string) => void; depositBad: false | "incomplete" | "step"; reason: string; setReason: (value: string) => void;
    dueDay: string; setDueDay: (value: string) => void; dueBad: boolean; overlap: { start: string; end: string } | undefined };
  policy: { checking: boolean; failed: boolean; missing: boolean; state: "none" | "warn" | "block" | "reason"; cap: number | null };
  template: { choice: "zh-TW" | "en" | "both"; set: (value: "zh-TW" | "en" | "both") => void };
  /** The first bill, as the server makes it; null while something is missing, and for a lease that has already begun (that bill is held, MGT-185a). */
  bill: { rentMinor: number; depositMinor: number; currency: string; period: { start: string; end: string; days: number; prorated: boolean } | null } | null;
  signing: { on: boolean; hasFile: boolean; lead: string; fields: ReactNode; problem: string | null; refusal: string | null };
  /** What the audit log says about the electricity price. */ priceNote: string; leavingNote: string | null; error: string | null; network: boolean; slow: boolean; creating: boolean; created: string | null; submitBlocked: boolean;
};

export function LeaseWizard({
  rooms,
  tenants,
  firmLocale,
  showLine = false,
  callingCode = "+886",
  billingEnabled = false,
  renewal,
  initialRoomId,
  initialTenantId,
  wizardSigningOn = false,
  invitationEmailEnabled = false,
  v3 = false,
  roomFixed = false,
  draw,
}: {
  rooms: RoomOption[];
  tenants: TenantOption[];
  firmLocale: "zh-TW" | "en";
  showLine?: boolean;
  callingCode?: string;
  billingEnabled?: boolean;
  renewal?: LeaseWizardRenewal;
  initialRoomId?: string;
  initialTenantId?: string;
  wizardSigningOn?: boolean;
  /** realEmailLaneEnabled, decided on the server (MGT-160-AC11). */
  invitationEmailEnabled?: boolean;
  /** Brand 3.0: with online signing off, or a renewal, step 8 says nothing is sent for signing (MGT-172-AC6). */
  v3?: boolean;
  /** Audit C-2 (principle 5): a room carried in from a room row is not asked again; the wizard opens on
   * step 2 with that room shown read only. Only a room in the session-scoped options qualifies. */
  roomFixed?: boolean;
  /** Draws the pages instead of the ones below, with the same state and the same submit. */
  draw?: (view: LeaseWizardView) => ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const router = useRouter();
  const submitGuard = useRef(false);
  const idempotencyKey = useRef("");
  const [signingFile, setSigningFile] = useState<File | null>(null);
  const [signingData, setSigningData] = useState<SendForm | null>(null);
  const [signingPair, setSigningPair] = useState("");
  const [signingCompany, setSigningCompany] = useState("");
  const [signingDate, setSigningDate] = useState("");
  const [signingForeign, setSigningForeign] = useState<string[]>([]);
  const [signingOptionsFailed, setSigningOptionsFailed] = useState(false);
  const [state, formAction, pending] = useActionState(
    async (prev: ActionState, formData: FormData) => {
      if (prev.leaseHref) return prev;
      if (wizardSigningOn) {
        if (signingFile) {
          const reason = !signingData || !signingPair ? "generic" :
            sendRefusal(signingData, signingPair, signingCompany, signingDate, {mode:"none",canVoid:false});
          if (reason) return {error:"errors.leaseFailed",signingRefusal:reason};
        }
        writeWizardSigningFields(formData, signingFile, signingPair, signingCompany, signingDate, signingForeign);
      }
      formData.set("idempotencyKey", ensureIdempotencyKey(idempotencyKey));
      return callSubmitAction(
        submitGuard,
        () => (renewal ? renewal.action : actionCreateLease)(prev, formData),
        (): ActionState => ({ error: "errors.leaseNetwork" }),
      );
    },
    { error: "" },
  );
  const [submitReady, setSubmitReady] = useState(false);
  const [slowSubmit, setSlowSubmit] = useState(false);
  const armSubmit = useRef<number | null>(null);
  const slowTimer = useRef<number | null>(null);
  const steps = [
    t("s_4fabbda"),
    t("s_74f19b0"),
    t("s_20a5de5"),
    t("s_8b17769"),
    t("s_6f40057"),
    t("s_0343f73"),
    t("s_a611841"),
    t("s_642b1c1"),
  ];
  const [step, setStep] = useState(roomFixed && !renewal && rooms.some(item => item.id === initialRoomId) ? 2 : 1);
  // Only accept a target present in the session-scoped, non-archived options.
  const initialRoom = rooms.find(item => item.id === initialRoomId) ?? null;
  const firstStep = roomFixed && !renewal && initialRoom ? 2 : 1;
  const [roomId, setRoomId] = useState(initialRoom?.id ?? "");
  const [space, setSpace] = useState<RoomOption | null>(initialRoom);
  const initialTenant = initialRoom ? tenants.find(item => item.id === initialTenantId) : undefined;
  const [tenantMode, setTenantMode] = useState<"new" | "existing">(initialTenant ? "existing" : "new");
  const [tenantContactId, setTenantContactId] = useState(initialTenant?.id ?? "");
  const [tenantQuery, setTenantQuery] = useState(initialTenant?.name ?? "");
  const [tenant, setTenant] = useState(initialTenant?.name ?? "");
  const [tenantEmail, setTenantEmail] = useState("");
  const [duplicateTenant, setDuplicateTenant] = useState<TenantOption | null>(null);
  const [phone, setPhone] = useState(initialTenant?.phone ?? "");
  const [phoneCode, setPhoneCode] = useState(callingCode);
  const [lineId, setLineId] = useState("");
  const [rent, setRent] = useState("");
  const [prorateFirst, setProrateFirst] = useState(false);
  const prorateTouched = useRef(false);
  const [months, setMonths] = useState("");
  const [start, setStart] = useState("");
  const [depositMonths, setDepositMonths] = useState("2");
  const [depositReason, setDepositReason] = useState("");
  const [depositPolicy, setDepositPolicy] = useState<DepositPolicy | null>(null);
  const [policyLoading, setPolicyLoading] = useState(true);
  const [dueDay, setDueDay] = useState("5");
  // B-071 S2: seed the server-verified renewal prefill once, during the first render (no effect, nothing persisted).
  const [seeded, setSeeded] = useState(!renewal);
  if (renewal && !seeded) {
    setSeeded(true);
    setRoomId(renewal.roomId);
    setSpace(rooms.find((item) => item.id === renewal.roomId) ?? null);
    setTenantMode("existing");
    setTenantContactId(renewal.tenantContactId);
    setTenantQuery(renewal.tenantName);
    setTenant(renewal.tenantName);
    setRent(renewal.rent);
    setMonths(renewal.months);
    setStart(renewal.start);
    setDepositMonths(renewal.depositMonths);
    setDepositReason(renewal.depositReason);
    setDueDay(renewal.dueDay);
  }
  const locked = Boolean(renewal);
  /** B-008 (Ron, 2026-12-26): a new lease that doesn't begin on the 1st starts with the first month by day, until somebody touches the box. A renewal doesn't. */
  function chooseStart(value: string) {
    setStart(value); setStartError(false);
    if (!renewal && !prorateTouched.current) setProrateFirst(/^\d{4}-\d{2}-(?!01$)\d{2}$/.test(value));
  }
  function chooseProrate(on: boolean) { prorateTouched.current = true; setProrateFirst(on); }
  const [templateLang, setTemplateLang] = useState<"zh-TW" | "en">(firmLocale === "en" ? "en" : "zh-TW");
  const [bilingual, setBilingual] = useState(false);
  const [tenantError, setTenantError] = useState(false);
  const [phoneError, setPhoneError] = useState<false | "required" | "format">(false);
  const [tenantPickError, setTenantPickError] = useState(false);
  const [startError, setStartError] = useState(false);
  const [monthsError, setMonthsError] = useState(false);
  const [rentError, setRentError] = useState(false);
  const [depositError, setDepositError] = useState<false | "incomplete" | "step">(false);
  const [dueError, setDueError] = useState(false);

  const room = rooms.find((item) => item.id === roomId) ?? (space?.id === roomId ? space : undefined);
  const summary = confirmSpaceFromSnapshot(roomId, space);
  const tenantMatches = useMemo(() => filterTenants(tenants, tenantQuery), [tenants, tenantQuery]);
  const pickedId = activeTenantPick(tenantContactId, tenantMatches);
  const pickedTenant = tenants.find((item) => item.id === pickedId) ?? null;
  const currency = room?.currency ?? "TWD";
  const depositState = depositPolicy ? depositPolicyState(depositPolicy, Number(depositMonths)) : "none";
  const depositCap = depositPolicy ? depositPolicyCap(depositPolicy, Number(depositMonths)) : null;
  const depositOver = depositState === "reason";
  const depositBlocked = depositState === "block" || (depositOver && depositReason.trim() === "") || (step >= 4 && (!depositPolicy || policyLoading));
  const { startBad, monthsBad, termEnd } = wizardLeaseTerm(start, months);
  const confirmStart = startBad ? "" : start;
  const confirmMonths = monthsBad ? "" : months;
  const firstCopy = firstPeriodCopy(locale);
  const firstPeriod = useMemo(() => {
    if (!billingEnabled || !amountOk(rent) || !termEnd) return null;
    try {
      return calculateFirstPeriod({ startDate: start, endDate: termEnd, monthlyRentMinor: Math.round(Number(rent) * 100), currency, rentFrequency: "monthly", prorateFirstPeriod: prorateFirst });
    } catch { return null; }
  }, [billingEnabled, rent, termEnd, start, currency, prorateFirst]);
  const overlap = overlappingLease(room?.leases, start, termEnd);
  // Let rooms stay in the list, after the vacant ones: the next lease can be made while the present one runs.
  const letCopy = letRoomsCopy(locale);
  const roomList = useMemo(() => {
    const today = taipeiToday(), order = new Intl.Collator("zh-TW", { numeric: true });
    // A lease without an end arrives with its first day as its end (vacantRooms).
    const openEnded = (lease: RoomOption["leases"][number]) => !lease.leaves && lease.end === lease.start && lease.start <= today;
    return rooms.map((item) => {
      const now = item.leases.filter((lease) => openEnded(lease) || (lease.start <= today && lease.end >= today));
      const last = now.some(openEnded) ? undefined : [...now].sort((a, b) => a.end.localeCompare(b.end)).at(-1), leaving = last?.leaves ? last : undefined, end = last?.end ?? "";
      return { ...item, isLet: now.length > 0, leaving, note: !now.length ? "" : end ? (leaving ? letCopy.leaves : letCopy.until).replace("{date}", formatDate(end, locale, "gregorian", dictionary(locale))) : letCopy.let };
    }).sort((a, b) => Number(a.isLet) - Number(b.isLet) || order.compare(a.propertyName, b.propertyName) || order.compare(a.unitLabel, b.unitLabel) || order.compare(a.label, b.label));
  }, [rooms, locale, letCopy]);
  const letRoom = roomList.find((item) => item.id === roomId && item.isLet);
  const leaving = !renewal && confirmStart ? letRoom?.leaving : undefined, dayText = (day: string) => draw ? day.slice(0, 10).replace(/-0?/g, "/") : formatDate(day, locale, "gregorian", dictionary(locale));
  const blocked = depositBlocked || (Boolean(overlap) && step >= 3);
  const creating = pending || Boolean(state.leaseHref);
  const signingOn = wizardSigningOn && !renewal && Boolean(tenant.trim());
  const tenantEmailPresent = Boolean((tenantMode === "existing" ? pickedTenant?.email : tenantEmail)?.trim());
  const signingLead = signingOn && signingFile && signingData
    ? mgt172Step8Sentence(locale, {joined: signingData.tenants[0]?.joined === true, hasEmail: tenantEmailPresent, emailLive: invitationEmailEnabled}) : "";
  const confirmSentence = t("i_confirm_lease");
  const sentenceSeparator = locale === "zh-TW" ? "。" : ". ";
  const separatorIndex = confirmSentence.indexOf(sentenceSeparator);
  const confirmTail = separatorIndex < 0 ? confirmSentence : confirmSentence.slice(separatorIndex + sentenceSeparator.length);
  const signingBlocked = signingOn && Boolean(signingFile && (!signingData || !signingPair));
  const signingCopy = esignCopy(locale);
  const signingRefusal = state.signingRefusal ?? (signingOn && signingFile && state.error === "errors.required" && !state.field ? "generic" : undefined);
  const editingTenant = tenantMode === "existing" ? pickedId : "";
  useEffect(() => {
    if (!signingOn || step !== 8) return;
    let cancelled = false;
    const fields = new FormData();
    fields.set("roomId", roomId);
    fields.set("tenantContactId", editingTenant);
    fields.set("tenantName", tenant);
    setSigningData(null);
    setSigningOptionsFailed(false);
    setSigningFile(null);
    setSigningForeign([]);
    void actionMgt172SigningOptions(fields).then(data => {
      if (cancelled) return;
      const rows = data.prospectiveTenant ? [{contactId:"wizard:tenant", ...data.prospectiveTenant}] : data.tenants;
      setSigningData({...data, tenants: rows});
      setSigningPair(data.organization.firm_kind === "self" ? "company_tenant" : "");
      setSigningCompany(data.defaultCompanySigner ?? "");
      setSigningDate(data.organization.maximum);
    }).catch(() => { if (!cancelled) setSigningOptionsFailed(true); });
    return () => { cancelled = true; };
  }, [signingOn, step, roomId, editingTenant, tenant]);


  useEffect(() => {
    let cancelled = false;
    setDepositPolicy(null);
    if (!roomId || startBad) { setPolicyLoading(false); return; }
    setPolicyLoading(true);
    void settleDepositPolicy(() => actionDepositPolicy({ spaceId: roomId, startDate: start }))
      .then((policy) => { if (!cancelled) setDepositPolicy(policy); })
      .catch(() => { if (!cancelled) setDepositPolicy(null); })
      .finally(() => { if (!cancelled) setPolicyLoading(false); });
    return () => { cancelled = true; };
  }, [roomId, start, startBad]);

  useEffect(() => {
    if (!pending && state.error) {
      releaseFormSubmit(submitGuard);
      if (state.error === "errors.leaseNetwork") setSubmitReady(true);
      if (slowTimer.current) window.clearTimeout(slowTimer.current);
      slowTimer.current = null;
      setSlowSubmit(false);
      const alert = document.querySelector<HTMLElement>("[data-testid=lease-error]");
      if (alert) {
        alert.tabIndex = -1;
        alert.scrollIntoView({ block: "center" });
        alert.focus();
      }
    }
  }, [pending, state.error]);

  useEffect(() => {
    return () => {
      if (slowTimer.current) window.clearTimeout(slowTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!state.leaseHref || pending) return;
    if (slowTimer.current) window.clearTimeout(slowTimer.current);
    slowTimer.current = null;
    setSlowSubmit(false);
    const timer = window.setTimeout(() => {
      // CoS 12/07: a committed create with no signing version lands on frame 4.
      if (signingOn && (!state.signing || (state.signing.state === "unavailable" && !state.signing.versionId))) router.push(state.leaseHref! + "&tab=sign");
      else router.push(state.leaseHref!);
    }, 2_000);
    return () => window.clearTimeout(timer);
  }, [pending, router, state.leaseHref, signingOn, state.signing]);

  function chooseRoom(id: string) {
    setRoomId(id);
    setSpace((current) => nextSpaceSnapshot(rooms, id, current));
  }

  function chooseNewTenant() {
    setTenantMode("new");
    setTenantContactId("");
    setTenant("");
    setPhone("");
    setLineId("");
    setTenantQuery("");
    setTenantEmail("");
    setDuplicateTenant(null);
    setTenantError(false);
    setPhoneError(false);
    setTenantPickError(false);
  }

  function adoptTenant(match: TenantOption) {
    setTenantMode("existing");
    setTenantContactId(match.id);
    setTenant(match.name);
    setPhone(match.phone ?? "");
    setLineId("");
    setTenantQuery(match.name);
    setTenantEmail("");
    setDuplicateTenant(null);
    setTenantError(false);
    setPhoneError(false);
    setTenantPickError(false);
  }

  function noteTenantEmail(value: string) {
    setTenantEmail(value);
    setDuplicateTenant(tenantByEmail(tenants, value));
  }

  function chooseExistingTenant() {
    setTenantMode("existing");
    setTenant("");
    setPhone("");
    setLineId("");
    setTenantError(false);
    setPhoneError(false);
  }

  function checkTerms() {
    const rentBad = !amountOk(rent) || !twdRentIsWhole(currency, Number(rent));
    setStartError(startBad);
    setMonthsError(monthsBad);
    setRentError(rentBad);
    return !startBad && !monthsBad && !rentBad;
  }

  function goNext() {
    if (step === 2) {
      if (tenantMode === "existing") {
        const missing = pickedId === "";
        setTenantPickError(missing);
        if (missing) return;
      } else {
        const nameBad = tenant.trim() === "";
        const phoneBad = !phone.trim() ? "required" : !normalizePhone(phone, phoneCode) ? "format" : false;
        const duplicate = tenantByEmail(tenants, tenantEmail);
        setTenantError(nameBad);
        setPhoneError(phoneBad);
        setDuplicateTenant(duplicate);
        if (nameBad || phoneBad || duplicate) return;
      }
    }
    if (step === 3 && !checkTerms()) return;
    if (step === 4) {
      if (!amountOk(depositMonths)) {
        setDepositError("incomplete");
        return;
      }
      if (!depositMonthsOnHalfStep(Number(depositMonths))) {
        setDepositError("step");
        return;
      }
    }
    if (step === 3 && overlap) return;
    if (step === 5) {
      const day = Number(dueDay);
      if (!dueDay.trim() || !Number.isInteger(day) || day < 1 || day > 31) {
        setDueError(true);
        return;
      }
    }
    arrive(step + 1);
  }

  function arrive(next: number) {
    if (next === 8) {
      setSubmitReady(false);
      if (armSubmit.current) window.clearTimeout(armSubmit.current);
      armSubmit.current = window.setTimeout(() => setSubmitReady(true), 600);
    }
    setStep(next);
  }

  function goBack() { backTo(step - 1); }

  function backTo(to: number) {
    if (armSubmit.current) window.clearTimeout(armSubmit.current);
    armSubmit.current = null;
    setSubmitReady(false);
    setStep(Math.max(firstStep, to));
  }

  const createdSentence = signingOn && signingFile && state.signing?.state === "email" ? (invitationEmailEnabled ? t("i_lease_created_sent") : mgt172Copy(locale).linkCreated) : mgt172Copy(locale).leaseCreated;
  const refusalSentence = signingRefusal ? createRefusalSentence(signingRefusal, signingData?.companySigners.find(s => s.id === signingCompany)?.name, signingData?.organization.name, locale) : null;
  const errorSentence = () => renewal && renewal.messages[state.error]
    ? renewal.messages[state.error]
    : !showLine && state.error === "errors.lineId"
    ? t("i_generic")
    : state.error === "errors.roomLease"
      ? t("i_room_lease_exists", { start: state.vars?.start ?? "", end: state.vars?.end ?? "" })
      : state.field && (state.error === "errors.required" || state.error === "errors.amount")
        ? t("i_field_incomplete", { field: t(state.field) })
        : errorText(t, state.error);
  const signingFields = signingOn && step === 8 ? <WizardSigningFields data={signingData ?? {organization:{name:"",timezone:"",firm_kind:null,created_by:"",today:"",maximum:""},companySigners:[],defaultCompanySigner:null,tenants:[],owners:[],ownerOption:false,onlineSendBlocked:false}} leaseId="" locale={locale}
            pair={signingPair} companySigner={signingCompany} date={signingDate} foreign={signingForeign} fileSelected={Boolean(signingFile)} showDetails={Boolean(signingData)} fileName={signingFile?.name}
            {...(draw ? { fileWords: { label: brandV4LeaseNewCopy(locale).file, pick: brandV4LeaseNewCopy(locale).pickFile } } : {})} onFile={setSigningFile} onPair={value => {
              setSigningPair(value);
              // The no-pair frame already allows 外籍 on the tenant row; keep
              // those selections when the company/owner rows become visible.
              const retained = new Set([...(signingData?.tenants.map(p=>p.contactId) ?? []),
                ...(value === "company_tenant" ? [signingCompany] : signingData?.owners.map(p=>p.contactId) ?? [])]);
              setSigningForeign(old => old.filter(id => retained.has(id)));
            }}
            onCompany={value => {setSigningCompany(value); setSigningForeign(old => old.filter(id => id !== signingCompany));}}
            onDate={setSigningDate} onForeign={(id, checked) => setSigningForeign(old => checked ? [...old,id] : old.filter(value => value !== id))}/> : null;

  const step8Footer = () => (
          <div className={signingOn ? "mgt172-step8-submit" : undefined}>
            {state.leaseHref ? (
              <div className="alert ok" data-testid="lease-created-toast" role="status" style={{ marginBottom: 12 }}>
                {createdSentence}
              </div>
            ) : null}
            {state.error === "errors.leaseNetwork" ? (
              <div className="alert bad" data-testid="lease-error" style={{ marginBottom: 12 }}>
                {t("i_lease_network")}
              </div>
            ) : null}
            <button key="submit-lease" className="btn pri" type="submit" data-testid="submit-lease" disabled={blocked || creating || !submitReady || signingBlocked} aria-busy={creating ? true : undefined}>
              {creating ? t("i_lease_creating") : t("s_f426ede")}
            </button>
            {signingOn ? <button className="btn sec" type="button" onClick={goBack} disabled={creating}>{t("s_5bf6faa")}</button> : null}
            {signingOn && signingFile && signingOptionsFailed ? <p className="v3-esign-alert" role="alert">{signingCopy.readFailure}</p> : null}
            {signingOn && signingFile && signingData && !signingPair ? <p className="v3-esign-note">{signingCopy.choosePair}</p> : null}
            {signingOn && signingRefusal ? <p role="alert" data-testid="lease-error" className="v3-esign-alert">{refusalSentence}</p> : null}
          </div>
  );

  function drawn(): LeaseWizardView {
    const begun = !startBad && start < taipeiToday(), billRent = firstPeriod?.rentMinor ?? (!billingEnabled && amountOk(rent) ? Math.round(Number(rent) * 100) : null);
    const waiting = !startBad && (policyLoading || !depositPolicy);
    return {
      page: step <= 2 ? step as 1 | 2 : step === 8 ? 4 : 3, first: step <= firstStep,
      next: () => {
        if (step <= 2) { goNext(); return; }
        const day = Number(dueDay), dueBad = !dueDay.trim() || !Number.isInteger(day) || day < 1 || day > 31, depositBad = !amountOk(depositMonths) ? "incomplete" : depositMonthsOnHalfStep(Number(depositMonths)) ? false : "step";
        const termsOk = checkTerms();
        setDepositError(depositBad);
        setDueError(dueBad);
        if (termsOk && !depositBad && !dueBad && !blocked && !waiting && !overlap) arrive(8);
      },
      back: () => backTo(step === 8 ? 3 : step === 2 ? 1 : 2), nextBlocked: step === 1 ? !roomId : step === 2 ? false : blocked || waiting,
      rooms: roomList, room, roomId, chooseRoom, letNote: letRoom ? (letRoom.leaving ? letCopy.nextLeaves : letCopy.next) : null,
      tenant: { mode: tenantMode, chooseNew: chooseNewTenant, chooseExisting: chooseExistingTenant, query: tenantQuery, matches: tenantMatches, pickedId, pickBad: tenantPickError,
        search: value => { setTenantQuery(value); setTenantContactId(""); setTenant(""); setPhone(""); setTenantPickError(false); }, pick: adoptTenant,
        name: tenant, setName: value => { setTenant(value); setTenantError(false); }, nameBad: tenantError, phone, setPhone: value => { setPhone(value); setPhoneError(false); }, code: phoneCode, setCode: setPhoneCode, phoneBad: phoneError,
        email: tenantEmail, setEmail: noteTenantEmail, duplicate: duplicateTenant, adopt: adoptTenant, line: showLine ? { value: lineId, set: setLineId } : null },
      terms: { start, setStart: chooseStart, startBad: startError, months, setMonths: value => { setMonths(value); setMonthsError(false); }, monthsBad: monthsError, from: dayText(confirmStart), end: termEnd ? dayText(termEnd) : "",
        rent, setRent: value => { setRent(value); setRentError(false); }, rentBad: rentError, prorate: billingEnabled ? { on: prorateFirst, set: chooseProrate } : null,
        deposit: depositMonths, setDeposit: value => { setDepositMonths(value); setDepositError(false); }, depositBad: depositError, reason: depositReason, setReason: setDepositReason,
        dueDay, setDueDay: value => { setDueDay(value); setDueError(false); }, dueBad: dueError, overlap: overlap && !creating ? { start: dayText(overlap.start), end: dayText(overlap.end) } : undefined },
      policy: { checking: policyLoading, failed: !policyLoading && !startBad && !depositPolicy, missing: Boolean(depositPolicy?.regionalEnabled && depositPolicy.maxMonths === null), state: depositState, cap: depositCap },
      template: { choice: bilingual ? "both" : templateLang, set: value => { setBilingual(value === "both"); if (value !== "both") setTemplateLang(value); } },
      bill: begun || !termEnd || overlap || billRent === null || !amountOk(depositMonths) || !depositMonthsOnHalfStep(Number(depositMonths)) || !twdRentIsWhole(currency, Number(rent)) ? null
        : { rentMinor: billRent, depositMinor: depositAmountMinor(currency, Number(rent), Number(depositMonths)), currency,
          period: firstPeriod ? { start: dayText(firstPeriod.periodStart), end: dayText(firstPeriod.periodEnd), days: firstPeriod.days, prorated: firstPeriod.prorated } : null },
      signing: { on: signingOn, hasFile: Boolean(signingOn && signingFile), lead: signingLead, fields: signingFields, refusal: refusalSentence,
        problem: signingOn && signingFile ? signingOptionsFailed ? signingCopy.readFailure : signingData && !signingPair ? signingCopy.choosePair : null : null },
      priceNote: confirmTail, leavingNote: leaving?.tenant ? letCopy.limit.replace("{tenant}", () => leaving.tenant!).replace("{date}", dayText(leaving.end)).replace("{start}", dayText(confirmStart)) : null,
      error: !state.leaseHref && state.error && !signingRefusal && state.error !== "errors.leaseNetwork" ? errorSentence() : null, network: state.error === "errors.leaseNetwork", slow: slowSubmit,
      creating, created: state.leaseHref ? createdSentence : null, submitBlocked: blocked || creating || !submitReady || signingBlocked,
    };
  }

  return (
    <form
      action={formAction}
      onKeyDownCapture={blockImplicitEnter}
      onSubmit={(event) => {
        if (creating || (step === 8 && signingBlocked)) { event.preventDefault(); return; }
        if (tenantMode === "existing" && pickedId === "") {
          event.preventDefault();
          setTenantPickError(true);
          setStep(2);
          return;
        }
        const submitter = (event.nativeEvent as SubmitEvent).submitter;
        if (step !== 8 || !submitReady || !(submitter instanceof HTMLButtonElement) || submitter.dataset.testid !== "submit-lease") {
          event.preventDefault();
          return;
        }
        if (tenantMode === "new" && !normalizePhone(phone, phoneCode)) {
          event.preventDefault();
          setPhoneError(phone.trim() ? "format" : "required");
          setStep(2);
          return;
        }
        if (overlap) {
          event.preventDefault();
          setStep(3);
          return;
        }
        const termsOk = checkTerms();
        const depositIncomplete = !amountOk(depositMonths);
        const depositStep = !depositIncomplete && !depositMonthsOnHalfStep(Number(depositMonths));
        if (!termsOk || depositIncomplete || depositStep) {
          event.preventDefault();
          setDepositError(depositStep ? "step" : depositIncomplete ? "incomplete" : false);
          if (!termsOk) setStep(3);
          else setStep(4);
          return;
        }
        const field = event.currentTarget.elements.namedItem("idempotencyKey");
        if (field instanceof HTMLInputElement) field.value = ensureIdempotencyKey(idempotencyKey);
        if (pending || !claimFormSubmit(submitGuard)) {
          event.preventDefault();
          return;
        }
        if (slowTimer.current) window.clearTimeout(slowTimer.current);
        setSlowSubmit(false);
        slowTimer.current = window.setTimeout(() => setSlowSubmit(true), 8000);
      }}
    >
      <ImplicitSubmitSink />
      {draw ? draw(drawn()) : <>
      <Stepper steps={steps} current={step} />
      {!state.leaseHref && state.error && !signingRefusal && state.error !== "errors.leaseNetwork" ? (
        <div className="alert bad" data-testid="lease-error" role="alert" tabIndex={-1} style={{ marginBottom: 12 }}>
          {errorSentence()}
        </div>
      ) : null}
      {overlap && step >= 3 && !creating ? (
        <div className="alert bad" data-testid="room-lease-overlap" role="alert" style={{ marginBottom: 12 }}>
          {t("i_room_lease_exists", { start: overlap.start, end: overlap.end })}
        </div>
      ) : null}
      {slowSubmit ? (
        <div className="alert warn" data-testid="lease-submit-slow" style={{ marginBottom: 12 }}>
          {t("i_lease_slow")}{" "}
          <Link href="/m/leases" data-testid="lease-slow-link">{t("s_fba85ae")}</Link>
        </div>
      ) : null}
      </>}
      <input type="hidden" name="idempotencyKey" defaultValue="" />
      {renewal ? <input type="hidden" name="renewalHandoffId" value={renewal.handoffId} /> : null}
      <input type="hidden" name="roomId" value={roomId} />
      <input type="hidden" name="tenantName" value={tenant} />
      <input type="hidden" name="tenantPhone" value={phone} />
      <input type="hidden" name="lineUserId" value={showLine ? lineId : ""} />
      <input type="hidden" name="tenantMode" value={tenantMode === "existing" ? pickedId : "new"} />
      <input type="hidden" name="rent" value={rent} />
      {billingEnabled ? <input type="hidden" name="firstPeriodProrate" value={String(prorateFirst)} /> : null}
      <input type="hidden" name="months" value={months} />
      <input type="hidden" name="startDate" value={start} />
      <input type="hidden" name="depositMonths" value={depositMonths} />
      <input type="hidden" name="depositReason" value={depositReason} />
      <input type="hidden" name="dueDay" value={dueDay} />

      {draw ? null : <>
      <div hidden={step !== 1}>
        <div className="card pad" style={{ maxWidth: 760 }}>
          {rooms.length === 0 ? <div className="alert warn">{t("i_empty")}</div> : null}
          <label className="f">{t("s_8569bc8")}</label>
          <select
            className="inp"
            data-testid="lease-room"
            disabled={locked}
            value={roomId}
            onChange={(event) => chooseRoom(event.currentTarget.value)}
            onBlur={(event) => {
              if (event.currentTarget.value) chooseRoom(event.currentTarget.value);
            }}
          >
            <option value="">{t("i_choose")}</option>
            {[{ label: letCopy.free, list: roomList.filter((item) => !item.isLet) }, { label: letCopy.taken, list: roomList.filter((item) => item.isLet) }].map((group) => group.list.length ? <optgroup key={group.label} label={group.label}>{group.list.map((item) => (
              <option key={item.id} value={item.id}>
                {item.propertyName} · {item.unitLabel}{item.label ? ` ${item.label}` : ""}{item.note ? ` · ${item.note}` : ""}
              </option>
            ))}</optgroup> : null)}
          </select>
          {!renewal && letRoom ? <p className="hint" role="status" data-testid="lease-room-let">{letRoom.leaving ? letCopy.nextLeaves : letCopy.next}</p> : null}
        </div>
      </div>
      <div hidden={step !== 2}>
        <div className="card pad" style={{ maxWidth: 760 }}>
          {firstStep === 2 && room ? (
            <p data-testid="lease-room-fixed">
              <span className="muted">{t("s_8569bc8")}</span> {room.propertyName} · {room.unitLabel}{room.label ? ` ${room.label}` : ""}
            </p>
          ) : null}
          <label className="radio">
            <input type="radio" data-testid="tenant-mode-new" checked={tenantMode === "new"} disabled={locked} onChange={chooseNewTenant} />
            <span>{t("i_new_tenant")}</span>
          </label>
          <label className="radio">
            <input type="radio" data-testid="tenant-mode-existing" checked={tenantMode === "existing"} disabled={locked} onChange={chooseExistingTenant} />
            <span>{t("i_existing_tenant")}</span>
          </label>
          {tenantMode === "existing" ? (
            <div className="fg">
              <label className="f" htmlFor="tenant-search">{t("i_tenant_pick")}</label>
              <input
                id="tenant-search"
                className="inp"
                data-testid="tenant-search"
                placeholder={tenantQuery ? undefined : t("i_tenant_search")}
                readOnly={locked}
                value={tenantQuery}
                role="combobox"
                aria-expanded={true}
                aria-controls="tenant-options"
                aria-autocomplete="list"
                autoComplete="off"
                onChange={(event) => {
                  setTenantQuery(event.target.value);
                  setTenantContactId("");
                  setTenant("");
                  setPhone("");
                  setTenantPickError(false);
                }}
              />
              <div id="tenant-options" role="listbox" data-testid="tenant-options" style={{ maxHeight: 240, overflow: "auto", marginTop: 8 }}>
                {tenantMatches.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={item.id === pickedId}
                    className={`radio${item.id === pickedId ? " on" : ""}`}
                    style={{ width: "100%", textAlign: "left", font: "inherit" }}
                    data-testid="tenant-option"
                    disabled={locked}
                    onClick={() => {
                      setTenantContactId(item.id);
                      setTenant(item.name);
                      setPhone(item.phone ?? "");
                      setTenantQuery(item.name);
                      setTenantPickError(false);
                    }}
                  >
                    <span>
                      {item.name}
                      {item.phone ? ` · ${item.phone}` : ""}
                      {item.email ? ` · ${item.email}` : ""}
                    </span>
                  </button>
                ))}
              </div>
              {tenantMatches.length === 0 ? <p className="hint" data-testid="tenant-none">{t("i_tenant_none")}</p> : null}
              {pickedTenant ? <p className="hint" data-testid="tenant-picked">{pickedTenant.name}</p> : null}
              {tenantPickError ? <p className="hint" data-testid="tenant-pick-error">{t("i_step_incomplete", { field: t("i_existing_tenant") })}</p> : null}
            </div>
          ) : (
            <>
              <div className="grid2">
                <div className="fg">
                  <label className="f">{t("s_0c5acea")}</label>
                  <input className="inp" data-testid="tenant-name" placeholder={tenant ? undefined : t("i_ph_tenant")} value={tenant} onChange={(event) => { setTenant(event.target.value); setTenantError(false); }} />
                  {tenantError ? <p className="hint" data-testid="tenant-name-error">{t("i_step_incomplete", { field: t("s_0c5acea") })}</p> : null}
                </div>
                <div className="fg">
                  <label className="f">{t("s_522cf12")}</label>
                  <PhoneField testId="tenant-phone" callingCode={phoneCode} onCallingCode={setPhoneCode} value={phone} onChange={(value) => { setPhone(value); setPhoneError(false); }} />
                  {phoneError ? <p className="hint" data-testid="tenant-phone-error">{phoneError === "format" ? t("i_phone") : t("i_step_incomplete", { field: t("s_522cf12") })}</p> : null}
                </div>
              </div>
              {showLine ? (
                <div className="fg" data-demo-line="true">
                  <label className="f">{t("lease_line_id")}</label>
                  <input className="inp" data-testid="tenant-line" placeholder={lineId ? undefined : t("lease_ph_line")} value={lineId} onChange={(event) => setLineId(event.target.value)} />
                </div>
              ) : null}
              <div className="fg">
                <label className="f">{t("i_email_label")}</label>
                <input
                  className="inp"
                  name="tenantEmail"
                  data-testid="tenant-email"
                  placeholder={tenantEmail ? undefined : t("i_ph_email")}
                  value={tenantEmail}
                  onChange={(event) => noteTenantEmail(event.target.value)}
                  onBlur={(event) => setDuplicateTenant(tenantByEmail(tenants, event.target.value))}
                />
                {duplicateTenant ? (
                  <div className="alert bad" data-testid="tenant-email-exists" style={{ marginTop: 8 }}>
                    <p>{t("i_tenant_exists")}</p>
                    <button className="btn" type="button" data-testid="tenant-use-existing" onClick={() => adoptTenant(duplicateTenant)}>
                      {t("i_tenant_use_existing")}
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>
      <div hidden={step !== 3}>
        <div className="card pad" style={{ maxWidth: 760 }}>
          <div className="grid3">
            <div className="fg">
              <label className="f">{t("s_28aabc4")}</label>
              <input className="inp" type="date" data-testid="start-date" readOnly={locked} value={start} aria-invalid={startError || undefined} aria-describedby={startError ? "start-date-error" : undefined} onChange={(event) => chooseStart(event.target.value)} />
              {startError ? <p className="hint" role="alert" id="start-date-error" data-testid="start-date-error">{t("i_lease_start_required")}</p> : null}
            </div>
            <div className="fg">
              <label className="f">{t("s_02229b6")}</label>
              <input className="inp" data-testid="term-months" inputMode="numeric" readOnly={locked} value={months} aria-invalid={monthsError || undefined} aria-describedby={monthsError ? "term-months-error" : undefined} onChange={(event) => { setMonths(event.target.value); setMonthsError(false); }} />
              {monthsError ? <p className="hint" role="alert" id="term-months-error" data-testid="term-months-error">{t("i_lease_months_required")}</p> : null}
            </div>
            <div className="fg">
              <label className="f">{t("i_base_rent")}</label>
              <input className="inp" data-testid="rent" inputMode="decimal" readOnly={locked} value={rent} aria-invalid={rentError || undefined} aria-describedby={rentError ? "rent-error" : undefined} onChange={(event) => { setRent(event.target.value); setRentError(false); }} />
              {rentError ? <p className="hint" role="alert" id="rent-error" data-testid="rent-error">{t("i_step_incomplete", { field: t("i_base_rent") })}</p> : null}
              {room ? <div className="hint">{t("i_base_hint", { amount: money(room.baseRentMinor / 100, currency, locale) })}</div> : null}
            </div>
          </div>
          {billingEnabled ? <label className="radio"><input type="checkbox" checked={prorateFirst} onChange={(event) => chooseProrate(event.currentTarget.checked)} /><span>{firstCopy.choice}</span></label> : null}
          {firstPeriod ? <p data-testid="first-period-preview">{firstCopy.summary}{locale === "zh-TW" ? "：" : ": "}{money(firstPeriod.rentMinor / 100, firstPeriod.currency, locale)} · {firstCopy.period}{locale === "zh-TW" ? "：" : ": "}{firstPeriod.periodStart} – {firstPeriod.periodEnd} · {firstPeriod.prorated ? `${firstCopy.formula} (${firstPeriod.days} ${firstCopy.days})` : firstCopy.full}</p> : null}
        </div>
      </div>
      <div hidden={step !== 4}>
        <div className="card pad" style={{ maxWidth: 760 }}>
          <div className="fg">
            <label className="f">{t("s_8ed103e")}</label>
            <input className="inp" data-testid="deposit-months" inputMode="decimal" readOnly={locked} value={depositMonths} onChange={(event) => { setDepositMonths(event.target.value); setDepositError(false); }} />
            {depositError ? (
              <p className="hint" data-testid="deposit-error">
                {depositError === "step" ? t("i_deposit_half_step") : t("i_step_incomplete", { field: t("s_8ed103e") })}
              </p>
            ) : null}
          </div>
          {policyLoading ? <p className="hint">{t("deposit_policy_checking")}</p> : !startBad && !depositPolicy ? <p className="alert bad" role="alert">{leasesCopy(locale).failed}</p> : null}
          {depositPolicy?.regionalEnabled && depositPolicy.maxMonths === null ? <p className="hint">{t("deposit_policy_missing")}</p> : null}
          {depositState === "warn" || depositState === "block" ? <p className="alert warn">{t(depositState === "warn" ? "deposit_policy_warn" : "deposit_policy_block", { cap: depositCap ?? 0 })}</p> : null}
          {depositOver ? (
            <div className="alert warn" data-testid="deposit-alert" style={{ display: "block" }}>
              <div>{t("lease_deposit_over", { months: depositMonths, cap: depositCap ?? 0 })}</div>
              <label className="f" style={{ marginTop: 8 }}>{t("deposit_policy_reason")}</label>
              <textarea
                className="inp"
                data-testid="deposit-reason"
                placeholder={depositReason ? undefined : t("lease_ph_deposit_reason")}
                readOnly={locked}
                value={depositReason}
                onChange={(event) => setDepositReason(event.target.value)}
              />
            </div>
          ) : null}
        </div>
      </div>
      <div hidden={step !== 5}>
        <div className="card pad" style={{ maxWidth: 760 }}>
          <div className="fg">
            <label className="f">{t("s_aa47e23")}</label>
            <input className="inp" data-testid="due-day" inputMode="numeric" readOnly={locked} value={dueDay} onChange={(event) => { setDueDay(event.target.value); setDueError(false); }} />
            {dueError ? <p className="hint" data-testid="due-error">{t("i_step_incomplete", { field: t("s_aa47e23") })}</p> : null}
          </div>
          <p className="hint">{t("s_c6a6031")}</p>
        </div>
      </div>
      <div hidden={step !== 6}>
        <div className="card pad" style={{ maxWidth: 760 }} data-testid="utility-monthly-note">
          <p>{t("i_utility_monthly")}</p>
          <p className="hint">
            <Link href="/m/rent/utilities">{t("i_utility_title")}</Link>
          </p>
        </div>
      </div>
      <div hidden={step !== 7}>
        <div
          className="card pad"
          style={{ maxWidth: 760 }}
          data-testid="lease-template"
          data-lang={bilingual ? "bilingual" : templateLang}
          data-bilingual={bilingual ? "true" : "false"}
        >
          <p>{t("i_template_note")}</p>
          <label className="f">{t("i_template_lang")}</label>
          <label className={`radio${templateLang === "zh-TW" && !bilingual ? " on" : ""}`}>
            <input
              type="radio"
              name="templateLang"
              data-testid="template-lang-zh"
              checked={templateLang === "zh-TW" && !bilingual}
              onChange={() => {
                setTemplateLang("zh-TW");
                setBilingual(false);
              }}
            />
            <span>{t("i_template_zh")}</span>
          </label>
          <label className={`radio${templateLang === "en" && !bilingual ? " on" : ""}`}>
            <input
              type="radio"
              data-testid="template-lang-en"
              checked={templateLang === "en" && !bilingual}
              onChange={() => {
                setTemplateLang("en");
                setBilingual(false);
              }}
            />
            <span>{t("i_template_en")}</span>
          </label>
          <label className={`radio${bilingual ? " on" : ""}`}>
            <input
              type="radio"
              data-testid="template-bilingual"
              checked={bilingual}
              onChange={() => setBilingual(true)}
            />
            <span>{t("s_ba81c1a")}</span>
          </label>
        </div>
      </div>
      <div hidden={step !== 8}>
        <div className={signingOn ? "card pad mgt172-step8" : "card pad"} style={{ maxWidth: 760 }}>
          <p>{signingOn || v3 ? [signingOn ? signingLead : mgt172Copy(locale).noSigningReview, confirmTail].filter(Boolean).join(locale === "zh-TW" ? "" : " ") : confirmSentence}</p>
          <table className="t">
            <tbody>
              {summary ? (
                <tr>
                  <td>{t("i_space")}</td>
                  <td data-testid="lease-confirm-space">{confirmSpace(summary)}</td>
                </tr>
              ) : null}
              <tr>
                <td>{t("s_74f19b0")}</td>
                <td data-testid="lease-confirm-tenant">{tenant}</td>
              </tr>
              <tr><td>{t("s_28aabc4")}</td><td>{signingOn ? confirmStart : formatDate(confirmStart, locale, "gregorian", dictionary(locale))}</td></tr>
              <tr><td>{t("i_end_date")}</td><td>{signingOn ? termEnd : formatDate(termEnd, locale, "gregorian", dictionary(locale))}</td></tr>
              <tr><td>{t(signingOn ? "i_term" : "s_02229b6")}</td><td>{signingOn ? confirmMonths + " " + t("s_ce4a62c") : confirmMonths}</td></tr>
              {!signingOn ? <><tr><td>{t("s_aa47e23")}</td><td>{dueDay}</td></tr>
              <tr><td>{t("i_template_lang")}</td><td>{t(bilingual ? "s_ba81c1a" : templateLang === "en" ? "i_template_en" : "i_template_zh")}</td></tr></> : null}
              <tr>
                <td>{t("i_rent_label")}</td>
                <td data-testid="lease-confirm-rent">{money(Number(rent), summary?.currency ?? currency, locale)}</td>
              </tr>
              {firstPeriod?.prorated ? <tr>
                <td>{firstCopy.summary}</td>
                <td data-testid="lease-confirm-first-rent">{money(firstPeriod.rentMinor / 100, firstPeriod.currency, locale)}
                  <div className="hint">{firstPeriod.periodStart} – {firstPeriod.periodEnd}</div><div className="hint">{firstCopy.formula} ({firstPeriod.days} {firstCopy.days})</div></td>
              </tr> : null}
              <tr>
                <td>{t("i_deposit_label")}</td>
                <td data-testid="lease-confirm-deposit">{confirmDeposit(depositMonths, rent, summary?.currency ?? currency, locale, money)}</td>
              </tr>
              {signingOn ? <><tr><td>{t("s_aa47e23")}</td><td>{t("i_due_day",{day:dueDay})}</td></tr>
              <tr><td>{t("i_template_lang")}</td><td>{t(bilingual ? "s_ba81c1a" : templateLang === "en" ? "i_template_en" : "i_template_zh")}</td></tr></> : null}
            </tbody>
          </table>
          {leaving?.tenant ? <p className="hint" data-testid="lease-leaving">{letCopy.limit.replace("{tenant}", () => leaving.tenant!).replace("{date}", dayText(leaving.end)).replace("{start}", dayText(confirmStart))}</p> : null}
          {signingFields}
          {signingOn && step === 8 ? step8Footer() : null}
        </div>
      </div>
      {!(signingOn && step === 8) ? <div className="row" style={{ marginTop: 16, maxWidth: 760 }}>
        {step > firstStep ? (
          <button className="btn" type="button" onClick={goBack} disabled={pending || Boolean(state.leaseHref)}>
            ← {t("s_5bf6faa")}
          </button>
        ) : null}
        <span className="sp" />
        {/* A new node on the last step. Updating the next button in place turns this click into a submit. */}
        {step < 8 ? (
          <button key="wizard-next" className="btn pri" type="button" data-testid="wizard-next" disabled={blocked || (step === 1 && !roomId)} onClick={goNext}>
            {t("s_9cff86c")} →
          </button>
        ) : (
          step8Footer()
        )}
      </div> : null}
      </>}
    </form>
  );
}
