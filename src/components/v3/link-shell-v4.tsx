import React, { type CSSProperties } from "react";
import tokensV4 from "../../brand/v4/tokens.json";

/**
 * Brand 4.0 step 0 for pages opened by link: they have no organization at the document root, so the page's own shell
 * element carries the switch and, last, the 4.0 values. OFF returns exactly what the shell had before.
 */
export function linkShellV4(on: boolean | undefined, tokens: CSSProperties) {
  if (!on) return { attributes: { style: tokens }, sheets: null };
  return {
    attributes: { "data-brand-v4": "1", style: { ...tokens, ...tokensV4 } as CSSProperties },
    sheets: <>
      {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, after the shell's own 3.0 sheet */}
      <link rel="stylesheet" href="/brand/v4/bridge.css" />
      {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, after the shell's own 3.0 sheet */}
      <link rel="stylesheet" href="/brand/v4/shell.css" />
    </>,
  };
}
