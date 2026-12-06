import { PhotoRepairForm } from "@/components/v3/m/photo-repair/form";
import { brandV3NavigationCopy } from "@/i18n/lanes/brand-v3";
import { photoRepairCopy as copy } from "@/i18n/lanes/brand-v3-photo-repair";
import { photoRepairBackHref, photoRepairChoices, photoRepairEnabledForOrg, photoRepairPrefill } from "@/server/b074-photo-repair";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

// B-074 / MGT-143-AC3: both gates precede query params and the choice/prefill readers.
export default withPageFlagGate({
  flagKey: "photo_repair_v1",
  flag: async session => (await brandV3EnabledForOrg(session.orgId)) && (await photoRepairEnabledForOrg(session.orgId)),
}, async ({ searchParams }: { searchParams: Promise<{ from?: string | string[] }> }, session) => {
  const { from } = await searchParams;
  const back = photoRepairBackHref(from);
  const title = <div className="v3-photo-title"><span>{brandV3NavigationCopy(session.locale).maintenance} › {copy.title}</span></div>;
  const failure = (state: "forbidden" | "unavailable") => <div className="v3-photo" data-testid="photo-repair-v3" data-state={state}>
    <link rel="stylesheet" href="/brand/v3/photo-repair.css" />{title}<p role="alert">{copy.unavailable}</p></div>;
  try {
    const view = await photoRepairChoices(session);
    if (view.state !== "ready") return failure(view.state);
    const initialUnitId = await photoRepairPrefill(session, from);
    const storageScope = JSON.stringify([session.orgId, session.userId, session.sessionId, back]);
    return <div className="v3-photo" data-testid="photo-repair-v3" data-state={view.units.length ? "ready" : "empty"}>{title}
      <PhotoRepairForm key={storageScope} units={view.units} initialUnitId={initialUnitId} cancelHref={back}
        storageScope={storageScope} />
    </div>;
  } catch { return failure("unavailable"); }
});
