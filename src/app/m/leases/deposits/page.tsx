import { notFound } from "next/navigation";
import { ImportDepositsV4, ImportDepositsFrame } from "@/components/v4/import-deposits";
import { importDepositCopy } from "@/i18n/lanes/import-deposit-list";
import { IMPORT_DEPOSITS_PATH } from "@/lib/import-deposit-list";
import { importDepositBillPreviewOffered, importDepositSwitches, readImportDeposits } from "@/server/import-deposit-list";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

export default withPageFlagGate({
  flagKey: "import_deposit_list",
  flag: session => importDepositSwitches(session),
}, async (_props, session) => {
  const list = await readImportDeposits(session);
  if (list.state === "notAllowed") notFound();
  if (list.state !== "ready") {
    const c = importDepositCopy(session.locale);
    return <ImportDepositsFrame locale={session.locale}>
      <div role="alert" className="b4-note danger"><p>{c.readError}</p>
        <a className="b4-lk" href={IMPORT_DEPOSITS_PATH}>{c.retry}</a>
      </div>
    </ImportDepositsFrame>;
  }
  return <ImportDepositsV4 key={session.orgId} orgId={session.orgId} locale={session.locale}
    calendar={session.calendar} today={list.today} rows={list.rows} canSetKeeper={list.canSetKeeper}
    billPreview={await importDepositBillPreviewOffered(session)} />;
});
