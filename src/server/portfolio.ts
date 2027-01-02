import { companyTodaySql } from "./paid-date";
import { recordUsage, usageDedupeKey } from './usage-events';
import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { typedAddressDisplay } from "@/property-address";
import { many, maybe, one, tx } from "./db";
import { FlowError } from "./errors";
import { normalizeContactPhone, contactEmailChanged, contactReplaced } from "../lib/owner-contact";
import { correctWizardLoginOn, lockContactInvitesOn, withdrawContactInvitesOn } from "./portal-invite";
import { toMinor } from "./money";
import { addressKey } from "./owner-import";
import { ownerPhoneChoiceSql } from "./owner-phone";
import { assertPerm } from "./perms";
import { REAL_BILL_SQL, shownElectricity } from "./property-electricity";
import { admitActiveArchiveAncestry, admitRoomMove, lockArchiveAncestry } from "./record-archive-admission";
import { assertCurrentArchiveCaller } from "./record-archive-caller";
import type { Session } from "./types";
import type { Client } from "pg";
import { requireOrgScope } from "./org-guard";

export type SpaceKind = "room" | "whole_unit";
export type ElectricityMethod = "submeter" | "by_reading" | "shared" | "tenant_direct";
export type PortfolioRoomType = "whole_home" | "suite" | "shared_bath" | "studio" | "other";

export type PortfolioRow = {
  line: number;
  propertyName: string;
  address: string;
  ownerName: string;
  ownerEmail: string;
  kind: SpaceKind;
  floor: string;
  roomLabel: string | null;
  roomType: PortfolioRoomType | null;
  areaPing: number | null;
  rentMinor: number;
  tenantName: string | null;
  tenantPhone: string | null;
  tenantEmail: string | null;
  leaseStart: string | null;
  leaseEnd: string | null;
  depositMinor: number | null;
  rentDueDay: number | null;
  electricityMethod: ElectricityMethod;
  ratePerKwh: number | null;
  taipowerKwh: number | null;
  taipowerAmountMinor: number | null;
  openingArrearsMinor: number;
  depositCapReason: string | null;
  rateCapReason: string | null;
  notes: string | null;
};

export type PortfolioPlan = {
  rows: PortfolioRow[];
  owners: { name: string; email: string }[];
  properties: {
    name: string;
    address: string;
    ownerEmail: string;
    defaultKind: SpaceKind;
    spaces: PortfolioRow[];
  }[];
};

const CSV_HEADERS = [
  "物件名稱",
  "地址",
  "屋主姓名",
  "屋主 Email",
  "出租型態",
  "戶別／樓層",
  "房號",
  "房型",
  "坪數",
  "月租",
  "租客姓名",
  "租客電話",
  "租客 Email",
  "起租日",
  "到期日",
  "押金",
  "繳租日",
  "電費方式",
  "每度電價",
  "台電帳單度數",
  "台電帳單金額",
  "期初欠款",
  "押金超過上限原因",
  "電價超過上限原因",
  "備註",
] as const;

const ROOM_TYPES = new Set(["whole_home", "suite", "shared_bath", "studio", "other"]);

export function majorField(minor: string | null | undefined, currency: string) {
  if (minor === null || minor === undefined || minor === "") return "";
  const major = Number(minor) / 100;
  if (!Number.isFinite(major)) return "";
  return currency === "TWD" ? String(Math.round(major)) : String(Math.round(major * 100) / 100);
}

export class PortfolioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortfolioError";
  }
}

function blank(value: string | undefined) {
  const text = (value ?? "").trim();
  return text ? text : null;
}

function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\n") {
      row.push(cell);
      if (row.some((value) => value.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    cell += ch;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((value) => value.trim() !== "")) rows.push(row);
  }
  return rows;
}

function cell(row: string[], index: Map<string, number>, header: string) {
  const at = index.get(header);
  if (at === undefined) return "";
  return row[at] ?? "";
}

function optionalNumber(raw: string, line: number, label: string) {
  const text = raw.trim();
  if (!text) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) throw new PortfolioError(`第 ${line} 列的${label}不是有效數字`);
  return value;
}

function optionalDate(raw: string, line: number, label: string) {
  const text = raw.trim();
  if (!text) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new PortfolioError(`第 ${line} 列的${label}必須是 YYYY-MM-DD`);
  return text;
}

function optionalMinor(raw: string, line: number, label: string) {
  const major = optionalNumber(raw, line, label);
  if (major === null) return null;
  return toMinor(major);
}

