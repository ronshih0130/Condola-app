import React from "react";
import { headers } from "next/headers";
import { HelperSheet } from "@/components/v3/tenant/helper-sheet";
import { makeT } from "@/i18n";
import { helperGroupCopy } from "@/i18n/lanes/line-helper";
import { readHelperSheet } from "@/server/helper-report";
import { helperSheetOpen } from "@/server/helper-sheet";
import { actionHelperSheet } from "@/server/helper-sheet-action";
import { helperSheetPath } from "@/server/line/helper/links";
import { helperSheetLiffId, inLine, SHEET_DONE_PATH } from "@/server/line/helper/sheet-done";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { tenantLeases } from "@/server/queries";

export const dynamic = "force-dynamic";
type Props = { searchParams: Promise<{ group?: string; card?: string }> };

/** The sheet over the LINE chat (PLT-78-AC4). `group` and `card` name the group and the repair; who may see them is asked of the database. */
export default withPageFlagGate({
  flagKey: "helper_group_test",
  flag: session => helperSheetOpen(session),
}, async ({ searchParams }: Props, session) => {
  const { group, card } = await searchParams, t = makeT(session.locale);
  const say = (text: string, next?: React.ReactNode) => <section className="v3-tenant-repair t-sh" data-testid="helper-sheet-none"><p role="status">{text}</p>{next}</section>;
  const sheet = typeof group === "string" ? await readHelperSheet(session, group, typeof card === "string" ? card : null) : null;
  const lease = sheet && (await tenantLeases(session)).find(item => item.lease_id === sheet.leaseId);
  // Not a tenant of this group's lease: no form, and nothing about any other lease of theirs.
  if (!sheet || !lease) return say(t("i_not_found"));
  if (sheet.state === "sent") return say(helperGroupCopy.already);
  // The card is over, also while the helper cannot read new messages: the empty form of the same group stays open.
  if (sheet.state === "lost") return say(helperGroupCopy.lost, <a className="btn pri block" href={helperSheetPath(group!)}>{helperGroupCopy.create}</a>);
  const back = helperSheetLiffId() && inLine((await headers()).get("user-agent")) ? SHEET_DONE_PATH : null, open = sheet.state === "open" ? sheet : null;
  return <HelperSheet locale={session.locale === "en" ? "en" : "zh-TW"} group={group!} card={open?.draftId ?? null} text={open?.text ?? ""} slots={open?.slots ?? []}
    company={lease.firm_name} requestId={globalThis.crypto.randomUUID()} action={actionHelperSheet} back={back}
    messages={{ required: t("i_required"), failed: helperGroupCopy.saveFailed, changed: t("i_helper_draft_changed"), retry: t("im_retry"), size: t("i_photo_size"), type: t("i_photo_type"),
      heic: t("i_photo_heic"), storage: t("i_photo_storage"), limit: t("i_photo_limit"), uploading: t("i_repair_upload_wait") }} />;
});
