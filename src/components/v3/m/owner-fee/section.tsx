"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import type { Locale } from "../../../../i18n";
import type { OwnerFeeView } from "../../../../server/owner-fee";
import { actionSaveOwnerFee } from "../../../../server/owner-fee-actions";
import { afterSave, OwnerFeeCard, type LastSave } from "./card";

export function OwnerFeeSection({ locale, ownerId, view, report, card: Card = OwnerFeeCard }: { locale: Locale; ownerId: string; view: OwnerFeeView; report?: string; card?: typeof OwnerFeeCard }) {
  const router = useRouter(), [last, setLast] = useState<LastSave>();
  // The page comes back as a new view: the card starts again from it, with the last save and its month.
  return <Card key={JSON.stringify(view)} last={last} locale={locale} ownerId={ownerId} view={view} report={report} save={actionSaveOwnerFee}
    onResult={(input, result, drafts) => {
      setLast({ input, drafts, fields: "fields" in result ? result.fields : undefined, reason: result.ok ? null : result.reason });
      const next = afterSave(result, report);
      if (next === "report") router.push(`/m/statements/preview?owner=${encodeURIComponent(ownerId)}&month=${report}`); else if (next === "refresh") router.refresh();
    }} />;
}
