import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { ManagementEmptyState } from "@/components/management-empty-state";
import { ownerTransferView } from "@/server/owner-transfers";
import { ownerTransferCopy } from "@/i18n/owner-transfer";
import { requireCurrentConsent } from "@/server/consent-gate";
import Link from "next/link";
import { makeT } from "@/i18n";
import { ownerNetLedgerCopy } from "@/i18n/owner-net-ledger";
import { StatementForm } from "@/components/dialogs";
import { StatementChangedChip } from "@/components/statement-changed-chip";
import { Cell, RfTable } from "@/components/rf";
import { ErrorBanner, PageHeader } from "@/components/ui";
import { actionAddExpense } from "@/server/auth-actions";
import { actionStatement } from "@/server/actions";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { moneyLabel, ownerSettlementBig, signedMoney } from "@/server/statement-format";
import { taipeiToday } from "@/server/money";
import { can, rolesFor } from "@/server/perms";
import { listOwners, listProperties, listStatements, statementRoster } from "@/server/queries";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function StatementsPage({ searchParams }: { searchParams: Promise<{ error?: string; month?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const v2 = await brandV2EnabledForOrg(session.orgId);
  const t = makeT(session.locale);
  const deliveryCopy = ownerNetLedgerCopy(session.locale);
  const params = await searchParams;
  const month = params.month && /^\d{4}-\d{2}$/.test(params.month) ? params.month : taipeiToday().slice(0, 7);
  const data = await Promise.all([
    !session.customRole || can(session, "props.view") ? listOwners(session) : Promise.resolve([]),
    listStatements(session),
    statementRoster(session, month),
    !session.customRole || can(session, "props.view") ? listProperties(session) : Promise.resolve([]),
  ]).catch(() => null);
  if (!data) return <p role="alert">{brandV3OwnerStateCopy(session.locale).error}</p>;
  const [owners, statements, roster, properties] = data;
  const transferView = can(session, "month.close") ? await ownerTransferView(session) : null;
  const canGenerate = can(session, "stmt.generate");
  const canExpense = can(session, "exp.add");
  const roleLabel: Record<string, string> = {
    admin: "i_role_admin",
    manager: "i_role_manager",
    accountant: "i_role_accountant",
    maintenance: "i_role_maintenance",
  };
  const denied = t("pm_need", {
    roles: rolesFor("stmt.generate")
      .map((role) => t(roleLabel[role]))
      .join(t("i_list_sep")),
  });
  const dash = "—";
  // TODO(NEEDS-DESIGN): delivery status labels and roster filters.
  return (
    <>
      <PageHeader title={t("s_423eca6")} />
      {transferView && <p><Link className="btn" href="/m/statements/transfers">{ownerTransferCopy(session.locale).entry}</Link></p>}
      <ErrorBanner t={t} error={params.error} />
      <StatementForm
        owners={owners}
        existing={statements.map((row) => ({ ownerId: row.owner_id, month: row.period_start }))}
        month={month}
        canGenerate={canGenerate}
        primary={roster.length > 0}
        deniedReason={denied}
      />
      {canExpense ? (
        <>
        <p style={{ marginTop: 16 }}>
          <Link className="btn" href="/m/expenses" data-testid="open-expenses">
            {t("i_nav_expenses")}
          </Link>
        </p>
        <form className="card pad" action={actionAddExpense} style={{ marginTop: 16, maxWidth: 640 }} data-testid="expense-form">
          <h3>{t("i_add_expense")}</h3>
          <div className="fg">
            <label className="f">{t("i_col_property")}</label>
            <select className="inp" name="propertyId" data-testid="expense-property" defaultValue="">
              <option value="">{t("i_choose")}</option>
              {properties.map((property) => (
                <option key={property.id} value={property.id}>
                  {property.name}
                </option>
              ))}
            </select>
          </div>
          <div className="fg">
            <label className="f">{t("i_description")}</label>
            <input className="inp" name="description" data-testid="expense-description" required />
          </div>
          <div className="fg">
            <label className="f">{t("i_amount_label")}</label>
            <input className="inp" name="amount" data-testid="expense-amount" inputMode="decimal" required />
          </div>
          <div className="fg">
            <label className="f">{t("i_receipt")}</label>
            <input className="inp" name="receipt" data-testid="expense-receipt" required />
          </div>
          <button className={roster.length ? "btn pri" : "btn"} type="submit">
            {t("i_add_expense")}
          </button>
        </form>
        </>
      ) : null}
      <div className="card" style={{ marginTop: 16 }}>
        <div className="hd">
          <h3>{t("i_statement_list")}</h3>
        </div>
        {roster.length === 0 ? (
          <ManagementEmptyState session={session} page="STMT" />
        ) : (
          <RfTable testId="statement-list">
            <thead>
              <tr>
                <th>{t("i_owner")}</th>
                <th>{t("i_col_property")}</th>
                <th>{t("i_fee_rule")}</th>
                <th>{t("i_rent_this_month")}</th>
                <th>{t("i_stmt_payable_closing")}</th>
                <th>{t("i_status")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {roster.map((row) => {
                const period = row.period_start.slice(0, 7);
                if (row.unavailable) return (
                  <tr key={row.id}>
                    <Cell>
                      <b>{row.owner_name}</b>
                      <div className="small muted">{period} · {row.currency}</div>
                    </Cell>
                    <td colSpan={5}><span role="alert">{brandV3OwnerStateCopy(session.locale).error}</span></td>
                    <Cell action>
                      <Link className="btn" href={`/m/statements/${row.id}`}>{t("i_preview")}</Link>
                    </Cell>
                  </tr>
                );
                const figures = row.generated
                  ? ownerSettlementBig({
                      opening: row.opening ?? "0",
                      rent: row.rent ?? "0",
                      other: row.other ?? "0",
                      fee: row.fee ?? "0",
                      expenses: row.expenses ?? "0",
                      payouts: row.payouts ?? "0",
                      closing: row.closing ?? "0",
                    })
                  : null;
                const label = (minor: bigint) => moneyLabel(minor, row.currency, session.locale);
                const signed = (minor: bigint) => signedMoney(minor, row.currency, session.locale, v2);
                const closing = figures?.closing ?? BigInt(0);
                return (
                  <tr key={`${row.owner_id}-${row.currency}-${period}`} data-version-no={row.versionNo} data-version-id={row.id ? row.versionId ?? "base" : undefined}>
                    <Cell>
                      <b>{row.owner_name}</b>
                      <div className="small muted">{period}</div>
                    </Cell>
                    <Cell label={t("i_col_property")}>{row.properties || dash}</Cell>
                    <Cell label={t("i_fee_rule")}>{row.fee_rule || dash}</Cell>
                    <Cell label={t("i_rent_this_month")}>{figures ? label(figures.rent) : dash}</Cell>
                    <Cell label={t("i_stmt_payable_closing")}>
                      {figures && closing < 0 ? (
                        <span className="chip warn" data-testid="owner-owes">
                          {t("owner_owes")} {v2 ? <span className="amount-neg">{signed(closing)}</span> : signed(closing)}
                        </span>
                      ) : figures ? (
                        label(closing)
                      ) : (
                        dash
                      )}
                    </Cell>
                    <Cell label={t("i_status")}>
                      {row.deliveryResult !== undefined ? (
                        <span className={`chip ${row.deliveryResult === null ? "" : ["accepted", "delivered"].includes(row.deliveryResult) ? "ok" : "warn"}`}>
                          {row.deliveryResult === null ? deliveryCopy.noDeliveries : deliveryCopy.result[row.deliveryResult]}
                        </span>
                      ) : (
                        <span className={`chip ${row.generated && row.status !== "draft" ? "ok" : ""}`}>
                          {row.generated && row.status !== "draft" ? t("i_generated") : t("i_not_generated")}
                        </span>
                      )}
                      <StatementChangedChip row={row} t={t} />
                      {row.openingState === "changed" && <> <span className="chip warn" lang="zh-TW" data-testid="stmt-opening-changed">{t("i_stmt_opening_changed")}</span></>}
                      {row.openingState === "unavailable" && <p role="alert" lang="zh-TW">{t("i_stmt_unavailable")}</p>}
                    </Cell>
                    <Cell action>
                      <Link className="btn" href={row.id ? `/m/statements/${row.id}` : `/m/statements/preview?owner=${row.owner_id}&month=${period}`}>
                        {row.openingState === "changed" && canGenerate
                          ? <span lang="zh-TW">{t("i_stmt_go_correct")}</span>
                          : t(row.status === "issued" ? "i_view" : "i_preview")}
                      </Link>
                      {row.status !== "issued" && (canGenerate ? (
                        <form action={actionStatement}>
                          <input type="hidden" name="ownerContactId" value={row.owner_id} />
                          <input type="hidden" name="month" value={period} />
                          <button className={row.generated ? "btn" : "btn pri"} type="submit">
                            {row.generated ? t("s_1bd133f") : t("s_705a524")}
                          </button>
                        </form>
                      ) : (
                        <button className="btn" type="button" disabled title={denied} aria-disabled="true">
                          {row.generated ? t("s_1bd133f") : t("s_705a524")}
                        </button>
                      ))}
                    </Cell>
                  </tr>
                );
              })}
            </tbody>
          </RfTable>
        )}
      </div>
    </>
  );
}
