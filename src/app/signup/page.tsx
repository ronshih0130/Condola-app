import { brandV3SignupEnabled } from "@/server/signup-admission";
import { AccountV3 } from "@/components/v3/signup/account";
import type { Metadata } from "next";
import { makeT } from "@/i18n";
import { AuthBrand } from "@/components/brand";
import { brandV2Enabled } from "@/server/brand-v2";
import { SignupForm } from "@/components/signup-form";
import { requestPrefs } from "@/server/session";
import { shownTerms } from "@/server/shown-terms";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const prefs = await requestPrefs();
  return { title: { absolute: makeT(prefs.locale)("i_login_title") } };
}

export default async function SignupPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (await brandV3SignupEnabled()) return <AccountV3 shown={await shownTerms()} error={(await searchParams).error} />;
  const params = await searchParams;
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      <div className="card pad">
        <ol className="steps" data-testid="signup-steps">
          <li className="on">1</li>
          <li>2</li>
          <li>3</li>
          <li>4</li>
        </ol>
        <p className="small muted">{t("i_signup_step", { n: 1 })}</p>
        <h1>{t("i_signup_title")}</h1>
        <SignupForm shown={await shownTerms()} error={params.error} />
      </div>
    </div>
  );
}
