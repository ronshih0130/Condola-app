import { makeT } from "@/i18n";
import { m176Enabled } from "@/server/mgt176-payee";
import { payeeStrings } from "@/i18n/payee";
import { payeeSettings } from "@/server/payee";
import { actionSavePayee, actionSetLeasePayee } from "@/server/payee-actions";
import type { Session } from "@/server/types";
import { LeasePayeeForm, PayeeAccountForm } from "./payee-forms";

export async function PayeeSettings({ session }: { session: Session }) {
  const data = await payeeSettings(session);
  if (!data) return null;
  const modern=await m176Enabled(session);
  const s = payeeStrings(session.locale);
  const failed = makeT(session.locale)("i_generic");
  const accounts = modern ? data.accounts.filter(a=>!a.owner_contact_id) : data.accounts;
  const choices = data.accounts.map((a) => ({
    id: a.id, label: `${a.owner_contact_id ? s.owner : s.company}${session.locale === "zh-TW" ? "：" : ": "}${a.holder_name || a.id}`,
  }));
  return (
    <section className="card pad" style={{ maxWidth: 720, marginBottom: 16 }}>
      <h3>{s.title}</h3>
      {[...accounts, null].map((account) => (
        <PayeeAccountForm key={account?.id ?? "new"} locale={session.locale} country={data.country} account={account}
          owners={modern ? [] : data.owners} failed={failed} save={actionSavePayee} />
      ))}
      {(modern ? [] : data.leases).map((lease) => (
        <LeasePayeeForm key={lease.id} locale={session.locale} lease={lease} accounts={choices} failed={failed} save={actionSetLeasePayee} />
      ))}
    </section>
  );
}
