/**
 * B-005 S2a (MGT-160-AC2, AC7…AC9; Ron PR-077; Round 17 / Round 20 「A」): under brand_v3 the lease page's v2 invite and
 * resend controls give way to the 3.0 「租客邀請・{名字}」 cards. The byte-for-byte pin of the lease page (b3-leases)
 * applies exactly these edits in reverse, each exactly once, so any other change still fails it.
 */
export const B005_S2A_LEASE_PAGE_EDITS: ReadonlyArray<readonly [string, string]> = [
  ["import { archiveCopy } from \"@/i18n/record-archive\";\n",
    "import { randomUUID } from \"node:crypto\";\nimport { archiveCopy } from \"@/i18n/record-archive\";\nimport { InviteCardV3 } from \"@/components/v3/m/invite-card\";\nimport { inviteCardCopy } from \"@/i18n/lanes/brand-v3-invite-card\";\nimport { brandV3EnabledForOrg } from \"@/server/brand-v3\";\nimport { leaseInviteCardsV3, type TenantInviteCard } from \"@/server/invite-card\";\n"],
  ["  const tenantActivated = canInvite ? await portalLoginReady(lease.tenant_user_id) : false;\n",
    "  const tenantActivated = canInvite ? await portalLoginReady(lease.tenant_user_id) : false;\n  // B-005 S2a (R17-TEN-INVITE, R20-TEN-INVITE-MULTI, R20-INVITE-ELSEWHERE-L; MGT-160-AC2, AC7…AC9): under brand_v3 the\n  // 3.0 「租客邀請・{名字}」 cards (one per not-joined primary tenant or co-tenant) replace the v2 invite and resend\n  // controls. The reader, not tenantActivated, decides (writer rules). A failed read keeps today's controls.\n  const tenantCards: TenantInviteCard[] | null = canInvite && tab === \"summary\" && await brandV3EnabledForOrg(session.orgId).catch(() => false)\n    ? await leaseInviteCardsV3(session, id).catch(() => null)\n    : null;\n"],
  ["            {canInvite ? (\n",
    "            {canInvite && tenantCards ? (\n              <section key={id} id=\"tenant-invite\" data-lease-page={id} className=\"v3-invite-page\">\n                {/* eslint-disable-next-line @next/next/no-css-tags */}\n                <link rel=\"stylesheet\" href=\"/brand/v3/invite-card.css\" />\n                {tenantCards.map((card) => (\n                  <InviteCardV3\n                    key={`tenant:${card.contactId}:${id}`}\n                    kind=\"tenant\"\n                    contactId={card.contactId}\n                    leaseId={id}\n                    title={inviteCardCopy(session.locale).tenantTitle.replace(\"{name}\", displaySampleName(card.name))}\n                    name={displaySampleName(card.name)}\n                    partyRole={card.role}\n                    data={card.data}\n                    requestId={randomUUID()}\n                    locale={session.locale}\n                  />\n                ))}\n              </section>\n            ) : canInvite ? (\n"],
];

/** The current lease page minus exactly the S2a edits (each must be present once). */
export function withoutB005S2aLeasePageEdits(text: string): string {
  return B005_S2A_LEASE_PAGE_EDITS.reduce((out, [from, to]) => {
    if (out.split(to).length - 1 !== 1) throw new Error(`B-005 S2a lease page edit does not apply exactly once: ${to.trim().slice(0, 60)}`);
    return out.replace(to, from);
  }, text);
}
