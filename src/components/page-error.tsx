"use client";

import Link from "@/components/link";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";

// Reuse the approved GS-02 read-error pair in the shared zh-TW boundary.
const copy = brandV3OwnerStateCopy("zh-TW");
export const pageErrorTitle = copy.error;

/** Shared zh-TW error page, independent of locale providers. */
export function PageError({ reset, framed = false }: { reset: () => void; framed?: boolean }) {
  const body = (
    <>
      <h1>{pageErrorTitle}</h1>
      <p style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button className="btn pri" type="button" data-testid="page-error-reload" onClick={() => reset()}>
          {copy.retry}
        </button>
        <Link className="btn" href="/" data-testid="page-error-home">
          回到首頁
        </Link>
      </p>
    </>
  );
  if (framed) {
    return (
      <main className="card pad" data-testid="page-error" style={{ maxWidth: 480, margin: "48px auto" }}>
        {body}
      </main>
    );
  }
  return (
    <div className="card pad" data-testid="page-error">
      {body}
    </div>
  );
}
