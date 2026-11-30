import { createHash } from "node:crypto";

/**
 * Pins for the exemption lists of the components-basic-spec §9 checks (raw-colour baseline, r16 copy-sweep lists).
 * Each list must equal what its scan finds today AND match its pin here, so a list can never grow alongside a new
 * violation in the same change unnoticed (Codex r1 finding 3 on #7):
 * - a list that shrank (a violation was fixed) lowers its pin in the same change; no approval is needed for that;
 * - a list that grows, or swaps an entry at the same size, raises/re-hashes its pin, and that edit must carry a
 *   `Spec-Change:` line in the PR body plus an approval note next to the pin (who approved, when).
 * The hash is sha256 over the sorted entries joined by "\n" (pinHash below).
 */
export const EXEMPTION_PINS = {
  // src/server/fixtures/raw-colour-baseline.json, entries "file:count". Approved: the frozen state of origin/main
  // 135bb2ea when the check was introduced (#7, components-basic-spec §9).
  rawColourBaseline: { entries: 24, total: 189, sha256: "1a51240954887cb65dfea6b8b98a9d61e9cfe6b0316bea4936eb58e601ded8f2" },
  // src/i18n/copy-guard.test.ts R16_REPLACED_PENDING. Approved: the r16 sweep backlog found when the check was
  // introduced (#7); the sweep itself is a separate change.
  r16ReplacedPending: { entries: 10, total: 10, sha256: "4e6698a9dbb1550514e4b5d0d05df17c15c3bdd9f2dddccdf0cfe06f5a1c5cdd" },
  // src/i18n/copy-guard.test.ts R16_RULE_PENDING. Approved: pre-r16 Brand 3.0 strings found when the check was
  // introduced (#7), sent to the Design Session for Ron's string-by-string decision.
  r16RulePending: { entries: 24, total: 24, sha256: "5a6689b8885b87c8c53e6f1bd315201d49a6c87f6aa369d28f352ac573909343" },
} as const;
export type PinName = keyof typeof EXEMPTION_PINS;

export function pinHash(entries: readonly string[]): string {
  return createHash("sha256").update([...entries].sort().join("\n")).digest("hex");
}

/** null when the list matches its pin; otherwise the reason, telling a shrink (lower the pin) from growth (approval). */
export function pinProblem(name: PinName, entries: readonly string[], total = entries.length,
  pins: Record<PinName, { entries: number; total: number; sha256: string }> = EXEMPTION_PINS): string | null {
  const pin = pins[name];
  if (entries.length === pin.entries && total === pin.total && pinHash(entries) === pin.sha256) return null;
  if (entries.length > pin.entries || total > pin.total) {
    return `${name} grew (${entries.length} entries / ${total} vs pinned ${pin.entries} / ${pin.total}): growing an exemption needs approval — fix the violation instead, or raise the pin in src/server/exemption-pins.ts with an approval note and a Spec-Change line`;
  }
  if (entries.length < pin.entries || total < pin.total) {
    return `${name} shrank (${entries.length} entries / ${total} vs pinned ${pin.entries} / ${pin.total}): lower the pin in src/server/exemption-pins.ts to entries ${entries.length}, total ${total}, sha256 ${pinHash(entries)} (no approval needed)`;
  }
  return `${name} changed at the same size (an entry was swapped): that is growth of a new exemption and needs approval (pin sha256 ${pinHash(entries)})`;
}
