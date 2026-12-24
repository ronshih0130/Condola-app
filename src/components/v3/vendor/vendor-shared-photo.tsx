"use client";

import React, { useEffect, useRef, useState } from "react";

/** MGT-184-AC2: one ticked photo. It opens whole in a tab of its own, so the date typed on the page stays. A photo that can't be
 * loaded is a grey tile with its name and no link. */
export function VendorSharedPhoto({ src, label }: { src: string; label: string }) {
  const [failed, setFailed] = useState(false), image = useRef<HTMLImageElement>(null);
  // The picture can fail before this code runs in the browser; then no event comes any more.
  useEffect(() => { if (image.current?.complete && image.current.naturalWidth === 0) setFailed(true); }, []);
  if (failed) return <span className="v-case-ph v-case-ph-name" data-testid="vendor-shared-photo-failed">{label}</span>;
  // The byte route checks this link, the job and the ticked photos again on every request.
  // eslint-disable-next-line @next/next/no-img-element
  return <a href={src} target="_blank" rel="noreferrer"><img ref={image} src={src} alt={label} loading="lazy" onError={() => setFailed(true)} /></a>;
}
