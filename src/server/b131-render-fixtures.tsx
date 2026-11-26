import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";
import type { MoneyPage } from "../components/v3/m/money/money";
import type { RepairsView } from "../components/v3/m/tickets/ops";

/** Pre-B-131 baseline: the main commit #350 merged onto. Pinned, because comparing against origin/main becomes
 * self-referential once B-131 is on main (the LPQ-61 / #311 trap). */
export const B131_BASELINE = "b2b7394bcc44c7c0a2dc8dc71425c480ae4c67bf";

/** Pinned pre-B-131 baseline, not a hand-maintained imitation. Transpile the git-show
 * module in memory with its original relative module resolution; same mocks both sides. */
export function baselineView(file: string, baseline: boolean) {
  const source = baseline ? execFileSync("git", ["show", `${B131_BASELINE}:${file}`], { encoding: "utf8" }) : readFileSync(file, "utf8");
  const localRequire = createRequire(resolve(file));
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "../../../../server/actions") return { actionConfirmPayment: async () => {} };
    if (name === "next/link") return { __esModule: true, default: ({ scroll: _scroll, ...props }: Record<string, unknown>) => { void _scroll; return React.createElement("a", props); } };
    return localRequire(name);
  }, exports);
  return exports;
}
export const moneyViews = [false, true].map(baseline => baselineView("src/components/v3/m/money/money.tsx", baseline).MoneyPage as typeof MoneyPage);
export const repairViews = [false, true].map(baseline => baselineView("src/components/v3/m/tickets/ops.tsx", baseline).RepairsView as typeof RepairsView);
export const renderFixture = (view: typeof MoneyPage, props: React.ComponentProps<typeof MoneyPage>) => renderToStaticMarkup(React.createElement(view, props));

import { ResponsiveList } from "../components/v3/m/responsive-list";
export function listSlots(node: React.ReactNode): React.ComponentProps<typeof ResponsiveList> {
  if (React.isValidElement(node)) {
    const element = node as React.ReactElement<React.ComponentProps<typeof ResponsiveList>>;
    if (element.type === ResponsiveList) return element.props;
    for (const child of React.Children.toArray(element.props.children)) {
      try { return listSlots(child); } catch { /* search sibling */ }
    }
  }
  throw new Error("ResponsiveList slot missing");
}

/** Same browser choice as the repo's existing mounted tests (b059, b077, b124): Playwright's bundled Chromium when
 * installed, else system Chrome by path, always headless. Forcing `channel: "chrome"` crashes on the CI runner account. */
export async function launchListBrowser() {
  const { chromium } = await import("playwright");
  const { existsSync } = await import("node:fs");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = existsSync(chromium.executablePath()) ? undefined : system;
  return chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
}

// Spec-Change: 07-brand/brand-3.0-1113/data-components-spec.md §5: only status tag presentation may differ.
// Retain all surrounding markup and status wording in the pre-B131 comparison.
const d2Bodies: Record<string, string> = {
  "i-ok": '<path d="M5.2 8.3l1.9 1.9 3.7-3.9"></path>',
  "i-alert": '<path d="M8 4.6v4M8 11.1v.2" stroke-width="1.8"></path>',
  "i-wait": '<path d="M8 4.7V8l2.3 1.5"></path>',
  "i-prog": '<path d="M8 1.8a6.2 6.2 0 0 1 0 12.4z" fill="currentColor" stroke="none"></path>',
};
const d2Icons = Object.entries(d2Bodies).map(([icon, body]) => `<svg class="v3-status-tone-icon" data-status-icon="${icon}" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.2"></circle>${body}</svg>`);
import { CompletionCheck } from "../components/v3/completion-check";
const completion = renderToStaticMarkup(<CompletionCheck />);
export function normalizeStatusTags(html: string): string {
  // Protect the complete mark, but put its exact bytes back: absence must remain observable.
  const protectedHtml = html.replaceAll(completion, "B130_COMPLETION_MARK");
  return protectedHtml.replace(/<span(?=[^>]* class="(?:v3-money-status|v3-wide-status|v3-ops-badge)(?: |"))((?: [a-zA-Z-]+="[^"<>]*")*)>([^]*?)<\/span>/g, (tag, attrs: string, inner: string) => {
    const attributes = [...attrs.matchAll(/ ([a-zA-Z-]+)="([^"<>]*)"/g)];
    if (attributes.some(([, name]) => !["class", "data-manager-status", "data-testid"].includes(name))) return tag;
    const classes = attributes.find(([, name]) => name === "class")?.[2].split(" ") ?? [];
    // Exact class sets only. Legacy neutral tags had no tone class; keep those
    // two historical base-only forms, never arbitrary extra classes.
    const allowed: Record<string, string[]> = {
      "v3-wide-status": ["danger", "warn", "info", "ok", "mute"].map(t => `v3-wide-${t}`),
      "v3-money-status": ["paid", "overdue", "reported", "partial", "due_today", "future", "lease-ended", "stopped"].map(t => `v3-money-${t}`),
      "v3-ops-badge": [],
    };
    const base = classes[0];
    if (!Object.hasOwn(allowed, base)) return tag;
    if (classes.length === 1 ? base === "v3-wide-status" : classes.length !== 2 || !allowed[base].includes(classes[1])) return tag;
    let body = inner;
    const icon = d2Icons.find(svg => body.startsWith(svg));
    if (icon) body = body.slice(icon.length);
    if (body.includes("<")) return tag;
    // Modern tags must carry exactly their approved D2 icon (mute carries none).
    if (classes.includes("v3-wide-status") && (classes.includes("v3-wide-mute") ? !!icon : !icon)) return tag;
    return `<span data-status-text>${body.trim()}</span>`;
  }).replaceAll("B130_COMPLETION_MARK", completion);
}
