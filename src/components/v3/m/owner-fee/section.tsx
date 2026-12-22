"use client";

import React from "react";
import { useRouter } from "next/navigation";
import type { Locale } from "../../../../i18n";
import type { OwnerFeeView } from "../../../../server/owner-fee";
import { actionSaveOwnerFee } from "../../../../server/owner-fee-actions";
import { OwnerFeeCard } from "./card";

/** After saving: back to the report that asked for the setting (MGT-197-AC5), or this page with what is stored now. */
export function OwnerFeeSection({ locale, ownerId, view, report }: { locale: Locale; ownerId: string; view: OwnerFeeView; report?: string }) {
  const router = useRouter();
  return <OwnerFeeCard locale={locale} ownerId={ownerId} view={view} report={report} save={actionSaveOwnerFee}
    onSaved={() => report ? router.push(`/m/statements/preview?owner=${encodeURIComponent(ownerId)}&month=${report}`) : router.refresh()} />;
}
