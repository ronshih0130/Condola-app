"use client";

import React, { startTransition, type ReactNode } from "react";
import { clearReportDraftsOnLogout } from "./report-draft-lifecycle";

export function RevokeSessionForm({ action, current, children }: {
  action: (formData: FormData, clientHandlesLogout?: boolean) => Promise<void>;
  current: boolean;
  children: ReactNode;
}) {
  return <form action={action} onSubmit={current ? event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(async () => {
      await action(data, true);
      clearReportDraftsOnLogout();
      window.location.assign("/login");
    });
  } : undefined}>{children}</form>;
}
