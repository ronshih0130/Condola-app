// Spec-Change: hub 07-brand/brand-3.0-1113/stories.md MGT-158-AC7/AC14/AC24 and OWN-37-AC3;
// local 20-build/specs/B-001-s3-esign-review-edges.md (one card and paper-OFF legacy retention).
// Exact authorized presentation deltas only; preserve independently frozen legacy hashes/parity.
function replaceExact(source: string, from: string, to: string, count = 1) {
  if (source.split(from).length - 1 !== count) throw new Error("S3-PAPER-UI-PARITY: unexpected edit shape");
  return source.replaceAll(from, to);
}
export function withoutPaperLeaseUi(source: string) {
  let s = replaceExact(source, 'import { PaperContractEntry } from "@/components/v3/paper-contract/entry";\n', "");
  s = replaceExact(s, 'import { paperContractAvailableFor } from "@/server/paper-contract-v3";\n', "");
  s = replaceExact(s, '  const paperV3 = await paperContractAvailableFor(session);\n', "");
  s = replaceExact(s, '      {paperV3 && (tab === "summary" || tab === "sign") ? <PaperContractEntry place={displaySampleName(lease.place)} tenant={displaySampleName(lease.tenant)} session={session} leaseId={id} esign={lease.esign} status={lease.status} archived={lease.archiveState !== "active"} /> : null}\n', "");
  return replaceExact(s, '      {tab === "sign" && !paperV3 ? (', '      {tab === "sign" ? (');
}
export function withoutPaperOwnerUi(source: string) {
  let s = replaceExact(source, 'import { OwnerPaperEntry } from "@/components/v3/paper-contract/owner-entry";\n', "");
  s = replaceExact(s, '  const contracts = <OwnerPaperEntry session={session} unitId={unitId} roomId={typeof roomId === "string" ? roomId : null} />;\n', "");
  // R15-OWN-FILES composition: only the two approved unit-view slots, never an arbitrary prop removal.
  return replaceExact(s,
    '<OwnerUnitView unit={result.unit} locale={session.locale} calendar={session.calendar} contracts={contracts} />',
    '<OwnerUnitView unit={result.unit} locale={session.locale} calendar={session.calendar} />', 2);
}

export function withoutEsignLeaseUi(source: string) {
  let s = source;
  s = replaceExact(s, "import { EsignPanelV3 } from \"@/components/v3/m/leases/esign-panel\";\n", "");
  s = replaceExact(s, "import { esignV3PresentationFor } from \"@/server/esign/ui-v3\";\n", "");
  s = replaceExact(s, "  // MGT-158-AC7/14: replace click-sign only when covered; keep legacy paper when S3b is OFF.\n  const signingV3 = await esignV3PresentationFor(session);\n", "");
  s = replaceExact(s, "      {signingV3 && (tab === \"summary\" || tab === \"sign\") ? <EsignPanelV3 session={session} leaseId={id}\n        paper={{ place: displaySampleName(lease.place), tenant: displaySampleName(lease.tenant), esign: lease.esign, status: lease.status, archived: lease.archiveState !== \"active\" }} /> : null}\n", "");
  s = replaceExact(s, "paperV3 && !signingV3 && (tab === \"summary\" || tab === \"sign\")", "paperV3 && (tab === \"summary\" || tab === \"sign\")");
  s = replaceExact(s, "href={key === \"sign\" && signingV3 ? `/m/leases/${id}?tab=sign#esign` : `/m/leases/${id}?tab=${key}`}", "href={`/m/leases/${id}?tab=${key}`}");
  // Review r2 retains the legacy ID gates; require their exact shape without stripping them.
  s = replaceExact(s, "          {idBlocked ? (\n", "          {idBlocked ? (\n");
  s = replaceExact(s, "          {!idBlocked ? (\n", "          {!idBlocked ? (\n");
  s = replaceExact(s, "{signingV3 ? null : lease.esign === \"imported\" ? (", "{lease.esign === \"imported\" ? (");
  s = replaceExact(s, "{signingV3 || lease.esign === \"imported\" ? null : (", "{lease.esign === \"imported\" ? null : (");
  return s;
}

export function withoutSigningLayoutUi(source: string) {
  let s = replaceExact(source, 'import { paperContractAvailableFor } from "@/server/paper-contract-v3";\n', "");
  s = replaceExact(s, 'import { brandV3EnabledForOrg } from "@/server/brand-v3";\n', "");
  s = replaceExact(s, '    if (await brandV3EnabledForOrg(session.orgId)) {\n      return children; // The lease page composes the e-sign and paper states as one card.\n    }\n', "");
  return replaceExact(s, '    if (await paperContractAvailableFor(session)) return children;\n', "");
}
