import { AuthHashForward } from "@/components/auth-hash";
import { makeT, type Locale } from "@/i18n";
import { brandV4LoginCopy } from "@/i18n/lanes/brand-v4-login";
import { inviteQrSvg } from "@/lib/staff-invite-qr";
import { BackupCodesV4 } from "./backup-codes";
import { GateV4 } from "./gate";
import { TwoStepV4 } from "./two-step";

/** Drawn on this server, never by an outside service. A long Email does not fit: then only the key is shown (CoS 2026-12-22). */
function qr(address: string) {
  try { return <div dangerouslySetInnerHTML={{ __html: inviteQrSvg(address) }} />; } catch { return null; }
}

/** Brand 4.0 /login after the password: the code, the first set-up, or the backup codes. Same checks and actions as 3.0. */
export function LoginStepV4({ locale, codes, after, setup, enroll, next, wrong, demo, action }: {
  locale: Locale; codes: string[] | null; after: string; setup: { secret: string; otpauth: string } | null; enroll: boolean; next: string; wrong: boolean; demo: boolean;
  action: (formData: FormData) => void | Promise<void>;
}) {
  const t = makeT(locale), c = brandV4LoginCopy(locale);
  return <GateV4>
    <AuthHashForward />
    {codes ? <BackupCodesV4 codes={codes} next={after} words={c.codes} />
      : <TwoStepV4 setup={setup && { ...setup, qr: qr(setup.otpauth) }} enroll={enroll} next={next} wrong={wrong} action={action}
        words={{ ...c.twoStep, code: t("i_mfa_code"), go: t("i_continue"), other: t("i_other_account"), demo: demo ? t("i_demo_code") : "" }} />}
  </GateV4>;
}
