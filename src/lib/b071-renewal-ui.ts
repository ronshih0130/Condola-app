import { renewalInputErrors, renewalTerms, renewalDiff, type RenewalChoice, type RenewalInputs } from './b071-renewal';
import { renewalMajor, type RenewalTerms } from './renewal-comparison';

/** B-071 S2 / MGT-130: explicit client projection. A database DTO is never spread across the client boundary. */
export type RenewalChannel = 'in_person' | 'phone' | 'message' | 'other';
export type RenewalSource = 'staff' | 'tenant_app' | 'owner_app' | 'rule';
export type RenewalVersion = { partyKey: string; revision: number; choice: RenewalChoice | null; source: 'staff' | 'tenant_app' | 'owner_app'; channel: RenewalChannel | null; statedOn: string; recordedAt: string; recorderUserId: string };
export type RenewalParty = {
  partyKey: string; side: 'tenant' | 'owner'; name: string; revision: number; choice: RenewalChoice | null; modified: boolean;
  source: RenewalSource | null; channel: RenewalChannel | null; statedOn: string | null; recorderName: string | null; ruleDate: string | null;
  /** An existing, authorised thread only (MGT-130-AC3). Absent when there is none or the viewer cannot write. */
  threadHref: string | null;
  /** hub #234: revision-0 owner on 租金不降就交給管理方 (delegate_unless_lower), not yet resolved by terms. */
  ruleConditional: boolean;
  /** hub #234: the saved new rent is lower than now, so the rule is not consent and the owner decides. */
  ruleLower: boolean;
};
export type RenewalNotice = {
  status: 'active' | 'withdrawn'; giverKey: string | null; giverSide: 'tenant' | 'owner' | null; giverName: string | null;
  source: 'staff' | 'tenant_app' | 'owner_app' | null; channel: RenewalChannel | null; noticeOn: string | null; plannedOn: string | null; modified: boolean;
};
export type RenewalView = {
  leaseId: string; address: string; tenantName: string; endDate: string | null; daysLeft: number | null;
  mutable: boolean; canWrite: boolean; ready: boolean; bothRenew: boolean;
  /** Review r1 #1: candidate terms are needed to resolve a conditional owner rule (租金不降就交給管理方) while the tenant renews. */
  termsNeeded: boolean;
  /** Prefill for the staff intent date: today in the organisation's own timezone (hub #232); null = leave blank. */
  orgToday: string | null;
  /** The open (not voided/cancelled) B-071 successor lease; drives 「查看新租約」 (hub #233). */
  successorLeaseId: string | null;
  intentFingerprint: string; fingerprint: string; noticeRevision: number; termsRevision: number;
  parties: RenewalParty[]; notice: RenewalNotice | null;
  currentTerms: RenewalTerms; savedTerms: RenewalTerms | null; savedRevision: number | null;
  initialInputs: RenewalInputs; depositReason: string;
  depositState: 'none' | 'reason' | 'block' | 'warn'; depositCap: number | null;
  /** Target room/unit lease spans from the existing wizard reader (writers only), for AC5 overlap under the field. */
  targetLeases: { start: string; end: string }[];
};
export type RenewalState = { state: 'ready'; view: RenewalView } | { state: 'error' | 'denied' | 'loading' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CHANNELS = ['in_person', 'phone', 'message', 'other'] as const;
const CHOICES = ['renew', 'decline', 'undecided'] as const;
const int = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const str = (v: unknown) => typeof v === 'string';
const civil = (v: unknown) => typeof v === 'string' && DATE.test(v.slice(0, 10)) ? v.slice(0, 10) : null;
const choiceOf = (v: unknown): RenewalChoice | null => (CHOICES as readonly unknown[]).includes(v) ? v as RenewalChoice : null;
const channelOf = (v: unknown): RenewalChannel | null => (CHANNELS as readonly unknown[]).includes(v) ? v as RenewalChannel : null;

/** Asia/Taipei civil date of one server instant (AC1, b3-rental-turns). */
export function taipeiDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(now);
}
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);
}
/** Taipei ISO timestamp to civil date; never substitutes today. */
export function taipeiCivil(stamp: unknown): string | null {
  if (typeof stamp !== 'string') return null;
  const time = Date.parse(stamp);
  return Number.isFinite(time) ? taipeiDate(new Date(time)) : null;
}

