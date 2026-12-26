import React from "react";
import { TeamJoin } from "@/components/team-join";
import { InviteFrameV4 } from "@/components/v4/invite";
import { brandV2Enabled } from "@/server/brand-v2";
import { brandV4PublicEnabled } from "@/server/brand-v4";
import { shownTerms } from "@/server/shown-terms";

export const dynamic = "force-dynamic";

export default async function JoinPage() {
  if (brandV4PublicEnabled()) return <InviteFrameV4><TeamJoin shown={await shownTerms()} look="v4" /></InviteFrameV4>;
  return <TeamJoin shown={await shownTerms()} {...(brandV2Enabled() ? { brandV2: true } : {})} />;
}
