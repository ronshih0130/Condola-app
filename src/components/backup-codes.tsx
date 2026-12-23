"use client";

import { useEffect, useState } from "react";
import { actionClearBackup } from "@/server/auth-actions";

/** Clearing the cookie draws the page again without codes. The ones on screen stay until the person leaves; new ones replace them. */
export function BackupCodes({ codes, note }: { codes: string[]; note: string }) {
  const [shown, setShown] = useState(codes);
  const latest = codes.join(" "), current = shown.join(" ");
  if (latest && latest !== current) setShown(codes);
  useEffect(() => {
    void actionClearBackup();
  }, [current]);
  if (shown.length === 0) return null;
  return (
    <div data-testid="backup-codes">
      <p>{note}</p>
      <ul>
        {shown.map((code) => (
          <li key={code}>
            <code>{code}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}
