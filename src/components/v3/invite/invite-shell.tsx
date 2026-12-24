import React, { type CSSProperties, type ReactNode } from "react";
import baseTokens from "../../../brand/v2/tokens.json";
import brandTokens from "../../../brand/v3/tokens.json";
import { linkShellV4 } from "../link-shell-v4";

// Bearer page: RootLayout has no session org, so the canonical v2 + v3 tokens are scoped to this shell
// (the same pattern as the vendor token shell). Rendered only when the invitation's org has brand_v3 ON.
export const inviteTokens = Object.fromEntries(
  [baseTokens.color, baseTokens.font, baseTokens.size, baseTokens.space, baseTokens.radius,
    baseTokens.shadow, baseTokens.layout, brandTokens.color, brandTokens.radius]
    .flatMap(group => Object.entries(group).map(([key, entry]) => [`--${key}`, entry.value])),
) as CSSProperties;

/** R14-ACCEPT / R10-JOIN-DEAD frame: lock bar, wash header, one card (B-005 S1, PLT-56-AC1). */
export function InviteShellV3({ brand, context, title, children, v4 }: {
  brand: string; context: string; title: string; children: ReactNode;
  /** Brand 4.0 step 0: brand_v4 of the organization that owns the link (BRAND_V4_PUBLIC on sign-up). */
  v4?: boolean;
}) {
  const shell = linkShellV4(v4, inviteTokens);
  return <div className="inv-v3" data-testid="invite-accept-v3" {...shell.attributes}>
    {/* eslint-disable-next-line @next/next/no-css-tags -- bearer-org ON-only stylesheet, like the vendor token shell */}
    <link rel="stylesheet" href="/brand/v3/invite-accept.css" />
    {shell.sheets}
    <header className="inv-v3-bar"><strong>{brand}</strong><span>{context}</span></header>
    <div className="inv-v3-top"><h1>{title}</h1></div>
    <main className="inv-v3-pad"><section className="inv-v3-card">{children}</section></main>
  </div>;
}
