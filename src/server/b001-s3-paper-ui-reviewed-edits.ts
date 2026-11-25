// Spec-Change: hub 07-brand/brand-3.0-1113/stories.md MGT-158-AC7 and OWN-37-AC3.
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