/** Turn the sample portfolio CSV into buildings, 屋主, and spaces. */
export function parsePortfolioCsv(text: string): PortfolioPlan {
  const table = parseCsv(text);
  if (table.length < 2) throw new PortfolioError("CSV 沒有資料列");
  const header = table[0].map((value) => value.trim());
  for (const name of CSV_HEADERS) {
    if (!header.includes(name)) throw new PortfolioError(`缺少欄位：${name}`);
  }
  const index = new Map(header.map((name, at) => [name, at]));
  const rows: PortfolioRow[] = [];
  for (let i = 1; i < table.length; i++) {
    const source = table[i];
    const line = i + 1;
    const propertyName = cell(source, index, "物件名稱").trim();
    const address = cell(source, index, "地址").trim();
    const ownerName = cell(source, index, "屋主姓名").trim();
    const ownerEmail = cell(source, index, "屋主 Email").trim().toLowerCase();
    const rental = cell(source, index, "出租型態").trim();
    const floor = cell(source, index, "戶別／樓層").trim();
    const roomLabel = blank(cell(source, index, "房號"));
    const roomTypeRaw = blank(cell(source, index, "房型"));
    if (!propertyName || !address || !ownerName || !ownerEmail || !floor) {
      throw new PortfolioError(`第 ${line} 列缺少物件、地址、屋主或戶別`);
    }
    if (!ownerEmail.includes("@")) throw new PortfolioError(`第 ${line} 列的屋主 Email 不正確`);
    const kind: SpaceKind | null = rental === "分租" ? "room" : rental === "整層" ? "whole_unit" : null;
    if (!kind) throw new PortfolioError(`第 ${line} 列的出租型態必須是分租或整層`);
    let roomType: PortfolioRoomType | null = null;
    if (kind === "room") {
      if (!roomLabel) throw new PortfolioError(`第 ${line} 列的分租空間需要房號`);
      const mapped =
        roomTypeRaw === "套房" || roomTypeRaw === "分租套房"
          ? "suite"
          : roomTypeRaw === "雅房"
            ? "shared_bath"
            : roomTypeRaw === "獨立套房"
              ? "studio"
              : roomTypeRaw === "整層住家"
                ? "whole_home"
                : roomTypeRaw;
      if (!mapped || !ROOM_TYPES.has(mapped)) throw new PortfolioError(`第 ${line} 列的房型不正確`);
      roomType = mapped as PortfolioRoomType;
    } else if (roomLabel || roomTypeRaw) {
      throw new PortfolioError(`第 ${line} 列的整層空間不能有房號或房型`);
    }
    const rentMajor = optionalNumber(cell(source, index, "月租"), line, "月租");
    if (rentMajor === null) throw new PortfolioError(`第 ${line} 列缺少月租`);
    const electricityRaw = cell(source, index, "電費方式").trim();
    const electricityLabels: Record<string, ElectricityMethod> = {
      分表: "submeter",
      依電表度數: "by_reading",
      共同電表: "shared",
      租客自繳: "tenant_direct",
    };
    const electricityMethod = electricityLabels[electricityRaw] ?? null;
    if (!electricityMethod) throw new PortfolioError(`第 ${line} 列的電費方式必須是分表、依電表度數、共同電表或租客自繳`);
    const due = optionalNumber(cell(source, index, "繳租日"), line, "繳租日");
    if (due !== null && (due < 1 || due > 31 || !Number.isInteger(due))) {
      throw new PortfolioError(`第 ${line} 列的繳租日必須是 1 到 31`);
    }
    rows.push({
      line,
      propertyName,
      address,
      ownerName,
      ownerEmail,
      kind,
      floor,
      roomLabel: kind === "room" ? roomLabel : null,
      roomType,
      areaPing: optionalNumber(cell(source, index, "坪數"), line, "坪數"),
      rentMinor: toMinor(rentMajor),
      tenantName: blank(cell(source, index, "租客姓名")),
      tenantPhone: blank(cell(source, index, "租客電話")),
      tenantEmail: blank(cell(source, index, "租客 Email"))?.toLowerCase() ?? null,
      leaseStart: optionalDate(cell(source, index, "起租日"), line, "起租日"),
      leaseEnd: optionalDate(cell(source, index, "到期日"), line, "到期日"),
      depositMinor: optionalMinor(cell(source, index, "押金"), line, "押金"),
      rentDueDay: due,
      electricityMethod,
      ratePerKwh: optionalNumber(cell(source, index, "每度電價"), line, "每度電價"),
      taipowerKwh: optionalNumber(cell(source, index, "台電帳單度數"), line, "台電帳單度數"),
      taipowerAmountMinor: optionalMinor(cell(source, index, "台電帳單金額"), line, "台電帳單金額"),
      openingArrearsMinor: optionalMinor(cell(source, index, "期初欠款"), line, "期初欠款") ?? 0,
      depositCapReason: blank(cell(source, index, "押金超過上限原因")),
      rateCapReason: blank(cell(source, index, "電價超過上限原因")),
      notes: blank(cell(source, index, "備註")),
    });
  }

  const owners = new Map<string, string>();
  const properties = new Map<string, PortfolioPlan["properties"][number] & { keys: Set<string> }>();
  for (const row of rows) {
    const knownOwner = owners.get(row.ownerEmail);
    if (knownOwner && knownOwner !== row.ownerName) {
      throw new PortfolioError(`屋主 Email ${row.ownerEmail} 對到兩個姓名`);
    }
    owners.set(row.ownerEmail, row.ownerName);
    const key = row.propertyName;
    const existing = properties.get(key);
    const spaceKey = row.kind === "room" ? `${row.floor}\n${row.roomLabel}` : row.floor;
    if (!existing) {
      properties.set(key, {
        name: row.propertyName,
        address: row.address,
        ownerEmail: row.ownerEmail,
        defaultKind: row.kind,
        spaces: [row],
        keys: new Set([spaceKey]),
      });
      continue;
    }
    if (existing.address !== row.address) throw new PortfolioError(`物件 ${row.propertyName} 的地址不一致`);
    if (existing.ownerEmail !== row.ownerEmail) throw new PortfolioError(`物件 ${row.propertyName} 的屋主不一致`);
    if (existing.keys.has(spaceKey)) throw new PortfolioError(`第 ${row.line} 列和同一物件的空間重複`);
    existing.keys.add(spaceKey);
    existing.spaces.push(row);
  }
  return {
    rows,
    owners: [...owners.entries()].map(([email, name]) => ({ email, name })),
    properties: [...properties.values()].map((property) => ({
      name: property.name,
      address: property.address,
      ownerEmail: property.ownerEmail,
      defaultKind: property.defaultKind,
      spaces: property.spaces,
    })),
  };
}

function cleanEmail(email: string) {
  const value = email.trim().toLowerCase();
  if (!value) return null;
  if (!value.includes("@")) throw new FlowError("errors.email");
  return value;
}

function cleanPhone(phone: string) {
  if (!phone.trim()) return null;
  const value = normalizeContactPhone(phone);
  if (!value) throw new FlowError("errors.phone");
  return value;
}

function cleanKind(value: string): SpaceKind {
  if (value === "room" || value === "whole_unit") return value;
  throw new FlowError("errors.required");
}

function cleanElectricity(value: string): ElectricityMethod {
  if (value === "submeter" || value === "by_reading" || value === "shared" || value === "tenant_direct") return value;
  throw new FlowError("errors.required");
}

function cleanRoomType(value: string): PortfolioRoomType {
  if (ROOM_TYPES.has(value)) return value as PortfolioRoomType;
  throw new FlowError("errors.required");
}

export async function ensureOwner(client: Client, orgId: string, propertyId: string, ownerContactId: string) {
  const owner = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM contacts
      WHERE id = $1 AND org_id = $2 AND is_owner AND archived_at IS NULL`,
    [ownerContactId, orgId],
  );
  if (!owner) throw new FlowError("errors.required");
  // Two people choosing an owner at the same moment wait for each other, so the second one sees the first one's choice.
  await client.query(`SELECT 1 FROM properties WHERE id = $1 AND org_id = $2 FOR NO KEY UPDATE`, [propertyId, orgId]);
  const links = await many<{ mine: boolean; current: boolean }>(
    client,
    `SELECT po.owner_contact_id = $2 AS mine,
            c.archived_at IS NULL AND (po.effective_to IS NULL OR po.effective_to > ${companyTodaySql("po.org_id")}) AS current
       FROM property_owners po JOIN contacts c ON c.id = po.owner_contact_id AND c.org_id = po.org_id
      WHERE po.property_id = $1`,
    [propertyId, ownerContactId],
  );
  if (links.some((link) => link.mine && link.current)) return;
  // Until an owner can really be replaced (end date, reports, payouts), a second current owner is refused: the old
  // one would keep full access and both would be paid the same rent. An archived or ended owner is not in the way.
  if (links.some((link) => link.current)) throw new FlowError("errors.ownerReplace");
  if (links.some((link) => link.mine)) return;
  // Any primary mark left belongs to an archived or ended owner; the property page would show no owner at all.
  await client.query(`UPDATE property_owners SET is_primary = false WHERE org_id = $1 AND property_id = $2 AND is_primary`, [orgId, propertyId]);
  await client.query(
    `INSERT INTO property_owners (org_id, property_id, owner_contact_id, is_primary, can_view_tenant_phone, effective_from) VALUES ($1, $2, $3, true, ${ownerPhoneChoiceSql("$1")}, ${companyTodaySql("$1")})`,
    [orgId, propertyId, ownerContactId],
  );
}

/** Space and property edits resubmit the owner select (audit R-2). The
 * property's current primary owner (even one archived since) is kept with no
 * write; any other value, co-owners included, must pass ensureOwner's
 * firm/active-owner check. */
async function keepOrEnsureOwner(client: Client, orgId: string, propertyId: string, ownerContactId: string) {
  const linked = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM property_owners
      WHERE org_id = $1 AND property_id = $2 AND owner_contact_id = $3 AND is_primary`,
    [orgId, propertyId, ownerContactId],
  );
  if (linked) return;
  await ensureOwner(client, orgId, propertyId, ownerContactId);
}

