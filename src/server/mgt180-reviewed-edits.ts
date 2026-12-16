// Spec-Change: MGT-180 (Round 50, Ron 12/15) — the Brand 3.0 lease page. The host gains one import and one early return
// that yields only when mgt180LeasePage renders (brand_v3 ON, zh-TW); every flag-OFF render is the shipped page.
// These lines are reversed, each exactly once, before the older byte pins compare (wired first in withoutR41R43GapEdits,
// which every lease-page pin already applies through withoutMgt172HostEdits).
const edits: Record<string, readonly (readonly [string, string])[]> = {
  "src/app/m/leases/[id]/page.tsx": [
    ["", "import { mgt180LeasePage } from \"@/components/v3/m/leases/mgt180-page\";\n"],
    ["", "  // MGT-180 (Round 50): the Brand 3.0 lease page. null (brand_v3 OFF, a failed lookup, or EN) keeps the page below unchanged.\n  const v3Page = await mgt180LeasePage({ session, id, query });\n  if (v3Page) return v3Page;\n"],
  ],
};
export function withoutMgt180HostEdits(file: string, text: string) {
  return (edits[file] ?? []).reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error(`MGT-180 host edit must apply exactly once: ${file}`);
    return out.replace(after, before);
  }, text);
}
