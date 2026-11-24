import React, { type CSSProperties, type ReactNode } from "react";
import baseTokens from "../../../brand/v2/tokens.json";
import brandTokens from "../../../brand/v3/tokens.json";

// Bearer page: RootLayout has no session org, so the canonical v2 + v3 tokens are scoped to this shell
// (the same pattern as the vendor token shell). Rendered only when the invitation's org has brand_v3 ON.
const tokens = Object.fromEntries(
  [baseTokens.color, baseTokens.font, baseTokens.size, baseTokens.space, baseTokens.radius,
    baseTokens.shadow, baseTokens.layout, brandTokens.color, brandTokens.radius]
    .flatMap(group => Object.entries(group).map(([key, entry]) => [`--${key}`, entry.value])),
) as CSSProperties;

/** R14-ACCEPT / R10-JOIN-DEAD frame: lock bar, wash header, one card (B-005 S1, PLT-56-AC1). */
export function InviteShellV3({ brand, context, title, children }: {
  brand: string; context: string; title: string; children: ReactNode;
}) {
  return <div className="inv-v3" data-testid="invite-accept-v3" style={tokens}>
    {/* eslint-disable-next-line @next/next/no-css-tags -- bearer-org ON-only stylesheet, like the vendor token shell */}
    <link rel="stylesheet" href="/brand/v3/invite-accept.css" />
    <header className="inv-v3-bar"><strong>{brand}</strong><span>{context}</span></header>
    <div className="inv-v3-top"><h1>{title}</h1></div>
    <main className="inv-v3-pad"><section className="inv-v3-card">{children}</section></main>
  </div>;
}