/** Edits (B-042b): a blank 屋主 is accepted only while the property has no primary owner link, the same link the
 * edit form reads (spaceEditor). Supplied owners follow the R-2 primary-owner rule above. */
async function ensureOwnerOrKeepEmpty(client: Client, orgId: string, propertyId: string, ownerContactId: string) {
  if (ownerContactId) return keepOrEnsureOwner(client, orgId, propertyId, ownerContactId);
  const primary = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM property_owners WHERE org_id = $1 AND property_id = $2 AND is_primary LIMIT 1`,
    [orgId, propertyId],
  );
  if (primary) throw new FlowError("errors.required");
}

/** The owner page: `propertyIds` are the ticked boxes, `shownPropertyIds` the ones that were ticked when it opened.
 * Only a link the person saw and unticked goes; a link the page didn't show (an archived property, or one added since)
 * stays. A property that already has leases, expenses or statements keeps its owner. */
async function syncOwnerProperties(client: Client, orgId: string, ownerId: string, propertyIds: string[], shownPropertyIds: string[] = []) {
  const unique = [...new Set(propertyIds.filter(Boolean))].sort(); // one order for the locks
  for (const propertyId of unique) {
    if (shownPropertyIds.includes(propertyId)) continue; // Linked when the page opened, and still ticked: nothing to add.
    const property = await maybe<{ id: string }>(
      client,
      `SELECT id::text FROM properties WHERE id = $1 AND org_id = $2 AND archived_at IS NULL`,
      [propertyId, orgId],
    );
    if (!property) throw new FlowError("errors.notFound");
    await ensureOwner(client, orgId, propertyId, ownerId);
  }
  const removed = [...new Set(shownPropertyIds.filter(Boolean))].filter((id) => !unique.includes(id));
  if (!removed.length) return;
  const used = await maybe<{ id: string }>(
    client,
    `SELECT po.id::text FROM property_owners po
      WHERE po.org_id = $1 AND po.owner_contact_id = $2 AND po.property_id = ANY($3::uuid[])
        AND (EXISTS (SELECT 1 FROM leases l WHERE l.org_id = po.org_id AND l.property_id = po.property_id)
          OR EXISTS (SELECT 1 FROM expenses e WHERE e.org_id = po.org_id AND e.property_id = po.property_id)
          OR EXISTS (SELECT 1 FROM owner_statements s WHERE s.org_id = po.org_id AND s.owner_contact_id = po.owner_contact_id))
      LIMIT 1`,
    [orgId, ownerId, removed],
  );
  if (used) throw new FlowError("errors.ownerReplace");
  await client.query(
    `DELETE FROM property_owners
      WHERE org_id = $1 AND owner_contact_id = $2
        AND property_id = ANY($3::uuid[])`,
    [orgId, ownerId, removed],
  );
}

export async function createOwner(
  session: Session,
  input: { name: string; email: string; phone: string; propertyIds: string[] },
) {
  session = await guardEffectiveSession(session, "props.edit");
  assertPerm(session, "props.edit");
  const email = cleanEmail(input.email);
  if (!input.name.trim() || !email) throw new FlowError("errors.required");
  const phone = cleanPhone(input.phone);
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    const taken = await maybe<{ id: string }>(
      client,
      `SELECT id::text FROM contacts WHERE org_id = $1 AND email = $2 AND archived_at IS NULL`,
      [session.orgId, email],
    );
    if (taken) throw new FlowError("errors.emailTaken");
    const contact = await one<{ id: string }>(
      client,
      `INSERT INTO contacts (org_id, is_owner, display_name, email, phone_e164, locale)
       VALUES ($1, true, $2, $3, $4, $5) RETURNING id::text`,
      [session.orgId, input.name.trim(), email, phone, session.locale],
    );
    await syncOwnerProperties(client, session.orgId, contact.id, input.propertyIds);
    return contact.id;
  }), requireOrgScope(session));
}

export async function updateOwner(
  session: Session,
  ownerId: string,
  input: { name: string; email: string; phone: string; propertyIds: string[]; shownPropertyIds?: string[] },
) {
  session = await guardEffectiveSession(session, "props.edit");
  assertPerm(session, "props.edit");
  const email = cleanEmail(input.email);
  if (!input.name.trim()) throw new FlowError("errors.required");
  const phone = cleanPhone(input.phone);
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    await client.query(`SET LOCAL lock_timeout = '3s'`);
    // Confirm scope before contending on the cross-transaction advisory key.
    if (!await maybe(client, `SELECT id FROM contacts WHERE id=$1 AND org_id=$2 AND is_owner
      AND archived_at IS NULL AND app.has_role(org_id,'{admin,manager}')`, [ownerId, session.orgId]))
      throw new FlowError("errors.notFound");
    const pending = await lockContactInvitesOn(client, session.orgId, ownerId);
    const owner = await maybe<{ id: string; user_id: string | null; email: string | null; phone: string | null }>(
      client,
      `SELECT id::text, user_id::text, email::text, phone_e164 AS phone FROM contacts
        WHERE id = $1 AND org_id = $2 AND is_owner AND archived_at IS NULL
          AND app.has_role(org_id,'{admin,manager}') FOR NO KEY UPDATE`,
      [ownerId, session.orgId],
    );
    if (!owner) throw new FlowError("errors.notFound");
    // An imported owner may still have no email. Keep an existing address required.
    if (!email && owner.email?.trim()) throw new FlowError("errors.required");
    const taken = await maybe<{ id: string }>(
      client,
      `SELECT id::text FROM contacts
        WHERE org_id = $1 AND email = $2 AND id <> $3 AND archived_at IS NULL`,
      [session.orgId, email, ownerId],
    );
    if (taken) throw new FlowError("errors.emailTaken");
    const changed = contactReplaced("phone", owner.phone, phone) || contactReplaced("email", owner.email, email);
    const withdrawn = changed
      ? await withdrawContactInvitesOn(client, session.orgId, owner.id, pending, "authenticated", session.role === "admin")
      : false;
    const saved = await client.query(
      `UPDATE contacts
          SET display_name = $3, email = $4, phone_e164 = $5, updated_at = now()
        WHERE id = $1 AND org_id = $2 AND is_owner AND archived_at IS NULL`,
      [owner.id, session.orgId, input.name.trim(), email, phone],
    );
    if (saved.rowCount !== 1) throw new FlowError("errors.notFound");
    if (owner.user_id && contactEmailChanged(owner.email, email))
      await correctWizardLoginOn(client, session.orgId, owner.id, owner.user_id, email, session.environment, "authenticated");
    await syncOwnerProperties(client, session.orgId, owner.id, input.propertyIds, input.shownPropertyIds);
    return { withdrawn, ...(withdrawn && pending.some(i => i.kind === "tenant") ? { tenant: true } : {}) };
  }), requireOrgScope(session));
}

export type PropertyElectricityInput = {
  serial: string;
  split: string;
  bill: string;
  usage: string;
  rate: string;
  /** The last bill, 分攤方式 and 每度電價 as the page showed them when it was opened. Missing: the page is from before they were sent along. */
  opened?: { bill: string; usage: string; split?: string; rate?: string;
    /** MGT-241-AC8, 3.0: the page showed the price of the rooms, so an empty one says that they have several or none. */ rooms?: true };
};

function electricityChoice(value: string): { meterSplit: "none" | "even" | "days_occupied" | "sub_meter"; method: string; rate: boolean } | null {
  const raw = value.trim();
  if (!raw) return null;
  if (raw === "even") return { meterSplit: "even", method: "even", rate: true };
  if (raw === "days" || raw === "days_occupied") return { meterSplit: "days_occupied", method: "by_reading", rate: true };
  if (raw === "sub" || raw === "sub_meter") return { meterSplit: "sub_meter", method: "submeter", rate: true };
  if (raw === "reading" || raw === "by_reading") return { meterSplit: "none", method: "by_reading", rate: true };
  if (raw === "owner") return { meterSplit: "none", method: "shared", rate: false };
  throw new FlowError("errors.required");
}

function optionalMajor(raw: string, field: string) {
  const text = raw.trim();
  if (!text) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) throw new FlowError("errors.amount", { field });
  return value;
}

/** The page shows the last bill of any month. Only what the person changed is registered, never the last bill again for this month.
 * Refused when another bill became the last one since the page was opened: the unchanged half would still be the older bill's. */
async function billToRegister(client: Client, orgId: string, meterId: string, typed: { bill: number; usage: number }, opened: PropertyElectricityInput["opened"]) {
  const shown = opened && (opened.bill.trim() === "" ? null : { bill: Number(opened.bill), usage: Number(opened.usage) });
  if (shown && shown.bill === typed.bill && shown.usage === typed.usage) return false;
  // As propertyEditor reads it. Two bills can end on the same day; the page may have shown either.
  const { rows: last } = await client.query<{ amount: string; usage: string }>(
    `WITH bills AS (SELECT b.* FROM utility_bills b WHERE b.org_id = $1 AND b.meter_id = $2 AND ${REAL_BILL_SQL})
     SELECT total_amount_minor::text AS amount, total_usage::text AS usage FROM bills WHERE period_end = (SELECT max(period_end) FROM bills)`, [orgId, meterId]);
  const isLast = (figures: { bill: number; usage: number }) => last.some((row) => Number(row.amount) === toMinor(figures.bill) && Number(row.usage) === figures.usage);
  if (isLast(typed)) return false;
  const current = shown === undefined ? false : shown === null ? last.length === 0 : isLast(shown);
  if (!current) throw new FlowError("errors.taipowerBillChanged", { field: "bill" });
  return true;
}

/** MGT-238-AC1: 分攤方式 and 每度電價 are as they were when the page was opened, so nobody asked to change them. A page from
 * before it sent them along is compared with the meter: anything else may be typed or only be old, and is refused. */
function electricityKept(input: PropertyElectricityInput, meter: { split_method: string | null; rate_minor: string | null } | null) {
  const price = (raw: string) => (raw.trim() === "" ? null : Number(raw));
  const same = (shown: { split: string; rate: string }) => input.split.trim() === shown.split.trim() && price(input.rate) === price(shown.rate);
  const { split, rate } = input.opened ?? {};
  if (split !== undefined && rate !== undefined) return same({ split, rate });
  if (!meter) return false;
  if (same({ split: "", rate: "" }) || same(shownElectricity(meter))) return true;
  throw new FlowError("errors.joinChanged");
}

/** Taipower number, split, and bill fields. Blank or unchanged bill fields leave existing bills alone. */
async function savePropertyElectricity(
  client: Client,
  session: Session,
  propertyId: string,
  currency: string,
  input: PropertyElectricityInput,
) {
  const serial = input.serial.trim().slice(0, 64);
  const choice = electricityChoice(input.split);
  const split = choice?.meterSplit ?? "none";
  const billRaw = input.bill.trim();
  const usageRaw = input.usage.trim();
  if ((billRaw === "") !== (usageRaw === "")) throw new FlowError("errors.required", { field: billRaw === "" ? "bill" : "usage" });
  const bill = optionalMajor(billRaw, "bill");
  const usage = usageRaw === "" ? null : Number(usageRaw);
  if (usage !== null && (!Number.isFinite(usage) || usage <= 0)) throw new FlowError("errors.amount", { field: "usage" });
  const rate = choice && !choice.rate ? null : optionalMajor(input.rate, "rate");
  const any = Boolean(serial || choice || bill !== null || rate !== null);
  const unit = await maybe<{ id: string }>(
    client,
    `SELECT id::text FROM units WHERE property_id = $1 AND org_id = $2 AND archived_at IS NULL ORDER BY created_at LIMIT 1`,
    [propertyId, session.orgId],
  );
  if (!unit) {
    if (any) throw new FlowError("errors.notFound");
    return;
  }
  const meter = await maybe<{ id: string; split_method: string | null; rate_minor: string | null }>(
    client,
    `SELECT id::text, split_method::text, rate_minor_per_unit::text AS rate_minor FROM meters
      WHERE property_id = $1 AND org_id = $2 AND utility = 'electricity' AND room_id IS NULL AND archived_at IS NULL
      ORDER BY created_at LIMIT 1`,
    [propertyId, session.orgId],
  );
  const kept = electricityKept(input, meter);
  // MGT-241-AC8: opened without a price and left so: every home, room and the meter keep theirs, also with another 分攤方式.
  const ratesStay = !!input.opened?.rooms && !input.opened.rate?.trim() && !input.rate.trim();
  // A price for all that was typed or changed goes to every home and room, also while no 分攤方式 is set: each keeps its own.
  const rateForAll = !choice && !!input.opened?.rooms && input.rate.trim() !== (input.opened.rate ?? "").trim();
  const rateMinor = rate === null ? null : Math.round(rate * 100 * 1e6) / 1e6;
  const rateSource = rate === null ? "bill_average" : "fixed_rate";
  let meterId = meter?.id ?? "";
  if (!meter) {
    if (!any) return;
    const inserted = await one<{ id: string }>(
      client,
      `INSERT INTO meters (
         org_id, property_id, unit_id, utility, usage_unit, label, serial_number, payer, split_method, rate_source, rate_minor_per_unit
       ) VALUES ($1,$2,$3,'electricity','kWh','main',NULLIF($4, ''),'tenant',$5::split_method,$6::rate_source,$7)
       ON CONFLICT (unit_id) WHERE utility = 'electricity' AND room_id IS NULL AND archived_at IS NULL
       DO UPDATE SET serial_number = EXCLUDED.serial_number,
                     split_method = EXCLUDED.split_method,
                     rate_source = EXCLUDED.rate_source,
                     rate_minor_per_unit = EXCLUDED.rate_minor_per_unit
       RETURNING id::text`,
      [session.orgId, propertyId, unit.id, serial, split, rateSource, rateMinor],
    );
    meterId = inserted.id;
  } else if (kept) {
    await client.query(`UPDATE meters SET serial_number = NULLIF($2, ''), updated_at = now() WHERE id = $1 AND org_id = $3`, [meter.id, serial, session.orgId]);
  } else {
    await client.query(
      `UPDATE meters
          SET serial_number = NULLIF($2, ''),
              split_method = $3::split_method,
              rate_source = CASE WHEN $7 THEN rate_source ELSE $4::rate_source END,
              rate_minor_per_unit = CASE WHEN $7 THEN rate_minor_per_unit ELSE $5 END,
              updated_at = now()
        WHERE id = $1 AND org_id = $6`,
      [meter.id, serial, split, rateSource, rateMinor, session.orgId, ratesStay],
    );
  }
  if (bill !== null && usage !== null && await billToRegister(client, session.orgId, meterId, { bill, usage }, input.opened)) {
    await client.query(
      `INSERT INTO utility_bills (
         org_id, meter_id, provider, period_start, period_end, currency, total_amount_minor, total_usage, entered_by
       ) VALUES (
         $1, $2, 'Taipower',
         date_trunc('month', (now() AT TIME ZONE 'Asia/Taipei'))::date,
         (date_trunc('month', (now() AT TIME ZONE 'Asia/Taipei')) + interval '1 month')::date,
         $3, $4, $5, $6
       )
       ON CONFLICT (meter_id, period_start, period_end) DO UPDATE
         SET total_amount_minor = EXCLUDED.total_amount_minor,
             total_usage = EXCLUDED.total_usage`,
      [session.orgId, meterId, currency, toMinor(bill), usage, session.userId],
    );
  }
  if ((choice || rateForAll) && !kept) {
    // In 3.0 the page shows the rooms' own price, so a new one alone is about the price: each home and room keeps how it is charged.
    const priceOnly = !!input.opened?.rooms && input.split.trim() === (input.opened.split ?? "").trim();
    const appliedRate = !choice || choice.rate ? rate : null, method = priceOnly ? null : choice?.method ?? null;
    await client.query(
      `UPDATE units
          SET electricity_method = coalesce($3, electricity_method), rate_per_kwh = CASE WHEN $5 THEN rate_per_kwh ELSE $4 END, updated_at = now()
        WHERE property_id = $1 AND org_id = $2 AND archived_at IS NULL`,
      [propertyId, session.orgId, method, appliedRate, ratesStay],
    );
    await client.query(
      `UPDATE rooms
          SET electricity_method = coalesce($3, electricity_method), rate_per_kwh = CASE WHEN $5 THEN rate_per_kwh ELSE $4 END, updated_at = now()
        WHERE org_id = $2 AND archived_at IS NULL
          AND unit_id IN (SELECT id FROM units WHERE property_id = $1 AND org_id = $2 AND archived_at IS NULL)`,
      [propertyId, session.orgId, method, appliedRate, ratesStay],
    );
  }
}

/** MGT-223: 地址 and 屋主 may both be skipped when a property is made, so an edit may leave them out too. One that is
 * already there can't be emptied. A refusal carries the form's field name. */
export async function updateProperty(
  session: Session,
  propertyId: string,
  input: {
    name: string;
    city: string;
    district: string;
    street: string;
    ownerContactId: string;
    electricity: PropertyElectricityInput;
  },
) {
  session = await guardEffectiveSession(session, "props.edit");
  assertPerm(session, "props.edit");
  if (!input.name.trim()) throw new FlowError("errors.required", { field: "name" });
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    const target = await lockArchiveAncestry(client, session.orgId, {kind:"property",id:propertyId}, true);
    await assertCurrentArchiveCaller(client,session);
    if (target.propertyArchived) throw new FlowError("errors.notFound");
    const property = await maybe<{ country_code: string; currency: string; has_address: boolean }>(
      client,
      `SELECT country_code, currency, btrim(concat(address->>'street', address->>'line')) <> '' AS has_address
         FROM properties WHERE id = $1 AND org_id = $2 AND archived_at IS NULL`,
      [propertyId, session.orgId],
    );
    if (!property) throw new FlowError("errors.notFound");
    const country = property.country_code.trim();
    const city = input.city.trim();
    const district = input.district.trim();
    const street = input.street.trim();
    if (!street && (city || district || property.has_address)) throw new FlowError("errors.required", { field: "street" });
    if (street) {
      const display = country === "TW" ? typedAddressDisplay(city, district, street) : [street, city, district].filter(Boolean).join(", ");
      await client.query(
        `UPDATE properties
            SET name = $3,
                address = address || $4::jsonb,
                address_display = $5,
                updated_at = now()
          WHERE id = $1 AND org_id = $2`,
        [propertyId, session.orgId, input.name.trim(), JSON.stringify({ country, city, district, street }), display],
      );
    } else {
      await client.query(`UPDATE properties SET name = $3, updated_at = now() WHERE id = $1 AND org_id = $2`,
        [propertyId, session.orgId, input.name.trim()]);
    }
    try {
      if (input.ownerContactId) {
        await client.query(`UPDATE property_owners SET is_primary = false WHERE property_id = $1 AND owner_contact_id <> $2`, [
          propertyId,
          input.ownerContactId,
        ]);
      }
      await ensureOwnerOrKeepEmpty(client, session.orgId, propertyId, input.ownerContactId);
    } catch (error) {
      if (error instanceof FlowError) throw new FlowError(error.key, { ...error.vars, field: "ownerContactId" });
      throw error;
    }
    if (input.ownerContactId) {
      await client.query(
        `UPDATE property_owners SET is_primary = true WHERE property_id = $1 AND owner_contact_id = $2`,
        [propertyId, input.ownerContactId],
      );
    }
    await savePropertyElectricity(client, session, propertyId, property.currency.trim(), input.electricity);
    await assertCurrentArchiveCaller(client,session);
  }), requireOrgScope(session));
}

export type SpaceInput = {
  propertyId: string;
  ownerContactId: string;
  kind: string;
  floor: string;
  roomLabel: string;
  roomType: string;
  area: number | null;
  rentMajor: number;
  electricityMethod: string;
  ratePerKwh: number | null;
  rateCapReason: string;
  taipowerKwh: number | null;
  taipowerAmountMajor: number | null;
  notes: string;
};

type SpaceWrite = {
  kind: SpaceKind;
  floor: string;
  roomLabel: string | null;
  roomType: PortfolioRoomType | null;
  area: number | null;
  rentMinor: number;
  electricityMethod: ElectricityMethod;
  ratePerKwh: number | null;
  rateCapReason: string | null;
  taipowerKwh: number | null;
  taipowerAmountMinor: number | null;
  notes: string | null;
};

/** `keepEmpty` (edits only, B-042b): a blank 屋主 or 房型 is passed through as "keep the stored empty"; updateSpace
 * then accepts it only when the stored value is already empty (no primary owner link; room_type 'unspecified'). */
function spaceWrite(input: SpaceInput, keepEmpty = false): SpaceWrite {
  const kind = cleanKind(input.kind);
  const floor = input.floor.trim();
  if (!input.propertyId || (!input.ownerContactId && !keepEmpty) || !floor) throw new FlowError("errors.required");
  if (!Number.isFinite(input.rentMajor) || input.rentMajor < 0) throw new FlowError("errors.amount");
  const roomLabel = input.roomLabel.trim();
  const keepRoomType = keepEmpty && kind === "room" && (input.roomType === "" || input.roomType === "unspecified");
  const roomType = kind === "room" && !keepRoomType ? cleanRoomType(input.roomType) : null;
  if (kind === "room" && !roomLabel) throw new FlowError("errors.required");
  return {
    kind,
    floor,
    roomLabel: kind === "room" ? roomLabel : null,
    roomType,
    area: input.area !== null && Number.isFinite(input.area) ? input.area : null,
    rentMinor: toMinor(input.rentMajor),
    electricityMethod: cleanElectricity(input.electricityMethod),
    ratePerKwh: input.ratePerKwh !== null && Number.isFinite(input.ratePerKwh) ? input.ratePerKwh : null,
    rateCapReason: input.rateCapReason.trim() || null,
    taipowerKwh: input.taipowerKwh !== null && Number.isFinite(input.taipowerKwh) ? input.taipowerKwh : null,
    taipowerAmountMinor:
      input.taipowerAmountMajor !== null && Number.isFinite(input.taipowerAmountMajor)
        ? toMinor(input.taipowerAmountMajor)
        : null,
    notes: input.notes.trim() || null,
  };
}

async function propertyCountry(client: Client, orgId: string, propertyId: string) {
  const property = await maybe<{ country_code: string }>(
    client,
    `SELECT country_code FROM properties WHERE id = $1 AND org_id = $2 AND archived_at IS NULL`,
    [propertyId, orgId],
  );
  if (!property) throw new FlowError("errors.notFound");
  return property.country_code.trim();
}

async function propertyAddressKey(client: Client, orgId: string, propertyId: string) {
  const property = await maybe<{ address_key: string | null; address_display: string | null }>(
    client,
    `SELECT address_key, address_display FROM properties WHERE id = $1 AND org_id = $2`,
    [propertyId, orgId],
  );
  if (!property) return null;
  const key = property.address_key || addressKey(property.address_display ?? "");
  if (key && !property.address_key) {
    await client.query(`UPDATE properties SET address_key = $2 WHERE id = $1 AND address_key IS NULL`, [propertyId, key]);
  }
  return key || null;
}

async function unitForFloor(client: Client, orgId: string, propertyId: string, floor: string, kind: SpaceKind, expectedExisting?: string | null) {
  await admitActiveArchiveAncestry(client, orgId, {kind:"property",id:propertyId});
  const areaUnit = (await propertyCountry(client, orgId, propertyId)) === "TW" ? "ping" : "sqft";
  const key = await propertyAddressKey(client, orgId, propertyId);
  const existing = await maybe<{ id: string; rental_mode: string }>(
    client,
    `SELECT id::text, rental_mode::text FROM units
      WHERE property_id = $1 AND org_id = $2 AND label = $3 AND archived_at IS NULL`,
    [propertyId, orgId, floor],
  );
  if (expectedExisting !== undefined && (existing?.id ?? null) !== expectedExisting) throw new FlowError("errors.notFound");
  if (!existing) {
    const created = await one<{ id: string }>(
      client,
      `INSERT INTO units (org_id, property_id, label, floor, rental_mode, area_unit, import_address_key)
       VALUES ($1, $2, $3, $3, $4, $5, $6) RETURNING id::text`,
      [orgId, propertyId, floor, kind === "room" ? "by_room" : "whole_unit", areaUnit, key],
    );
    await recordUsage(client, { orgId, dimension: 'units', quantity: BigInt(1), occurredAt: new Date(),
      sourceTable: 'units', sourceId: created.id, dedupeKey: usageDedupeKey('units', 'units', created.id) });
    return { id: created.id, areaUnit, created: true };
  }
  const ancestry = await admitActiveArchiveAncestry(client, orgId, {kind:"unit",id:existing.id});
  if (ancestry.propertyId !== propertyId || ancestry.mode !== existing.rental_mode) throw new FlowError("errors.notFound");
  if (key) {
    await client.query(
      `UPDATE units SET import_address_key = COALESCE(import_address_key, $2) WHERE id = $1 AND org_id = $3`,
      [existing.id, key, orgId],
    );
  }
  if (kind === "room" && existing.rental_mode === "whole_unit") throw new FlowError("errors.wholeUnit");
  if (kind === "whole_unit" && existing.rental_mode !== "whole_unit") throw new FlowError("errors.generic");
  return { id: existing.id, areaUnit, created: false };
}

export async function createSpace(session: Session, input: SpaceInput) {
  session = await guardEffectiveSession(session, "props.edit");
  assertPerm(session, "props.edit");
  const write = spaceWrite(input);
  return tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    await admitActiveArchiveAncestry(client, session.orgId, {kind:"property",id:input.propertyId});
    await assertCurrentArchiveCaller(client,session);
    await ensureOwner(client, session.orgId, input.propertyId, input.ownerContactId);
    const unit = await unitForFloor(client, session.orgId, input.propertyId, write.floor, write.kind);
    await assertCurrentArchiveCaller(client,session);
    if (write.kind === "whole_unit") {
      if (!unit.created) throw new FlowError("errors.generic");
      await client.query(
        `UPDATE units
            SET area_value = $2, area_unit = $3, base_rent_minor = $4,
                electricity_method = $5, rate_per_kwh = $6, rate_cap_reason = $7,
                taipower_kwh = $8, taipower_amount_minor = $9, notes = $10, updated_at = now()
          WHERE id = $1 AND org_id = $11`,
        [
          unit.id,
          write.area,
          unit.areaUnit,
          write.rentMinor,
          write.electricityMethod,
          write.ratePerKwh,
          write.rateCapReason,
          write.taipowerKwh,
          write.taipowerAmountMinor,
          write.notes,
          session.orgId,
        ],
      );
      await assertCurrentArchiveCaller(client,session);
      return { kind: "whole_unit" as const, id: unit.id };
    }
    const clash = await maybe<{ id: string }>(
      client,
      `SELECT id::text FROM rooms WHERE unit_id = $1 AND label = $2 AND archived_at IS NULL`,
      [unit.id, write.roomLabel],
    );
    if (clash) throw new FlowError("errors.generic");
    const room = await one<{ id: string }>(
      client,
      `INSERT INTO rooms (
         org_id, unit_id, label, room_type, area_value, area_unit, base_rent_minor,
         electricity_method, rate_per_kwh, rate_cap_reason, taipower_kwh, taipower_amount_minor, notes
       ) VALUES ($1,$2,$3,$4::room_type,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id::text`,
      [
        session.orgId,
        unit.id,
        write.roomLabel,
        write.roomType,
        write.area,
        unit.areaUnit,
        write.rentMinor,
        write.electricityMethod,
        write.ratePerKwh,
        write.rateCapReason,
        write.taipowerKwh,
        write.taipowerAmountMinor,
        write.notes,
      ],
    );
    await assertCurrentArchiveCaller(client,session);
    return { kind: "room" as const, id: room.id };
  }), requireOrgScope(session));
}

export async function updateSpace(session: Session, kind: SpaceKind, spaceId: string, input: SpaceInput) {
  session = await guardEffectiveSession(session, "props.edit");
  assertPerm(session, "props.edit");
  const write = spaceWrite({ ...input, kind }, true);
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    const moveTarget = kind === "room" ? await admitRoomMove(client, session.orgId, spaceId, write.floor) : undefined;
    if (kind !== "room") await admitActiveArchiveAncestry(client, session.orgId, {kind:"unit",id:spaceId});
    await assertCurrentArchiveCaller(client,session);
    if (kind === "whole_unit") {
      const unit = await maybe<{ id: string; property_id: string }>(
        client,
        `SELECT id::text, property_id::text FROM units
          WHERE id = $1 AND org_id = $2 AND rental_mode = 'whole_unit' AND archived_at IS NULL`,
        [spaceId, session.orgId],
      );
      if (!unit) throw new FlowError("errors.notFound");
      await ensureOwnerOrKeepEmpty(client, session.orgId, unit.property_id, input.ownerContactId);
      const country = await propertyCountry(client, session.orgId, unit.property_id);
      await client.query(
        `UPDATE units
            SET label = $3, floor = $3, area_value = $4, area_unit = $5, base_rent_minor = $6,
                electricity_method = $7, rate_per_kwh = $8, rate_cap_reason = $9,
                taipower_kwh = $10, taipower_amount_minor = $11, notes = $12, updated_at = now()
          WHERE id = $1 AND org_id = $2`,
        [
          spaceId,
          session.orgId,
          write.floor,
          write.area,
          country === "TW" ? "ping" : "sqft",
          write.rentMinor,
          write.electricityMethod,
          write.ratePerKwh,
          write.rateCapReason,
          write.taipowerKwh,
          write.taipowerAmountMinor,
          write.notes,
        ],
      );
      await assertCurrentArchiveCaller(client,session);
      return;
    }
    const room = await maybe<{ id: string; unit_id: string; property_id: string; room_type: string }>(
      client,
      `SELECT r.id::text, r.unit_id::text, u.property_id::text, r.room_type::text
         FROM rooms r JOIN units u ON u.id = r.unit_id
        WHERE r.id = $1 AND r.org_id = $2 AND r.archived_at IS NULL`,
      [spaceId, session.orgId],
    );
    if (!room) throw new FlowError("errors.notFound");
    // A blank 房型 may only stay blank: a room that already has a type still needs one (B-042b).
    if (write.roomType === null && room.room_type !== "unspecified") throw new FlowError("errors.required");
    await ensureOwnerOrKeepEmpty(client, session.orgId, room.property_id, input.ownerContactId);
    const unit = await unitForFloor(client, session.orgId, room.property_id, write.floor, "room", moveTarget);
    await assertCurrentArchiveCaller(client,session);
    const clash = await maybe<{ id: string }>(
      client,
      `SELECT id::text FROM rooms
        WHERE unit_id = $1 AND label = $2 AND id <> $3 AND archived_at IS NULL`,
      [unit.id, write.roomLabel, spaceId],
    );
    if (clash) throw new FlowError("errors.generic");
    await client.query(
      `UPDATE rooms
          SET unit_id = $3, label = $4, room_type = COALESCE($5::room_type, room_type), area_value = $6, area_unit = $7,
              base_rent_minor = $8, electricity_method = $9, rate_per_kwh = $10, rate_cap_reason = $11,
              taipower_kwh = $12, taipower_amount_minor = $13, notes = $14, updated_at = now()
        WHERE id = $1 AND org_id = $2`,
      [
        spaceId,
        session.orgId,
        unit.id,
        write.roomLabel,
        write.roomType,
        write.area,
        unit.areaUnit,
        write.rentMinor,
        write.electricityMethod,
        write.ratePerKwh,
        write.rateCapReason,
        write.taipowerKwh,
        write.taipowerAmountMinor,
        write.notes,
      ],
    );
    await assertCurrentArchiveCaller(client,session);
  }), requireOrgScope(session));
}

async function upsertTerms(
  client: Client,
  orgId: string,
  target: { unitId: string | null; roomId: string | null },
  row: PortfolioRow,
) {
  const existing = await maybe<{ id: string }>(
    client,
    target.roomId
      ? `SELECT id::text FROM listing_terms WHERE room_id = $1`
      : `SELECT id::text FROM listing_terms WHERE unit_id = $1`,
    [target.roomId ?? target.unitId],
  );
  const values = [
    row.tenantName,
    row.tenantPhone,
    row.tenantEmail,
    row.leaseStart,
    row.leaseEnd,
    row.depositMinor,
    row.rentDueDay,
    row.depositCapReason,
    row.openingArrearsMinor,
  ];
  if (existing) {
    await client.query(
      `UPDATE listing_terms
          SET tenant_name = $2, tenant_phone = $3, tenant_email = $4, lease_start = $5, lease_end = $6,
              deposit_minor = $7, rent_due_day = $8, deposit_cap_reason = $9, opening_arrears_minor = $10,
              updated_at = now()
        WHERE id = $1 AND org_id = $11`,
      [existing.id, ...values, orgId],
    );
    return;
  }
  await client.query(
    `INSERT INTO listing_terms (
       org_id, unit_id, room_id, tenant_name, tenant_phone, tenant_email, lease_start, lease_end,
       deposit_minor, rent_due_day, deposit_cap_reason, opening_arrears_minor
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [orgId, target.unitId, target.roomId, ...values],
  );
}

async function applySpaceColumns(
  client: Client,
  table: "units" | "rooms",
  id: string,
  orgId: string,
  areaUnit: string,
  row: PortfolioRow,
) {
  await client.query(
    `UPDATE ${table}
        SET area_value = $2, area_unit = $3, base_rent_minor = $4,
            electricity_method = $5, rate_per_kwh = $6, rate_cap_reason = $7,
            taipower_kwh = $8, taipower_amount_minor = $9, notes = $10, updated_at = now()
      WHERE id = $1 AND org_id = $11`,
    [
      id,
      row.areaPing,
      areaUnit,
      row.rentMinor,
      row.electricityMethod,
      row.ratePerKwh,
      row.rateCapReason,
      row.taipowerKwh,
      row.taipowerAmountMinor,
      row.notes,
      orgId,
    ],
  );
}

/** Load a portfolio CSV into the caller's firm. Reuses a building or 屋主 with the same name or email. */
export async function seedPortfolio(session: Session, csv: string) {
  session = await guardEffectiveSession(session, "props.edit");
  assertPerm(session, "props.edit");
  const plan = parsePortfolioCsv(csv);
  await tx(session.userId, async (client) => withEffectiveAuthority(client, session, "props.edit", async () => {
    const names=plan.properties.map(p=>p.name);
    const findProperties=async()=> (await client.query<{id:string}>(`SELECT id::text FROM properties WHERE org_id=$1 AND name=ANY($2::text[]) AND archived_at IS NULL ORDER BY id`,[session.orgId,names])).rows.map(r=>r.id);
    const initial=await findProperties();
    for(const id of initial) { const target=await lockArchiveAncestry(client,session.orgId,{kind:'property',id},true);if(target.propertyArchived)throw new FlowError('errors.notFound'); }
    await assertCurrentArchiveCaller(client,session);
    if(JSON.stringify(initial)!==JSON.stringify(await findProperties()))throw new FlowError('errors.notFound');
    const protectedProperties=new Set(initial);
    const jurisdiction = await one<{ id: string }>(client, `SELECT id FROM jurisdictions WHERE code = 'TW'`);
    const ownerIds = new Map<string, string>();
    for (const owner of plan.owners) {
      const existing = await maybe<{ id: string }>(
        client,
        `SELECT id::text FROM contacts
          WHERE org_id = $1 AND is_owner AND lower(email::text) = $2 AND archived_at IS NULL`,
        [session.orgId, owner.email],
      );
      if (existing) {
        await client.query(`UPDATE contacts SET display_name = $2, updated_at = now() WHERE id = $1`, [
          existing.id,
          owner.name,
        ]);
        ownerIds.set(owner.email, existing.id);
        continue;
      }
      const created = await one<{ id: string }>(
        client,
        `INSERT INTO contacts (org_id, is_owner, display_name, email, locale)
         VALUES ($1, true, $2, $3, 'zh-TW') RETURNING id::text`,
        [session.orgId, owner.name, owner.email],
      );
      ownerIds.set(owner.email, created.id);
    }
    for (const property of plan.properties) {
      const ownerId = ownerIds.get(property.ownerEmail);
      if (!ownerId) throw new PortfolioError(`找不到屋主 ${property.ownerEmail}`);
      let propertyId =
        (
          await maybe<{ id: string }>(
            client,
            `SELECT id::text FROM properties WHERE org_id = $1 AND name = $2 AND archived_at IS NULL`,
            [session.orgId, property.name],
          )
        )?.id ?? "";
      if(propertyId && !protectedProperties.has(propertyId))throw new FlowError('errors.notFound');
      if (!propertyId) {
        const created = await one<{ id: string }>(
          client,
          `INSERT INTO properties (
             org_id, name, address, address_display, address_key, country_code, jurisdiction_id, currency, timezone, default_rental_mode
           ) VALUES ($1,$2,$3::jsonb,$4,$5,'TW',$6,'TWD','Asia/Taipei',$7) RETURNING id::text`,
          [
            session.orgId,
            property.name,
            JSON.stringify({ country: "TW", line: property.address }),
            property.address,
            addressKey(property.address),
            jurisdiction.id,
            property.defaultKind === "room" ? "by_room" : "whole_unit",
          ],
        );
        propertyId = created.id;
        protectedProperties.add(propertyId);
      }
      await ensureOwner(client, session.orgId, propertyId, ownerId);
      await client.query(
        `UPDATE property_owners SET is_primary = (owner_contact_id = $2) WHERE property_id = $1`,
        [propertyId, ownerId],
      );
      for (const space of property.spaces) {
        if (space.kind === "whole_unit") {
          const unit = await unitForFloor(client, session.orgId, propertyId, space.floor, "whole_unit");
          await assertCurrentArchiveCaller(client,session);
          await applySpaceColumns(client, "units", unit.id, session.orgId, "ping", space);
          await upsertTerms(client, session.orgId, { unitId: unit.id, roomId: null }, space);
          continue;
        }
        const unit = await unitForFloor(client, session.orgId, propertyId, space.floor, "room");
        await assertCurrentArchiveCaller(client,session);
        const existingRoom = await maybe<{ id: string }>(
          client,
          `SELECT id::text FROM rooms WHERE unit_id = $1 AND label = $2 AND archived_at IS NULL`,
          [unit.id, space.roomLabel],
        );
        const roomId = existingRoom
          ? existingRoom.id
          : (
              await one<{ id: string }>(
                client,
                `INSERT INTO rooms (org_id, unit_id, label, room_type, area_unit)
                 VALUES ($1,$2,$3,$4::room_type,'ping') RETURNING id::text`,
                [session.orgId, unit.id, space.roomLabel, space.roomType],
              )
            ).id;
        await applySpaceColumns(client, "rooms", roomId, session.orgId, "ping", space);
        if (space.roomType) {
          await client.query(`UPDATE rooms SET room_type = $2::room_type WHERE id = $1`, [roomId, space.roomType]);
        }
        await upsertTerms(client, session.orgId, { unitId: null, roomId }, space);
      }
    }
    await assertCurrentArchiveCaller(client,session);
  }), requireOrgScope(session));
  return plan;
}
