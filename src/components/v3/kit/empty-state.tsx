import React from "react";
import { Illustration } from "../illustrations";

/** §6.1 EmptyState (PRINCIPLES 54): an illustration, one reason sentence, at most one primary action; always centred.
 * Search with no result → 「清除搜尋」, filter with no result → 「清除篩選」 (MGT-75-AC4); a role without permission
 * gets no action, only the approved "ask the administrator" sentence. Page size: 176px drawing, 40/24 desktop,
 * 32/16 phone; card size: 112px drawing, 24/16. Uses the token-coloured Brand 3.0 drawings. */
export type IllustrationName = React.ComponentProps<typeof Illustration>["name"];

export function EmptyState({ illustration, reason, action, size = "page", ...rest }: {
  illustration: IllustrationName; reason: React.ReactNode; action?: React.ReactElement | null; size?: "page" | "card"; "data-testid"?: string;
}) {
  return <div className={`v3k v3k-empty${size === "card" ? " v3k-empty-card" : ""}`} data-testid={rest["data-testid"]}>
    <Illustration name={illustration} compact={size === "card"} />
    <p className="v3k-empty-reason">{reason}</p>
    {action ?? null}
  </div>;
}
