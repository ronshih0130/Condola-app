import privacy from "../../../../../content/legal/archive/privacy-v2.1-2026-10-29.md";
import { LegalDocument } from "@/components/legal-document";
import { legalTitle } from "@/server/legal";

export const metadata = {
  title: { absolute: `${legalTitle(privacy)} v2.1（2026-10-29）` },
  robots: { index: false },
};

export default function ArchivedPrivacyPage() {
  return <LegalDocument markdown={privacy} />;
}