function terms(v: unknown): RenewalTerms | null {
  const t = v as Record<string, unknown> | null;
  if (!t || typeof t !== 'object' || !civil(t.startDate) || !(t.endDate === null || civil(t.endDate)) || !str(t.rentMinor) || !/^\d+$/.test(String(t.rentMinor))
    || !str(t.frequency) || !int(t.dueDay) || !str(t.depositMinor) || !/^\d+$/.test(String(t.depositMinor)) || !str(t.currency) || !int(t.minorUnit) || Number(t.minorUnit) > 4) return null;
  return { startDate: civil(t.startDate)!, endDate: t.endDate === null ? null : civil(t.endDate), rentMinor: String(t.rentMinor), frequency: String(t.frequency), dueDay: Number(t.dueDay),
    depositMinor: String(t.depositMinor), currency: String(t.currency).trim(), minorUnit: Number(t.minorUnit) };
}
function inputsOf(v: unknown): RenewalInputs | null {
  const i = v as Record<string, unknown> | null;
  if (!i || typeof i !== 'object') return null;
  const keys = ['startDate', 'months', 'rent', 'dueDay', 'depositMonths'] as const;
  if (!keys.every(k => typeof i[k] === 'string')) return null;
  return { startDate: String(i.startDate), months: String(i.months), rent: String(i.rent), dueDay: String(i.dueDay), depositMonths: String(i.depositMonths) };
}
export function versions(history: unknown): RenewalVersion[] {
  if (!Array.isArray(history)) return [];
  return history.flatMap(row => {
    const r = row as Record<string, unknown>;
    const source = r?.source === 'staff' || r?.source === 'tenant_app' || r?.source === 'owner_app' ? r.source : null;
    if (!r || !str(r.party_key) || !int(r.revision) || !source || !civil(r.stated_on) || !str(r.recorder_user_id)) return [];
    return [{ partyKey: String(r.party_key), revision: Number(r.revision), choice: choiceOf(r.choice), source, channel: channelOf(r.staff_channel),
      statedOn: civil(r.stated_on)!, recordedAt: str(r.recorded_at) ? String(r.recorded_at) : '', recorderUserId: String(r.recorder_user_id) }];
  });
}
const latest = (all: RenewalVersion[], party: string) => all.filter(v => v.partyKey === party).sort((a, b) => b.revision - a.revision);

function losslessMonths(raw: string | null): string {
  if (raw === null || !/^\d{1,6}(?:\.\d{1,6})?$/.test(raw)) return '';
  const value = Number(raw);
  return Number.isSafeInteger(value * 2) ? String(value) : '';
}
/** r2 §5: copy a stored field only when lossless in the wizard input; otherwise leave it for staff (no 12 / today). */
export function initialInputs(current: RenewalTerms, depositMonths: string | null, saved: RenewalInputs | null): RenewalInputs {
  if (saved) return saved;
  return { startDate: '', months: '', rent: current.frequency === 'monthly' ? renewalMajor(current.rentMinor, current.minorUnit).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') : '',
    dueDay: String(current.dueDay), depositMonths: losslessMonths(depositMonths) };
}

