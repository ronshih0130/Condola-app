import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { makeT } from "@/i18n";
import { ImportDepositOffer } from "@/components/import-deposit-link";
import { ImportWizard } from "@/components/import-wizard";
import { PageHeader } from "@/components/ui";
import { can } from "@/server/perms";
import { getSession } from "@/server/session";
import { tx } from "@/server/db";
import { loadImportRegion } from "@/server/import-region-context";
import type { ImportRegion } from "@/server/import-region";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { billingPreviewsEnabled } from "@/server/billing-preview-rules";
import { fullBillEnabledForOrg } from "@/server/j32-full-bill-preview";
import { importDepositSwitches } from "@/server/import-deposit-list";
import { importGridEnabledForOrg } from "@/server/b058-import-grid";
import { ImportGridGate } from "@/components/v3/m/import/import-grid";

export const dynamic = "force-dynamic";

export default async function ImportPage() {
  await requireCurrentConsent(undefined, "page");
  const session = await guardEffectiveSession(await getSession(), "props.edit");
  const t = makeT(session.locale);
  if (!can(session, "props.edit")) {
    return (
      <div className="alert bad" data-testid="forbidden">
        {t("i_forbidden")}
      </div>
    );
  }
  let region: ImportRegion | null = null;
  let regionUnavailable = false;
  if (process.env.IMPORT_ERROR_DETAILS_ENABLED === "true") {
    try {
      region = await tx(session.userId, client => loadImportRegion(client, session.orgId),
        { orgId: session.orgId, environment: session.environment });
    } catch {
      regionUnavailable = true;
    }
  }
  // B-058 / DO-2 (MGT-117): brand_v3 and ai_import_grid both ON → the desktop grid for props.edit (admin, manager);
  // everyone else already got the no-permission line above, with no upload (AC12). Both lookups fail closed, and
  // ai_import_grid is read only while brand_v3 is ON. OFF renders exactly today's wizard.
  const v3 = !regionUnavailable && await brandV3EnabledForOrg(session.orgId);
  const grid = v3 && await importGridEnabledForOrg(session.orgId);
  // What the import says about bills (MGT-185a-AC5, MGT-186-AC8) holds only where bills are made from the full preview.
  const bills = !regionUnavailable && await fullBillEnabledForOrg(session.orgId) && await tx(session.userId, client => billingPreviewsEnabled(client, session.orgId),
    { orgId: session.orgId, environment: session.environment }, { readOnly: true }).then(Boolean, () => false);
  const deposits = v3 && await importDepositSwitches(session);
  if (v3 && !grid && await pageBrandV4(session.orgId)) return <ImportDepositOffer on={deposits}><ImportWizard detailsEnabled={Boolean(region)} region={region} bills={bills || undefined} brandV3 look="v4" /></ImportDepositOffer>;
  return (
    <ImportDepositOffer on={deposits}>
      <PageHeader title={t("im_title")} crumb={t("s_e03a6ec")} />
      {regionUnavailable ? <div className="alert bad" data-testid="import-region-unavailable">{t("im_region_unavailable")}</div>
        : grid ? <>
          {/* eslint-disable-next-line @next/next/no-css-tags */}
          <link rel="stylesheet" href="/brand/v3/import-grid.css" />
          <ImportGridGate detailsEnabled={Boolean(region)} region={region} bills={bills || undefined} />
        </>
        : <ImportWizard detailsEnabled={Boolean(region)} region={region} bills={bills || undefined} brandV3={v3 || undefined} />}
    </ImportDepositOffer>
  );
}
