"use client";

import React, { useState } from "react";
import { makeT, type Locale } from "@/i18n";
import { brandV3TeamCopy } from "@/i18n/lanes/brand-v3-r5-team";
import type { OrgRole } from "@/server/types";

const ROLES: [OrgRole, string, "roleAdmin" | "roleManager" | "roleAccountant" | "roleMaintenance"][] = [["admin", "i_role_admin", "roleAdmin"], ["manager", "i_role_manager", "roleManager"], ["accountant", "i_role_accountant", "roleAccountant"], ["maintenance", "i_role_maintenance", "roleMaintenance"]];
export const roleNameV4 = (locale: Locale, role: string) => { const found = ROLES.find(([key]) => key === role); return found ? makeT(locale)(found[1]) : ""; };

/** MGT-133-AC2: what a role can and can't do is said where the role is chosen. */
export function RoleSelectV4({ locale, role }: { locale: Locale; role: OrgRole }) {
  const [chosen, setChosen] = useState(role), t = makeT(locale), c = brandV3TeamCopy(locale);
  return <div><label className="b4-f">{t("i_role_label")}<select className="b4-inp" name="role" value={chosen} onChange={event => setChosen(event.target.value as OrgRole)} aria-describedby="b4-team-role">
    {ROLES.map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}</select></label><p id="b4-team-role" className="b4-help">{c[ROLES.find(([key]) => key === chosen)![2]]}</p></div>;
}
export function RoleChoicesV4({ locale }: { locale: Locale }) {
  const t = makeT(locale), c = brandV3TeamCopy(locale);
  return <fieldset className="b4-team-roles"><legend>{t("i_role_label")}</legend>{ROLES.map(([key, label, text]) => <label key={key} className="b4-ck"><input type="radio" name="role" value={key} defaultChecked={key === "manager"} data-testid={`invite-role-${key}`} />
    <span><b>{t(label)}</b><span className="b4-help b4-line">{c[text]}</span></span></label>)}</fieldset>;
}
