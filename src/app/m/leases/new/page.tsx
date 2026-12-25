import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { roomInviteEnabledForOrg, readRoomInviteState } from "@/server/room-invite";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { makeT } from "@/i18n";
import { esignV3PresentationFor } from "@/server/esign/ui-v3";
import { realEmailLaneEnabled } from "@/server/real-email-lane";
import { LeaseWizard } from "@/components/lease-wizard";
import { LeaseNewV4 } from "@/components/v4/lease-new";
import { pageBrandV4 } from "@/server/brand-v4";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { showDemoLineCopy } from "@/server/demo";
import { loadOrgCountry } from "@/server/org-country";
import { listTenants, loadFirm, vacantRooms } from "@/server/queries";
import { getSession } from "@/server/session";
import { tx } from "@/server/db";
import { billingPreviewsEnabled } from "@/server/billing-preview-rules";

export const dynamic = "force-dynamic";

export default async function NewLeasePage({ searchParams }: { searchParams: Promise<{ error?: string; roomId?: string; tenantId?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await guardEffectiveSession(await getSession(), "leases.edit");
  const t = makeT(session.locale);
  const params = await searchParams;
  if (session.role !== "admin" && session.role !== "manager") {
    return <div className="alert bad" data-testid="forbidden">{t("i_forbidden")}</div>;
  }
  const [rooms, tenants, firm, country, billingEnabled] = await Promise.all([
    vacantRooms(session),
    listTenants(session),
    loadFirm(session),
    loadOrgCountry(session.orgId),
    tx(session.userId, (client) => billingPreviewsEnabled(client, session.orgId), { orgId: session.orgId, environment: session.environment }, { readOnly: true }),
  ]);
  const wizardSigningOn = await roomInviteEnabledForOrg(session.orgId) && await esignV3PresentationFor(session);
  const initialTenantId = params.roomId && params.tenantId && rooms.some(room => room.id === params.roomId)
    && await brandV3EnabledForOrg(session.orgId) && await roomInviteEnabledForOrg(session.orgId)
    && (await readRoomInviteState(session,params.roomId))?.some(person=>person.contactId===params.tenantId) ? params.tenantId : undefined;
  if (await pageBrandV4(session.orgId)) {
    return <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      {wizardSigningOn ? <link rel="stylesheet" href="/brand/v3/esign.css" /> : null}
      <LeaseNewV4 rooms={rooms} initialRoomId={params.roomId} initialTenantId={initialTenantId} roomFixed={Boolean(params.roomId)} wizardSigningOn={wizardSigningOn} invitationEmailEnabled={realEmailLaneEnabled(session.orgId, process.env)}
        v3 tenants={tenants} firmLocale={firm.defaultLocale} showLine={showDemoLineCopy(session.environment)} callingCode={country.callingCode} billingEnabled={billingEnabled} notice={<ErrorBanner t={t} error={params.error} />} />
    </>;
  }
  return (
    <>
      <PageHeader title={t("s_c93e6db")} crumb={t("s_fba85ae")} />
      <ErrorBanner t={t} error={params.error} />
      {wizardSigningOn && <>
        {/* eslint-disable-next-line @next/next/no-css-tags */}
        <link rel="stylesheet" href="/brand/v3/esign.css" />
      </>}
      <LeaseWizard
        rooms={rooms}
        initialRoomId={params.roomId}
        initialTenantId={initialTenantId}
        roomFixed={Boolean(params.roomId) && await brandV3EnabledForOrg(session.orgId)}
        wizardSigningOn={wizardSigningOn}
        invitationEmailEnabled={realEmailLaneEnabled(session.orgId, process.env)}
        v3={await brandV3EnabledForOrg(session.orgId)}
        tenants={tenants}
        firmLocale={firm.defaultLocale}
        showLine={showDemoLineCopy(session.environment)}
        callingCode={country.callingCode}
        billingEnabled={billingEnabled}
      />
    </>
  );
}
