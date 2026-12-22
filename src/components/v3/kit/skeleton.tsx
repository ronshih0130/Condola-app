import React from "react";
import { preinit } from "react-dom";
import { Card, KitRegion } from "./card";

/** §7 Skeleton, one component with three uses: a text line (width %), a block (height), table rows (row count).
 * --c-surface-2, laid out as the final content so nothing jumps; static (no shimmer, no animation); no number, date
 * or count while loading; hidden for the first 300ms so a fast answer never flashes it (`delay={false}` shows it at
 * once, e.g. in the gallery). Decorative: the loading region carries aria-busy="true" (SkeletonRegion), no new text. */
export type SkeletonProps =
  | { kind: "line"; width?: number; delay?: boolean }
  | { kind: "block"; height: number; delay?: boolean }
  | { kind: "rows"; rows: number; columns?: number; delay?: boolean };

export function Skeleton(props: SkeletonProps) {
  const delay = props.delay ?? true;
  const base = `v3k v3k-skel${delay ? " v3k-skel-delay" : ""}`;
  if (props.kind === "line") {
    const width = Math.min(100, Math.max(1, props.width ?? 100));
    return <span className={`${base} v3k-skel-line`} style={{ inlineSize: `${width}%` }} aria-hidden="true" data-skeleton="line" />;
  }
  if (props.kind === "block") {
    return <span className={`${base} v3k-skel-block`} style={{ blockSize: `${Math.max(0, props.height)}px` }} aria-hidden="true" data-skeleton="block" />;
  }
  const columns = Math.max(1, props.columns ?? 3);
  return <span className={`${base} v3k-skel-rows`} aria-hidden="true" data-skeleton="rows">
    {Array.from({ length: Math.max(0, props.rows) }, (_, row) => <span key={row} className="v3k-skel-row">
      {Array.from({ length: columns }, (_, column) => <span key={column} className="v3k-skel v3k-skel-line" />)}
    </span>)}
  </span>;
}

export function SkeletonRegion({ children, ...rest }: { children: React.ReactNode; "data-testid"?: string }) {
  return <div className="v3k" aria-busy="true" data-testid={rest["data-testid"]}>{children}</div>;
}

/** Reveal the whole card together so even its surface stays hidden for the first 300 ms. */
export function PageSkeleton({ children }: { children: React.ReactNode }) {
  preinit("/brand/v3/components.css", { as: "style" });
  return <SkeletonRegion>
    <KitRegion className="v3k-skel-delay"><Card as="div">{children}</Card></KitRegion>
  </SkeletonRegion>;
}
