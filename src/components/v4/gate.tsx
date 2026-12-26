import React, { type ReactNode } from "react";

/** Brand 4.0 frame for pages without the app shell (kit.html 「登入與同意條款的外框」): one task. The site header already shows the name. */
export function GateV4({ children }: { children: ReactNode }) {
  return (
    <div className="b4">
      <div className="b4-region">
        <div className="b4-gate">
          <div>{children}</div>
        </div>
      </div>
    </div>
  );
}
