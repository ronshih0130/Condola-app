// Spec-Change: MGT-180 (Round 50, Ron 12/15) — the Brand 3.0 lease page. The host gains one import and one early return
// that yields only when mgt180LeasePage renders (brand_v3 ON, zh-TW); every flag-OFF render is the shipped page.
// These lines are reversed, each exactly once, before the older byte pins compare (wired first in withoutR41R43GapEdits,
// which every lease-page pin already applies through withoutMgt172HostEdits).
const edits: Record<string, readonly (readonly [string, string])[]> = {
  "src/app/m/leases/[id]/page.tsx": [
    ["", "import { mgt180LeasePage } from \"@/components/v3/m/leases/mgt180-page\";\n"],
    ["", "  // MGT-180 (Round 50): the Brand 3.0 lease page. null (brand_v3 OFF, a failed lookup, or EN) keeps the page below unchanged.\n  const v3Page = await mgt180LeasePage({ session, id, query });\n  if (v3Page) return v3Page;\n"],
  ],
  // MGT-180-AC2 (coordinator r1 #6): the old tab pages redirect to their tab under brand_v3, after their own checks.
  "src/app/m/leases/[id]/deposit/page.tsx": [
    ["import { isUuid } from \"@/server/repair-rules\";\n", "import { isUuid } from \"@/server/repair-rules\";\nimport { mgt180OldRoute } from \"@/server/mgt180-old-routes\";\n"],
    ["  if (!isUuid(id)) notFound();\n", "  if (!isUuid(id)) notFound();\n  // MGT-180-AC2: under the 3.0 lease page this page is its 押金 tab.\n  await mgt180OldRoute(session, id, \"deposit\");\n"],
  ],
  "src/app/m/settlement-r3mo/[id]/page.tsx": [
    ["import { displaySampleName } from '@/server/sandbox-data';\n", "import { displaySampleName } from '@/server/sandbox-data';\nimport { mgt180OldRoute } from '@/server/mgt180-old-routes';\n"],
    ["  if(initial.state==='invalid')notFound();\n", "  if(initial.state==='invalid')notFound();\n  // MGT-180-AC2: under the 3.0 lease page this page is its 退租結算 tab.\n  await mgt180OldRoute(session,id,'settlement');\n"],
  ],
  "src/app/m/handover/[leaseId]/page.tsx": [
    ["import { getSession } from \"@/server/session\";\n", "import { getSession } from \"@/server/session\";\nimport { mgt180OldRoute } from \"@/server/mgt180-old-routes\";\n"],
    ["  const { leaseId } = await params;\n", "  const { leaseId } = await params;\n  // MGT-180-AC2: under the 3.0 lease page this page is its 點交 tab.\n  await mgt180OldRoute(session, leaseId, \"handover\");\n"],
  ],
  "src/app/m/leases/[id]/renewal/page.tsx": [
    ["import { RenewalPageV3 } from \"@/components/v3/m/renewal/page\";\n", "import { RenewalPageV3 } from \"@/components/v3/m/renewal/page\";\nimport { mgt180RenewalOldRoute } from \"@/server/mgt180-old-routes\";\n"],
    ["if(lane===\"v3\")return <RenewalPageV3 session={session} params={params}/>;", "if(lane===\"v3\"){await mgt180RenewalOldRoute(session,params);return <RenewalPageV3 session={session} params={params}/>;} // MGT-180-AC2 (OQ-8 keeps the read-only page when no tab)"],
  ],
};
export function withoutMgt180HostEdits(file: string, text: string) {
  return (edits[file] ?? []).reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error(`MGT-180 host edit must apply exactly once: ${file}`);
    return out.replace(after, before);
  }, text);
}
