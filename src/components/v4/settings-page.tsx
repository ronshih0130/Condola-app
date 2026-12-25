import React, { type ReactNode } from "react";
import { m176Enabled } from "@/server/mgt176-payee";
import { ownerViewRead } from "@/server/b073-owner-view";
import { logServerError } from "@/server/errors";
import { partnerConsentHistory, readPartnerState } from "@/server/partner-consent";
import { payeeSettings } from "@/server/payee";
import type { Session } from "@/server/types";
import { SettingsV4, type PayeeV4, type SettingsDataV4, type SettingsQueryV4 } from "./settings";

/** A part that can't be read says so itself; the rest of the page still works. A redirect stays a redirect. */
async function part<T>(name: string, read: () => Promise<T>): Promise<T | "failed"> {
  try { return await read(); } catch (error) {
    if (String((error as { digest?: unknown } | null)?.digest ?? "").startsWith("NEXT_")) throw error;
    logServerError(name, error);
    return "failed";
  }
}

/** Today's reads, with today's rule while MGT-176 is on: owners' accounts and the leases then have their own pages. */
async function payeeRead(session: Session): Promise<PayeeV4 | null> {
  const data = await payeeSettings(session, true);
  if (!data || !await m176Enabled(session)) return data;
  return { ...data, accounts: data.accounts.filter(account => !account.owner_contact_id), owners: [], leases: [], elsewhere: data.accounts.some(account => account.owner_contact_id) };
}
async function consentRead(session: Session) {
  const state = session.partnerConsent ?? await readPartnerState(session);
  return !state.active || session.kind !== "staff" ? [] : partnerConsentHistory({ ...session, partnerConsent: state });
}

export async function SettingsV4Page({ session, query, mail, ...rest }: {
  session: Session; query: SettingsQueryV4; mail: SettingsDataV4["mail"]; more: { retention: boolean; platform: boolean }; plan: ReactNode; notice: ReactNode; trial: ReactNode;
}) {
  const payee = await part("b4_settings_payee", () => payeeRead(session)), view = await ownerViewRead(session), consents = await part("b4_settings_consent", () => consentRead(session));
  return <SettingsV4 locale={session.locale} query={query} data={{ payee, mail, view, consents }} {...rest} />;
}
