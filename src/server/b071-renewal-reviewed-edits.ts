/** B-071 S2 / MGT-130 (design r2 §6): reverse only the exact gated host edits, once each, to restore c22020a6. */
export const B071_HOST_BASE = "c22020a6";
export const B071_HOST_EDITS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  "src/app/m/leases/[id]/renewal/page.tsx": [
    [
      "",
      "import { renewalLane } from \"@/server/b071-renewal-lane\";\nimport { RenewalPageV3 } from \"@/components/v3/m/renewal/page\";\n"
    ],
    [
      "const session=await getSession(),{id}=await params,",
      "const session=await getSession();\n // B-071 S2 (design r2 §6, OQ-2): one lane decision per request, before params. off → 404; v3 supersedes legacy.\n const lane=await renewalLane(session.orgId);if(lane===\"off\")notFound();if(lane===\"v3\")return <RenewalPageV3 session={session} params={params}/>;\n const {id}=await params,"
    ]
  ],
  "src/app/m/leases/[id]/layout.tsx": [
    [
      "",
      "import { renewalLayoutBypass } from \"@/server/b071-renewal-lane\";\n"
    ],
    [
      "",
      "  // B-071 S2 (design r2 §6): static renewal route identity, before params, e-sign or lease reads. Legacy lane unchanged.\n  if (await renewalLayoutBypass()) return children;\n"
    ]
  ],
  "src/app/m/leases/[id]/page.tsx": [
    [
      "import { RenewalComparisonEntry } from \"@/components/renewal-comparison-entry\";\n",
      "import { RenewalEntry } from \"@/components/v3/m/renewal/entry\";\n"
    ],
    [
      "{tab === \"summary\" ? <RenewalComparisonEntry session={session} leaseId={id} /> : null}",
      "{tab === \"summary\" ? <RenewalEntry session={session} leaseId={id} /> : null}"
    ]
  ]
};
export function withoutB071HostEdits(path: string, text: string): string {
  const edits = B071_HOST_EDITS[path];
  if (!edits) throw new Error(`No reviewed B-071 host edits for ${path}`);
  return edits.reduce((out, [before, after]) => {
    if (out.split(after).length - 1 !== 1) throw new Error('B-071 host edit must apply exactly once');
    return out.replace(after, before);
  }, text);
}