export type RenewalExtras = {
  address: string; tenantName: string; threadId: string | null; canWrite: boolean; today: string;
  recorderNames: Record<string, string>; depositMonths: string | null; targetLeases: { start: string; end: string }[];
  orgToday: string | null;
};
/** Strict allowlist over the S1 b071_read_renewal DTO. Malformed input is an error state, never a guess. */
export function projectRenewal(dto: unknown, extras: RenewalExtras): RenewalView | null {
  const r = dto as Record<string, unknown> | null;
  if (!r || r.status !== 'ready' || !str(r.leaseId) || !UUID.test(String(r.leaseId)) || typeof r.mutable !== 'boolean' || typeof r.ready !== 'boolean'
    || !str(r.intentFingerprint) || !str(r.fingerprint) || !int(r.intentRevision) || !int(r.noticeRevision) || !int(r.termsRevision) || !Array.isArray(r.owners)) return null;
  const current = terms(r.currentTerms);
  if (!current) return null;
  const all = versions(r.history);
  const party = (key: string, side: 'tenant' | 'owner', name: string, revision: number, choice: RenewalChoice | null, rule: { rule: unknown; ruleRevision: unknown; ruleDate: unknown } | null): RenewalParty => {
    const head = revision > 0 ? latest(all, key)[0] : undefined;
    const ruleDerived = revision === 0 && rule !== null && choice === 'renew' && rule.rule !== null && rule.rule !== undefined;
    return { partyKey: key, side, name, revision, choice: revision > 0 || ruleDerived ? choice : null, modified: revision > 1,
      source: ruleDerived ? 'rule' : head?.source ?? null, channel: head?.source === 'staff' ? head.channel : null, statedOn: head?.statedOn ?? null,
      recorderName: head?.source === 'staff' ? extras.recorderNames[head.recorderUserId] ?? null : null,
      ruleDate: ruleDerived && int(rule!.ruleRevision) && Number(rule!.ruleRevision) > 0 ? taipeiCivil(rule!.ruleDate) : null,
      threadHref: side === 'tenant' && extras.canWrite && extras.threadId && UUID.test(extras.threadId) ? `/m/messages/${extras.threadId}` : null,
      ruleConditional: side === 'owner' && revision === 0 && rule?.rule === 'delegate_unless_lower' && choice !== 'renew', ruleLower: false };
  };
  const tenantChoice = choiceOf(r.tenantChoice);
  const parties: RenewalParty[] = [party('tenant', 'tenant', extras.tenantName, Number(r.intentRevision), tenantChoice, null)];
  for (const raw of r.owners) {
    const o = raw as Record<string, unknown>;
    if (!o || !str(o.partyKey) || !/^owner:[0-9a-f-]{36}$/i.test(String(o.partyKey)) || !str(o.name) || !int(o.revision) || !choiceOf(o.choice)) return null;
    parties.push(party(String(o.partyKey), 'owner', String(o.name), Number(o.revision), choiceOf(o.choice), { rule: o.rule, ruleRevision: o.ruleRevision, ruleDate: o.ruleDate }));
  }
  // OQ-4: tenant AND every owner (a rule-derived owner renew counts); no owners → the tenant alone.
  const bothRenew = tenantChoice === 'renew' && (r.owners as Record<string, unknown>[]).every(o => o.choice === 'renew');
  // A revision-0 owner on delegate_unless_lower resolves only once a candidate monthly rent exists (OQ-4, OWN-36).
  const conditional = (o: Record<string, unknown>) => o.revision === 0 && o.rule === 'delegate_unless_lower';
  const termsNeeded = r.proposalEditable === true ||
    (tenantChoice === 'renew' && (r.owners as Record<string, unknown>[]).every(o => o.choice === 'renew' || conditional(o)));
  const saved = r.savedTerms as Record<string, unknown> | null;
  const savedInputs = saved && typeof saved === 'object' ? inputsOf(saved.inputs) : null;
  const savedTerms = savedInputs ? renewalTerms(savedInputs, current.currency, current.minorUnit) : null;
  // With saved terms in the read, a still-unresolved conditional owner means that saved rent is lower than now.
  if (savedTerms) for (const p of parties) p.ruleLower = p.ruleConditional;
  const policy = r.depositPolicy as Record<string, unknown> | null;
  const depositState = (['none', 'reason', 'block', 'warn'] as const).find(s => s === r.depositState) ?? 'none';
  const cap = policy && policy.regional_enabled === true ? (policy.max_months === null || policy.max_months === undefined ? null : Number(policy.max_months)) : 2;
  const end = current.endDate;
  return {
    leaseId: String(r.leaseId).toLowerCase(), address: extras.address, tenantName: extras.tenantName, endDate: end,
    daysLeft: end ? daysBetween(extras.today, end) : null, mutable: r.mutable, canWrite: extras.canWrite, ready: r.ready, bothRenew, termsNeeded,
    orgToday: extras.orgToday && DATE.test(extras.orgToday) ? extras.orgToday : null,
    successorLeaseId: str(r.successorLeaseId) && UUID.test(String(r.successorLeaseId)) ? String(r.successorLeaseId).toLowerCase() : null,
    intentFingerprint: String(r.intentFingerprint), fingerprint: String(r.fingerprint), noticeRevision: Number(r.noticeRevision), termsRevision: Number(r.termsRevision),
    parties, notice: deriveNotice(r.notice, r.noticeVersion, parties),
    currentTerms: current, savedTerms, savedRevision: savedTerms && saved && int(saved.revision) ? Number(saved.revision) : null,
    initialInputs: initialInputs(current, extras.depositMonths, savedInputs),
    depositReason: saved && typeof saved.deposit_override_reason === 'string' ? saved.deposit_override_reason : '',
    depositState, depositCap: Number.isFinite(cap) ? cap : null, targetLeases: extras.canWrite ? extras.targetLeases : [],
  };
}

/**
 * The single effective notice (OQ-5) from the staff read's current notice version (hub #232: a withdrawn notice keeps
 * its planned date, as on R31-STAFF). Giver = the party the version names; an unknown (legacy) giver is never guessed.
 * Without a managed head, a legacy effective notice shows only its date.
 */
