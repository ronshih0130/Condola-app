import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import NextLink from "next/link";
import Link from "./link";

test("only the shared Link imports next/link", () => {
  const offenders: string[] = [];
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  for (const file of files.split("\0")) {
    if (file === "src/components/link.tsx" || !/\.[cm]?[jt]sx?$/.test(file) || /\.(test|spec)\./.test(file)) continue;
    const source = readFileSync(file, "utf8");
    if (!source.includes("next/link")) continue;
    const imports = ts.preProcessFile(source, true, true).importedFiles;
    if (imports.some(entry => entry.fileName === "next/link")) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

// Node resolves next/link to the Pages Router. Exercise the installed App Router
// implementation instead, observing its viewport registration and router calls.
function appRouterLink(prefetches: string[], navigations: string[]) {
  const path = createRequire(import.meta.url).resolve("next/dist/client/app-dir/link");
  const local = createRequire(path);
  const mod = { exports: {} };
  const load = (name: string) => {
    if (name === "../../shared/lib/app-router-context.shared-runtime") {
      return { AppRouterContext: React.createContext({}) };
    }
    if (name === "../components/links") return {
      IDLE_LINK_STATUS: { pending: false },
      mountLinkInstance(_: unknown, href: string, _router: unknown, _strategy: unknown, enabled: boolean) {
        if (enabled) prefetches.push(href);
      },
      onNavigationIntent() { prefetches.push("intent"); },
      unmountPrefetchableInstance() {},
    };
    if (name === "../components/app-router-instance") return {
      dispatchNavigateAction(href: string) { navigations.push(href); },
    };
    return local(name);
  };
  new Function("require", "exports", "module", readFileSync(path, "utf8"))(load, mod.exports, mod);
  return mod.exports as typeof import("next/dist/client/app-dir/link").default;
}

for (const prefetch of [undefined, false, true]) {
  test(`visible and intentional interactions never prefetch, normal clicks navigate (prefetch=${prefetch})`, () => {
    const prefetches: string[] = [], navigations: string[] = [];
    const AppLink = appRouterLink(prefetches, navigations);
    const ref = React.createRef<HTMLAnchorElement>();
    let clicks = 0;
    let handlers!: React.ComponentProps<"a"> & { ref: React.RefCallback<HTMLAnchorElement> };
    function Probe() {
      const wrapped = Link({ href: "/m/leases", children: "Open", ref, prefetch, onClick: () => clicks++ });
      assert.equal(wrapped.type, NextLink);
      assert.equal(wrapped.props.prefetch, false);
      const result = AppLink(wrapped.props);
      handlers = result.props.children.props;
      return result;
    }
    assert.equal(renderToStaticMarkup(<Probe />), '<a href="/m/leases">Open</a>');
    const target = { nodeName: "A", getAttribute: () => null, hasAttribute: () => false } as unknown as HTMLAnchorElement;
    handlers.ref(target);
    assert.equal(ref.current, target);
    assert.deepEqual(prefetches, []);
    const mouse = { currentTarget: target } as React.MouseEvent<HTMLAnchorElement>;
    handlers.onMouseEnter?.(mouse);
    handlers.onMouseLeave?.(mouse);
    assert.deepEqual(prefetches, []);
    for (let i = 0; i < 2; i++) {
      handlers.onMouseEnter?.(mouse);
      handlers.onFocus?.({ currentTarget: target } as React.FocusEvent<HTMLAnchorElement>);
      handlers.onTouchStart?.({ currentTarget: target } as React.TouchEvent<HTMLAnchorElement>);
      handlers.onTouchMove?.({ currentTarget: target } as React.TouchEvent<HTMLAnchorElement>);
    }
    assert.deepEqual(prefetches, []);
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }, { nativeEvent: { which: 2 } }]) {
      handlers.onClick!({ ...mouse, ...modifier, preventDefault: () => assert.fail("modified click intercepted") } as React.MouseEvent<HTMLAnchorElement>);
    }
    assert.deepEqual(navigations, []);
    let prevented = false;
    handlers.onClick!({ ...mouse, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(clicks, 4);
    assert.deepEqual(navigations, ["/m/leases"]);
    handlers.ref(null);
    assert.equal(ref.current, null);
  });
}

for (const pending of [false, true]) {
  test(`a clicked link shows its pending state at once (pending=${pending})`, () => {
    const code = ts.transpileModule(readFileSync("src/components/link.tsx", "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
    }).outputText;
    const mod = { exports: {} as { default: typeof Link } };
    const mocks: Record<string, unknown> = {
      react: React,
      "next/link": { __esModule: true, default: ({ prefetch: _prefetch, ...props }: Record<string, unknown>) => { void _prefetch; return React.createElement("a", props); }, useLinkStatus: () => ({ pending }) },
    };
    new Function("require", "exports", "module", code)((name: string) => mocks[name], mod.exports, mod);
    assert.equal(renderToStaticMarkup(React.createElement(mod.exports.default, { href: "/m/leases" }, "Open")),
      `<a href="/m/leases">Open${pending ? '<span class="link-pending" aria-hidden="true"></span>' : ""}</a>`);
  });
}

test("exports stay plain links: a file never finishes a page navigation", () => {
  for (const file of ["src/app/m/reports/page.tsx", "src/components/v3/m/reports/report.tsx"])
    assert.match(readFileSync(file, "utf8"), /<a className="btn" href=\{[^}]*\} data-testid="report-export">/, file);
});

test("the root layout has one screen-reader status line for page loads", () => {
  assert.equal(readFileSync("src/app/layout.tsx", "utf8").match(/<NavStatus /g)?.length, 1);
});

test("the pending marker is styled: the link dims, the bar waits 100 ms and respects reduced motion", () => {
  const css = readFileSync("src/app/globals.css", "utf8");
  assert.match(css, /html\[data-nav-pending\] a:has\(> \.link-pending\)\{opacity:/);
  assert.match(css, /html\[data-nav-pending\]::before\{[^}]*pointer-events:none[^}]*\.1s forwards\}/);
  assert.match(css, /prefers-reduced-motion:reduce\)\{html\[data-nav-pending\]::before/);
});
