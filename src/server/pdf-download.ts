import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { makeT } from "@/i18n";
import { writePdfDownload } from "@/server/audit";
import { maybe, svc } from "@/server/db";
import { ownerPrivacy, tenantDisplayNames } from "@/server/auth";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { maskTenantNames } from "@/server/privacy";
import {
  buildLeasePdf,
  buildStatementPdf,
  canDownloadLeasePdf,
  canDownloadStatementPdf,
  type LeasePdfSource,
} from "@/server/pdf-docs";
import { leasePdfSource, statementPdfSource } from "@/server/queries";
import type { Session } from "@/server/types";

function actorRole(session: Session) {
  return session.role ?? session.kind;
}

/** Tenant RLS can see the lease but not the 屋主 contact row. The name is part of the lease they already opened. */
async function ownerNameForLease(session: Session, leaseId: string) {
  const row = await svc(session.userId, (client) =>
    maybe<{ owner_name: string | null }>(
      client,
      `SELECT c.display_name AS owner_name
         FROM leases l
         JOIN property_owners po ON po.property_id = l.property_id AND po.is_primary
         JOIN contacts c ON c.id = po.owner_contact_id
        WHERE l.id = $1
        LIMIT 1`,
      [leaseId],
    ),
  );
  return row?.owner_name ?? null;
}

function leaseSource(row: NonNullable<Awaited<ReturnType<typeof leasePdfSource>>>, ownerName: string | null): LeasePdfSource {
  return {
    id: row.id,
    orgId: row.orgId,
    documentSha256: row.documentSha256,
    currency: row.currency.trim(),
    rentMinor: Number(row.rentMinor),
    depositMinor: Number(row.depositMinor),
    depositMonths: row.depositMonths,
    depositOverrideReason: row.depositOverrideReason,
    dueDay: row.dueDay,
    rentFrequency: row.rentFrequency,
    startDate: row.startDate,
    endDate: row.endDate,
    place: row.place,
    tenant: row.tenant,
    ownerName,
    address: row.address,
    addressDisplay: row.addressDisplay,
    floor: row.floor,
    roomLabel: row.roomLabel,
    scope: row.partial ? "partial" : "whole",
    electricityMethod: row.electricityMethod,
    ratePerKwh: row.ratePerKwh,
    bankName: row.bankName,
  };
}

export async function leasePdfForSession(session: Session, id: string) {
  session = await guardEffectiveSession(session, "props.view");
  if (!canDownloadLeasePdf(session)) return null;
  const row = await leasePdfSource(session, id);
  if (!row) return null;
  if (session.kind === "staff" && row.orgId !== session.orgId) return null;
  const ownerName = row.ownerName ?? (session.kind === "tenant" ? await ownerNameForLease(session, row.id) : null);
  const doc = buildLeasePdf(leaseSource(row, ownerName), makeT(session.locale));
  await writePdfDownload(session.orgId, session.userId, actorRole(session), "leases", row.id, {
    document: "lease",
    document_sha256: doc.footerHash,
  });
  return doc;
}

export async function statementPdfForSession(session: Session, id: string, expectedVersion?: string) {
  session = await guardEffectiveSession(session, "stmt.view");
  if (!canDownloadStatementPdf(session)) return null;
  const found = await statementPdfSource(session, id);
  if (!found) return null;
  const { statement } = found;
  if (expectedVersion !== undefined && expectedVersion !== (statement.versionId ?? "base")) return null;
  if (session.kind === "staff" && statement.orgId !== session.orgId) return null;
  const t = makeT(session.locale);
  let lines = found.lines;
  if (session.kind === "owner") {
    const privacy = await ownerPrivacy(statement.orgId);
    if (!privacy.showName) {
      const names = await tenantDisplayNames(statement.orgId);
      const hidden = t("i_tenant_hidden");
      lines = lines.map((line) => ({
        ...line,
        description: line.description ? maskTenantNames(line.description, names, hidden) : line.description,
      }));
    }
  }
  const doc = buildStatementPdf(
    {
      id: statement.id,
      orgId: statement.orgId,
      ownerName: statement.ownerName,
      periodStart: statement.periodStart,
      periodEnd: statement.periodEnd,
      currency: statement.currency.trim(),
      opening: statement.opening,
      rent: statement.rent,
      directRent: statement.directRent,
      prepayDraws: statement.prepayDraws,
      deposit: statement.deposit,
      calculationPolicy: statement.calculationPolicy,
      other: statement.other,
      fee: statement.fee,
      expenses: statement.expenses,
      payouts: statement.payouts,
      closing: statement.closing,
      lines: lines.map((line) => ({
        lineType: line.lineType,
        description: line.description,
        amount: line.amount,
        date: line.date,
        due: line.due,
        correction: line.correction,
        ownerPart: line.ownerPart,
        settled: line.settled,
        month: line.month,
      })),
      settledOpen: statement.settledOpen,
      settledTaken: statement.settledTaken,
      feeReturned: statement.feeReturned,
      headings: await brandV3EnabledForOrg(session.orgId),
      feeKind: statement.feeKind,
      feePercentBp: statement.feePercentBp,
      feeHybridMode: statement.feeHybridMode,
      feeFixedMinor: statement.feeFixedMinor,
      feeLimited: statement.feeLimited,
      addresses: found.addresses,
      audience: session.kind === "owner" ? "owner" : "staff",
    },
    session.locale,
    session.calendar,
    t,
  );
  await writePdfDownload(session.orgId, session.userId, actorRole(session), "owner_statements", statement.id, {
    document: "statement",
    period: doc.footerHash, version_id: statement.versionId, version_no: statement.versionNo,
  });
  return { ...doc, versionId: statement.versionId, versionNo: statement.versionNo };
}
