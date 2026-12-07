"use client";

import { usePathname, useRouter } from "next/navigation";
import type { Locale } from "../../../../i18n";
import { ManagerQuickActions, type QuickAction } from "./quick-actions";

export function QuickActionsHost({ locale, available }: { locale: Locale; available: readonly QuickAction[] }) {
  const router = useRouter();
  const pathname = usePathname();
  return <>
    <link rel="stylesheet" href="/brand/v3/quick-actions.css" />
    <ManagerQuickActions locale={locale} available={available} onChoose={action => {
      if (action === "expense") router.push("/m/expenses/new");
      // Already on the form: nothing to open (and no 「返回」 that points back at itself).
      if (action === "photo-repair" && !/^\/m\/tickets\/new\/photo(?:[/?#]|$)/.test(pathname || "")) router.push("/m/tickets/new/photo?from=" + encodeURIComponent(pathname || "/m"));
      if (action === "record-money" && !/^\/m\/payments\/record(?:[/?#]|$)/.test(pathname || "")) router.push("/m/payments/record?from=" + encodeURIComponent(pathname || "/m"));
    }} />
  </>;
}
