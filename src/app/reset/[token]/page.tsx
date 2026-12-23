import { makeT } from "@/i18n";
import { AuthBrand } from "@/components/brand";
import { brandV2Enabled } from "@/server/brand-v2";
import { PasswordFields } from "@/components/password-field";
import { actionReset } from "@/server/auth-actions";
import { describeReset } from "@/server/auth";
import { pageBrandV4 } from "@/server/brand-v4";
import { ResetV4 } from "@/components/v4/forgot";
import { readSession, requestPrefs } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function ResetPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { token } = await params;
  const query = await searchParams;
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const state = query.error === "expired" ? "expired" : await describeReset(token);
  const error =
    query.error === "weak" ? t("i_pw_weak") : query.error === "mismatch" ? t("i_pw_mismatch") : query.error === "expired" ? t("i_reset_expired") : "";
  if (await pageBrandV4((await readSession())?.orgId)) return <ResetV4 locale={prefs.locale} dead={state === "expired"} error={error} fields={{ token }} action={actionReset} />;
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      <form className="card pad" action={actionReset}>
        <h1>{t("i_reset_title")}</h1>
        {state === "expired" ? (
          <>
            <div className="alert bad" data-testid="reset-expired">
              {t("i_reset_expired")}
            </div>
            <a className="btn pri block" href="/forgot" data-testid="reset-resend">
              {t("i_reset_resend")}
            </a>
          </>
        ) : (
          <>
            {error ? <div className="alert bad">{error}</div> : null}
            <input type="hidden" name="token" value={token} />
            <PasswordFields />
            <button className="btn pri block" type="submit" data-testid="reset-submit">
              {t("i_reset_save")}
            </button>
          </>
        )}
      </form>
    </div>
  );
}
