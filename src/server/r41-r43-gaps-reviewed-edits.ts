// Spec-Change: audit 2026-12-14 (prop-audit-review.md) LP-4, PLT-58-AC7, C-2, P-6 and P-2 (進階設定) — the R41/R43 gap pass.
// These host lines are Brand 3.0 only (or need a supplied fact) and leave every flag-OFF render unchanged.
// They are reversed, each exactly once, before the older byte pins compare (wired through withoutMgt172HostEdits,
// which every lease-page and property-host pin already applies first).
import { withoutBrandV4HostEdits } from "./brand-v4-reviewed-edits";
import { withoutMgt180HostEdits } from "./mgt180-reviewed-edits";
import { withoutMgt216HostEdits } from "./mgt216-reviewed-edits";
import { withoutMgt226HostEdits } from "./mgt226-reviewed-edits";
const edits: Record<string, readonly (readonly [string, string])[]> = {
  "src/app/m/leases/[id]/page.tsx": [
    ["", "  // Audit LP-4 and PLT-58-AC7, Brand 3.0 only: no signing gate on a signed lease; an absent phone is 「—」.\n  const v3Gaps = await brandV3EnabledForOrg(session.orgId).catch(() => false);\n"],
    ["{lease.phone || \"•••\"}", "{lease.phone || (v3Gaps ? \"—\" : \"•••\")}"],
    ["<IdvCard check={idCheck} toast={idvToast} />", "<IdvCard check={idCheck} toast={idvToast} signingClosed={v3Gaps && lease.status !== \"draft\" && lease.status !== \"pending_signature\"} />"],
  ],
  "src/app/m/leases/new/page.tsx": [
    ["", "        roomFixed={Boolean(params.roomId) && await brandV3EnabledForOrg(session.orgId)}\n"],
  ],
  "src/components/v3/m/properties/page.tsx": [
    ["", "import {readPropertyLeaseRents} from \"../../../../server/mgt172-room-rows\";\n"],
    ["", "  let leaseRents:Record<string,{amount:string;currency:string}>|undefined;\n"],
    ["", "    // Audit P-6: without the MGT-172 rows, a let room's rent comes from its lease (same rent roll), never the list price.\n    if(!roomRows && data.state===\"ready\" && !data.archived) leaseRents=await readPropertyLeaseRents(session,id).catch(()=>({}));\n"],
    ["", "    leaseRents={leaseRents}\n"],
    ["", "import {sharedMeterEntryVisible} from \"../../../../server/b109-shared-meter\";\nimport {brandV3EnabledForOrg} from \"../../../../server/brand-v3\";\n"],
    ["", "  // MGT-173-AC5/AC6 (audit P-2): 進階設定 › 公用電表 on R41, behind the shared-meter page's own gate (its route's\n  // brand_v3 page flag + sharedMeterView's admission), so the link never leads to a 404 or a no-permission page.\n  const advancedMeter=data.state===\"ready\" && !data.archived && !!roomRows && await brandV3EnabledForOrg(session.orgId).catch(()=>false) && await sharedMeterEntryVisible(session);\n"],
    ["", "    advancedMeter={advancedMeter}\n"],
  ],
};
export function withoutR41R43GapEdits(file: string, text: string) {
  // Spec-Change: MGT-180 (Round 50) — strip the later lease-page host lines first (see mgt180-reviewed-edits.ts).
  return (edits[file] ?? []).reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error(`R41/R43 gap edit must apply exactly once: ${file}`);
    return out.replace(after, before);
  }, withoutMgt180HostEdits(file, withoutMgt216HostEdits(file, withoutMgt226HostEdits(file, withoutBrandV4HostEdits(file, text)))));
}
