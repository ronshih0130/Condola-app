import React from "react";

/** §3 Card (D2: a card is its shadow, no border). One card per functional area; no card in a card and no row of
 * number cards; group inside with a --fs-h2 title or a 1px divider. `flush` (padding 0) holds a table. */
export function Card({ as: Tag = "section", flush = false, title, titleId, labelledBy, label, children, className, ...rest }: {
  as?: "section" | "div" | "article"; flush?: boolean; title?: React.ReactNode; titleId?: string; labelledBy?: string; label?: string;
  children: React.ReactNode; className?: string; "data-testid"?: string;
}) {
  const named = title && titleId ? titleId : labelledBy;
  return <Tag className={["v3k", "v3k-card", flush ? "v3k-card-flush" : "", className ?? ""].filter(Boolean).join(" ")}
    aria-labelledby={named} aria-label={named ? undefined : label} data-testid={rest["data-testid"]}>
    {title ? <h2 className="v3k-card-title" id={titleId}>{title}</h2> : null}
    {children}
  </Tag>;
}

export function Divider() {
  return <hr className="v3k v3k-divider" />;
}

/** The container the phone rules follow (content width ≤ 50em, data-components §3). Wrap a page's content in it. */
export function KitRegion({ children, className, ...rest }: { children: React.ReactNode; className?: string; "data-testid"?: string }) {
  return <div className={["v3k", "v3k-region", className ?? ""].filter(Boolean).join(" ")} data-testid={rest["data-testid"]}>{children}</div>;
}
