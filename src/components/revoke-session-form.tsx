"use client";

import React, { startTransition, useRef, type ReactNode } from "react";
import { clearReportDraftsOnLogout } from "./report-draft-lifecycle";

export function RevokeSessionForm({ action, current, children, guardDuplicate }: {
  action: (formData: FormData, clientHandlesLogout?: boolean) => Promise<void>;
  current: boolean;
  guardDuplicate?: boolean;
  children: ReactNode;
}) {
  const sending = useRef(false);
  return <form action={action} onSubmit={current ? event => {
    event.preventDefault();
    if (guardDuplicate && sending.current) return;
    sending.current = true;
    const data = new FormData(event.currentTarget);
    startTransition(async () => {
      try {
        await action(data, true);
        clearReportDraftsOnLogout();
        window.location.assign("/login");
      } finally {
        sending.current = false;
      }
    });
  } : undefined}>{children}</form>;
}
