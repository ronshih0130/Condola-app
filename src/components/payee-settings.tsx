import { m176Enabled } from "@/server/mgt176-payee";
import { PayeeAccountFields } from "./payee-account-fields";
import { payeeStrings } from "@/i18n/payee";
import { payeeSettings } from "@/server/payee";
import type { PayeeAccount } from "@/server/payee-rules";
import { actionSavePayee, actionSetLeasePayee } from "@/server/payee-actions";
import type { Session } from "@/server/types";

export async function PayeeSettings({ session }: { session: Session }) {
  const data = await payeeSettings(session);
  if (!data) return null;
  const modern=await m176Enabled(session);
  const s = payeeStrings(session.locale);
  function accountForm(account: PayeeAccount | null) {
    return (
      <form action={actionSavePayee} key={account?.id ?? "new"}>
        <h4>{account ? account.holder_name || account.bank_name || s.company : s.create}</h4>
        {account ? <input type="hidden" name="id" value={account.id} /> : null}
        <PayeeAccountFields locale={session.locale} country={data!.country} account={account} />
        <label className="fg">
          {s.owner}
          <select name="ownerContactId" defaultValue={account?.owner_contact_id ?? ""}>
            <option value="">{s.company}</option>
            {(modern ? [] : data!.owners).map((owner) => <option key={owner.id} value={owner.id}>{owner.display_name}</option>)}
          </select>
        </label>
        <label className="row">
          <input name="isDefault" type="checkbox" defaultChecked={account?.is_default_payee ?? false} />
          {s.defaultPayee}
        </label>
        <button className="btn pri" type="submit">{s.save}</button>
      </form>
    );
  }
  return (
    <section className="card pad" style={{ maxWidth: 720, marginBottom: 16 }}>
      <h3>{s.title}</h3>
      {(modern ? data.accounts.filter(a=>!a.owner_contact_id) : data.accounts).map(accountForm)}
      {accountForm(null)}
      {(modern ? [] : data.leases).map((lease) => (
        <form action={actionSetLeasePayee} key={lease.id}>
          <label>{s.lease}{session.locale === "zh-TW" ? "：" : ": "}{lease.label || s.lease}</label>
          <input name="leaseId" type="hidden" value={lease.id} />
          <select name="accountId" defaultValue={lease.payee_bank_account_id ?? ""}>
            <option value="">{s.inherit}</option>
            {data.accounts.map((a) => <option key={a.id} value={a.id}>{a.owner_contact_id ? s.owner : s.company}{session.locale === "zh-TW" ? "：" : ": "}{a.holder_name || a.id}</option>)}
          </select>
          <button className="btn" type="submit">{s.assign}</button>
        </form>
      ))}
    </section>
  );
}
