import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { readSession } from "@/server/session";
import { Illustration } from "@/components/v3/illustrations";
import type { Metadata } from "next";
import { MissingPage, missingPageTitle } from "@/components/missing-page";

export const metadata: Metadata = {
  title: { absolute: missingPageTitle },
};

export default async function NotFound() {
  const session = await readSession();
  const v3 = await brandV3EnabledForOrg(session?.orgId);
  return (
    <div className="main">
      {v3 ? <Illustration name="24" /> : null}
      <MissingPage href="/" />
    </div>
  );
}
