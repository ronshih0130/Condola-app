import { makeT } from "@/i18n";
import { payeeStrings } from "@/i18n/payee";
import { tenantPayee } from "@/server/payee";
import { tenantPayeeDisplay } from "@/server/payee-rules";
import type { Session } from "@/server/types";

export async function TenantPayee({ session, leaseId }: { session: Session; leaseId: string }) {
  const view = tenantPayeeDisplay(await tenantPayee(session, leaseId, true));
  // TEN-59-AC1: nothing about the account for somebody who may not see it.
  if (view.kind === "denied") return null;
  const t = makeT(session.locale);
  const s = payeeStrings(session.locale);
  if (view.kind === "legacy") {
    return <p className="small">{t("i_account_last5", { last5: view.last5 })}</p>;
  }
  if (view.kind === "none") return <p className="small">{s.notSet}</p>;
  const { account, number } = view;

  return (
    <div className="small" data-testid="tenant-payee">
      <p className="b">{account.owner_contact_id ? s.owner : s.company}</p>
      {account.holder_name ? <p>{s.holder}{session.locale === "zh-TW" ? "：" : ": "}{account.holder_name}</p> : null}
      {account.bank_name ? <p>{s.bank}{session.locale === "zh-TW" ? "：" : ": "}{account.bank_name}</p> : null}
      {account.bank_code ? <p>{s.bankCode}{session.locale === "zh-TW" ? "：" : ": "}{account.bank_code}</p> : null}
      {account.branch_code ? <p>{s.branch}{session.locale === "zh-TW" ? "：" : ": "}{account.branch_code}</p> : null}
      <p>{s.number}{session.locale === "zh-TW" ? "：" : ": "}{number}</p>
      {typeof account.details.swift === "string" ? <p>{s.swift}{session.locale === "zh-TW" ? "：" : ": "}{account.details.swift}</p> : null}
      {typeof account.details.routing === "string" ? <p>{s.routing}{session.locale === "zh-TW" ? "：" : ": "}{account.details.routing}</p> : null}
    </div>
  );
}
