"use client";

import React, { useState } from "react";
import { useT } from "@/components/locale";
import { passwordIssues } from "@/server/password";

/** Drawing reset: the two fields and names of 3.0. The rule is one sentence; only the rule it leaves out speaks up. */
export function PasswordFieldsV4({ label, help, error, testId = "new-password", invalidConfirm, accountErrors }: {
  label: string; help: string; error: string; testId?: string; invalidConfirm?: boolean; accountErrors?: boolean;
}) {
  const t = useT(), [password, setPassword] = useState(""), [confirm, setConfirm] = useState("");
  const common = passwordIssues(password).join() === "common", apart = confirm.length > 0 && password !== confirm;
  return <>
    <label className="b4-f">{label}
      <input className="b4-inp" name="password" type="password" data-testid={testId} autoComplete="new-password" value={password} aria-invalid={Boolean(error) || common || undefined} onChange={event => setPassword(event.target.value)} />
      <span className="b4-help">{help}</span>
      {accountErrors && error ? <span className="b4-err" role="alert">{error}</span>
        : common ? <span className="b4-err" role={accountErrors ? "alert" : "status"}>{t("i_pw_common")}</span> : null}
    </label>
    <label className="b4-f">{t("i_password_confirm")}
      <input className="b4-inp" name="confirm" type="password" data-testid="password-confirm" autoComplete="new-password" value={confirm} aria-invalid={invalidConfirm === undefined ? undefined : invalidConfirm || apart || undefined} onChange={event => setConfirm(event.target.value)} />
      {apart || (accountErrors && invalidConfirm) ? <span className="b4-err" role={accountErrors ? "alert" : "status"}>{t("i_pw_mismatch")}</span> : null}
    </label>
  </>;
}
