import { TeamJoin } from "@/components/team-join";
import { brandV2Enabled } from "@/server/brand-v2";
import { shownTerms } from "@/server/shown-terms";

export const dynamic = "force-dynamic";

export default async function JoinPage() {
  return <TeamJoin shown={await shownTerms()} {...(brandV2Enabled() ? { brandV2: true } : {})} />;
}