export function deriveNotice(effective: unknown, version: unknown, parties: RenewalParty[]): RenewalNotice | null {
  const v = version as Record<string, unknown> | null;
  if (v && typeof v === 'object' && (v.status === 'active' || v.status === 'withdrawn')) {
    const giver = str(v.giverPartyKey) ? parties.find(p => p.partyKey === v.giverPartyKey) ?? null : null;
    const source = v.source === 'staff' || v.source === 'tenant_app' || v.source === 'owner_app' ? v.source : null;
    return { status: v.status, giverKey: giver?.partyKey ?? null, giverSide: giver?.side ?? null, giverName: giver?.name ?? null,
      source, channel: source === 'staff' ? channelOf(v.channel) : null, noticeOn: civil(v.noticeOn), plannedOn: civil(v.plannedOn),
      modified: v.status === 'active' && v.corrected === true };
  }
  const n = effective as Record<string, unknown> | null;
  const planned = n && typeof n === 'object' ? civil(n.planned_on) : null;
  return planned ? { status: 'active', giverKey: null, giverSide: null, giverName: null, source: null, channel: null, noticeOn: null, plannedOn: planned, modified: false } : null;
}

/** AC5: which existing wizard message applies to each field. Validation is the shared S1 renewalInputErrors. */
export type RenewalFieldCode = 'dateRequired' | 'dateInvalid' | 'incomplete' | 'amountRequired' | 'halfStep';
export function renewalFieldCodes(inputs: RenewalInputs, currency: string, minorUnit: number): Partial<Record<keyof RenewalInputs, RenewalFieldCode>> {
  const errors = renewalInputErrors(inputs, currency, minorUnit), out: Partial<Record<keyof RenewalInputs, RenewalFieldCode>> = {};
  for (const [key, text] of Object.entries(errors) as [keyof RenewalInputs, string][]) {
    out[key] = text === '請填日期。' ? 'dateRequired' : text === '請輸入有效的日期。' ? 'dateInvalid' : text === '請填金額。' ? 'amountRequired'
      : text === '押金以 0.5 個月為單位' ? 'halfStep' : 'incomplete';
  }
  return out;
}
export function renewalComparison(current: RenewalTerms, inputs: RenewalInputs) {
  const next = renewalTerms(inputs, current.currency, current.minorUnit);
  return next ? { terms: next, diff: renewalDiff(current, next) } : null;
}
export const RENEWAL_CHANNELS = CHANNELS;
export const RENEWAL_CHOICES = CHOICES;

/** Client-visible action reply only: status words, field codes and revision; never the database result. */
export type RenewalReply = {
  status: 'saved' | 'ready' | 'conflict' | 'invalid' | 'invalid_date' | 'not_ready' | 'denied' | 'error';
  fields?: Partial<Record<keyof RenewalInputs, RenewalFieldCode>>; deposit?: 'reason' | 'block'; revision?: number;
  /** Compare step only: the fingerprint for exactly these savable inputs; R2 may return it with not_ready. */
  fingerprint?: string; reason?: 'owner';
  /** hub #234: owners whose 租金不降就交給管理方 rule does not accept these terms (new rent lower than now). */
  ruleOwners?: string[];
};
/** compare step: what the page showed, so a lost update is refused instead of silently adopted. */
export type RenewalTermsCheck = {
  leaseId: string; inputs: RenewalInputs; depositReason: string;
  base: { termsRevision: number; noticeRevision: number; parties: string };
};
/** save step: the compared S1 fingerprint and one request id, reused unchanged for a lost-reply retry. */
export type RenewalTermsForm = { leaseId: string; requestId: string; fingerprint: string; inputs: RenewalInputs; depositReason: string };
export function renewalStatusReply(status: unknown, revision?: unknown): RenewalReply {
  if (status === 'saved') return { status: 'saved', ...(Number.isInteger(revision) ? { revision: Number(revision) } : {}) };
  if (status === 'conflict' || status === 'locked' || status === 'stale') return { status: 'conflict' };
  if (status === 'invalid_date') return { status: 'invalid_date' };
  return { status: 'error' };
}
/** The revision tokens the page showed for every party stream, in server order. */
export const partyRevisions = (tenantRevision: unknown, owners: unknown): string =>
  ['tenant:' + String(tenantRevision), ...(Array.isArray(owners) ? owners as { partyKey?: unknown; revision?: unknown }[] : []).map(o => `${String(o.partyKey)}:${String(o.revision)}`)].join(',');
