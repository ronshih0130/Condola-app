import { LegalDocument } from "@/components/legal-document";
import agreementZh from "../../../content/partner/partner-agreement.zh-TW.md";
import agreementEn from "../../../content/partner/partner-agreement.en.md";

export const dynamic = "force-dynamic";

export default async function PartnerAgreementPage({
  searchParams,
}: { searchParams: Promise<{ locale?: string }> }) {
  // Archived v0.1 links retain their original locale fallback independently of consent.
  const { locale } = await searchParams;
  return <LegalDocument markdown={locale === "en" ? agreementEn : agreementZh} />;
}
