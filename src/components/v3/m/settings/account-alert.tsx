"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { revealFormAlert } from "../../../submit-once";

/** The answer to a refused code stands at the top, and the page stays where the button was pressed: so each answer is brought into view. */
export function AccountAlert({ children }: { children: ReactNode }) {
  const alert = useRef<HTMLDivElement>(null);
  // Without a list of dependencies: the component renders again only with a new answer of the server, and the same sentence can come twice.
  useEffect(() => { if (alert.current) revealFormAlert(alert.current); });
  return <div ref={alert}>{children}</div>;
}
