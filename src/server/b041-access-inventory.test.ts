// B-041 P2 — exact-set access inventory for the S-a2 persona-isolation cutover (S-a2.7 / S-a2.8). Test-only.
//
// WHAT IT PINS. `e2e-evidence/B-041/access-inventory.json` lists every human-reachable database access site:
//   app  — every call of a src/server/db.ts entry point (tx, svc, svcOn, withClient, withDeferredClient, and the
//          pool helpers query, many, one, maybe) in non-test src/, found by TypeScript AST through aliases, namespace
//          imports (also through `export *` / `export * as` barrels), re-exports, `await import("./db")` (destructured,
//          bound to a name, or called inline). A reference that is not a call (a db function passed or stored as a value,
//          `const f = db.tx`) is listed too, as `<fn>(ref)`. Key: `file::enclosing.function.chain::callee#n`, n = occurrence
//          index of that callee in that function. No line numbers, so unrelated edits do not churn keys. Known churn:
//          renaming an enclosing function/const renames its keys (regenerate and re-enter the class).
//   sql  — every RLS policy (`policy:schema.table.name`) and every SECURITY DEFINER function/procedure whose body references
//          auth.uid(), app.active_org_id, my_contact_ids, is_my_contact, is_lease_tenant, is_property_owner,
//          has_role or is_member (`function:` / `procedure:schema.name(identity arg types)`), in the FINAL state after
//          replaying supabase/migrations/*.sql in order (a later CREATE OR REPLACE / ALTER / DROP / RENAME wins).
//   Every entry carries a `hash`: the normalized policy roles + USING + WITH CHECK, the definer body, or (app) the text of
//   the statement enclosing the call. A changed body under an unchanged key is drift too: re-check the class, regenerate.
//
// WHY STATIC SQL PARSING (not a catalog query in the default run). The suite needs no database, so it runs in the unit
// chunk on every PR, is deterministic, and is immune to the shared test:rls database, whose catalog earlier suites
// mutate (several integration tests CREATE/REPLACE functions). The two dynamic `EXECUTE format('CREATE POLICY …')`
// loops (schema + auth migrations) are expanded by a pinned, hash-checked expansion. It fails closed (B041_SQL_PARSE
// file:line) on what it cannot replay: other dynamic policy/function DDL in a DO block or inside a function body,
// BEGIN ATOMIC / RETURN-only bodies, ROUTINE or SCHEMA DDL, and unrecognised CREATE/ALTER/DROP POLICY|FUNCTION|PROCEDURE
// forms. Conditional DDL in DO blocks is treated as executed. The replay is cross-checked against a FRESH migrated
// database's pg_policy/pg_proc by the opt-in subtest (B041_CATALOG_CHECK=1 + a disposable local DB, e.g. through
// scripts/red-on-base-db.sh). Known limit of that check: the persona tags of a live body are computed with the helper
// bodies from the replay (sqlTagger over the replayed functions), not with the live pg_proc helper bodies.
//
// PERSONA CLASSES (the manifest's `class`; `seed` is the heuristic at generation time, `why` its evidence):
//   staff         — company member session (/m, /api/m; SQL is_member / has_role).
//   tenant        — tenant portal (/t, LINE /t; SQL is_lease_tenant / my_tenant_leases / tenant_of_property).
//   owner         — owner portal (/o, LINE /o; SQL is_property_owner).
//   vendor        — vendor account / LINE vendor (/vendor-account, /api/vendor-account, LINE /v). No vendor RLS helper
//                   exists today (vendor reads run through svc), so SQL objects are never seeded vendor.
//   service-cron  — no human session (/api/cron; policies only for service roles).
//   public-token  — token-bearer routes (/accept/[token], /join/[token], /s/[token], /v/[token], /v/documents/[token];
//                   policies TO anon).
//   multi         — reachable by more than one persona; S-a2.8 must split it (or prove one shared admission).
//   unclassified  — heuristics could not decide (a route outside the prefix map, unreached code, a generic contact /
//                   auth.uid-only predicate). Never guessed.
// App seeds come from a symbol-level import graph: Next.js entry files (page/layout/route/…) under src/app are roots with
// the persona of their URL prefix; middleware/instrumentation and the root layout/error files reach every persona; any
// other route (/api/flows, /login, …) is an "unmapped root" named in `why`. A site's seed is the set of personas whose
// roots reach its top-level declaration: one persona and no unmapped root → that persona, ≥2 → multi, else unclassified.
// Type-only references are ignored. SQL seeds follow helper calls transitively (a policy on app.can_see_ticket inherits
// its is_member + tenant branches → multi). my_contact_ids / is_my_contact span every persona holding the contact: alone
// they stay unclassified, beside any persona helper they seed multi. auth.uid() alone, and a staff helper beside an
// inline auth.uid() (policy or definer), stay unclassified.
//
// HOW LATER PHASES CONSUME IT. `class` is human-owned: regeneration keeps an existing key's class and seeds only new keys.
//   P3 — classifies every remaining `unclassified` entry by hand; UNCLASSIFIED_CEILING becomes a hard zero.
//   P4–P6 / S-a2.7 — single-persona sites move to the required server session-context DTO for that persona;
//        service-cron sites get a named system capability; public-token sites keep a narrow proof capability.
//   S-a2.8 — every `multi` site is split per persona (MULTI_CEILING ratchets to zero).
// Ceilings may only go down. Raising one needs a reviewed reason in the PR.
//
// Regenerate after reviewing the drift: B041_WRITE_INVENTORY=1 npx tsx --test src/server/b041-access-inventory.test.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import ts from "typescript";

const SELF = "src/server/b041-access-inventory.test.ts";
// Outside src/ on purpose: several unit tests grep src/ for function names, and the manifest keys contain them.
const MANIFEST = "e2e-evidence/B-041/access-inventory.json";
const REGENERATE = `B041_WRITE_INVENTORY=1 npx tsx --test ${SELF}`;
const CLASSES = ["staff", "tenant", "owner", "vendor", "service-cron", "public-token", "multi", "unclassified"] as const;
type Persona = (typeof CLASSES)[number];
// Ceilings: may only go down (P3 drives unclassified to 0, S-a2.8 drives multi to 0).
const UNCLASSIFIED_CEILING = { app: 536, sql: 216 };
const MULTI_CEILING = { app: 163, sql: 21 };

type Entry = { class: Persona; seed: Persona; why: string; hash: string };
type Manifest = { readme: string[]; regenerate: string; app: Record<string, Entry>; sql: Record<string, Entry> };
const norm = (s: string) => s.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

// ---------------------------------------------------------------------------------------------------------------- app
const DB_MODULE = "src/server/db.ts";
const DB_FNS = new Set(["tx", "svc", "svcOn", "withClient", "withDeferredClient", "query", "many", "one", "maybe"]);
const NEXT_ENTRY = /^(page|layout|template|route|loading|error|not-found|default|global-error|forbidden|unauthorized)\.(ts|tsx)$/;
const HUMAN: Persona[] = ["staff", "tenant", "owner", "vendor", "public-token"];
// A root outside the prefix map is tagged `?<url prefix>` (e.g. `?/api/flows`), so the evidence names the route.
type Reach = Persona | `?${string}`;

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = `${dir}/${item.name}`;
    if (item.isDirectory()) return walk(path);
    return /\.(ts|tsx)$/.test(item.name) && !item.name.endsWith(".d.ts") && !/\.test\.(ts|tsx)$/.test(item.name) ? [path] : [];
  }).sort();
}
const diskSources = () => new Map(walk("src").map((file) => [file, readFileSync(file, "utf8")] as const));

type Binding = { file: string; name: string }; // name: export name, "default", or "*"
type FileInfo = {
  file: string; sf: ts.SourceFile;
  imports: Map<string, Binding>; decls: Map<string, ts.Node[]>;
  exportsLocal: Map<string, string>; reexports: Map<string, Binding>; stars: string[]; moduleImports: string[];
};

function hasModifier(node: ts.Node, kind: ts.SyntaxKind) {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}
function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((el) => ts.isOmittedExpression(el) ? [] : bindingNames(el.name));
}
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}
function outerOf(node: ts.Node): ts.Node {
  while (ts.isAwaitExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) node = node.parent;
  return node;
}

function scanApp(sourceTexts: Map<string, string> = diskSources()) {
  const known = new Set(sourceTexts.keys());
  const resolve = (from: string, spec: string): string | null => {
    let base: string;
    if (spec.startsWith("@/")) base = `src/${spec.slice(2)}`;
    else if (spec.startsWith(".")) base = posix.normalize(posix.join(posix.dirname(from), spec));
    else return null;
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) if (known.has(candidate)) return candidate;
    return null;
  };
  // `import("x")` (possibly awaited/parenthesised) → resolved file.
  const importFile = (expr: ts.Expression, from: string): string | null => {
    const e = unwrap(expr);
    if (!ts.isCallExpression(e) || e.expression.kind !== ts.SyntaxKind.ImportKeyword) return null;
    const arg = e.arguments[0];
    return arg && ts.isStringLiteralLike(arg) ? resolve(from, arg.text) : null;
  };
  const files = new Map<string, FileInfo>();
  for (const [file, text] of sourceTexts) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const info: FileInfo = { file, sf, imports: new Map(), decls: new Map(), exportsLocal: new Map(), reexports: new Map(), stars: [], moduleImports: [] };
    const addDecl = (name: string, node: ts.Node) => info.decls.set(name, [...(info.decls.get(name) ?? []), node]);
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st)) {
        const clause = st.importClause;
        if (clause?.isTypeOnly) continue;
        const target = resolve(file, (st.moduleSpecifier as ts.StringLiteral).text);
        if (!target) continue;
        info.moduleImports.push(target);
        if (!clause) continue;
        if (clause.name) info.imports.set(clause.name.text, { file: target, name: "default" });
        const named = clause.namedBindings;
        if (named && ts.isNamespaceImport(named)) info.imports.set(named.name.text, { file: target, name: "*" });
        else if (named) for (const el of named.elements) if (!el.isTypeOnly) info.imports.set(el.name.text, { file: target, name: (el.propertyName ?? el.name).text });
      } else if (ts.isExportDeclaration(st)) {
        if (st.isTypeOnly) continue;
        const target = st.moduleSpecifier ? resolve(file, (st.moduleSpecifier as ts.StringLiteral).text) : null;
        if (st.moduleSpecifier && !target) continue;
        if (target) info.moduleImports.push(target);
        if (!st.exportClause) { if (target) info.stars.push(target); continue; }
        if (ts.isNamespaceExport(st.exportClause)) { if (target) info.reexports.set(st.exportClause.name.text, { file: target, name: "*" }); continue; }
        for (const el of st.exportClause.elements) {
          if (el.isTypeOnly) continue;
          const local = (el.propertyName ?? el.name).text;
          if (target) info.reexports.set(el.name.text, { file: target, name: local });
          else info.exportsLocal.set(el.name.text, local);
        }
      } else if (ts.isExportAssignment(st)) {
        if (ts.isIdentifier(st.expression)) info.exportsLocal.set("default", st.expression.text);
        else addDecl("default", st);
      } else if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) {
        const name = st.name?.text ?? "default";
        addDecl(name, st);
        if (hasModifier(st, ts.SyntaxKind.ExportKeyword)) info.exportsLocal.set(hasModifier(st, ts.SyntaxKind.DefaultKeyword) ? "default" : name, name);
      } else if (ts.isVariableStatement(st)) {
        const exported = hasModifier(st, ts.SyntaxKind.ExportKeyword);
        for (const d of st.declarationList.declarations) for (const name of bindingNames(d.name)) {
          addDecl(name, d);
          if (exported) info.exportsLocal.set(name, name);
        }
      } else if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isModuleDeclaration(st)) {
        continue;
      } else addDecl("<module>", st);
    }
    files.set(file, info);
  }

  // Binding → graph node ids (`file#decl`), following export aliases, re-exports and `export *`.
  const targets = (b: Binding, seen = new Set<string>()): string[] => {
    const info = files.get(b.file);
    const id = `${b.file}#${b.name}`;
    if (!info || seen.has(id)) return [];
    seen.add(id);
    const mod = `${b.file}#<module>`;
    if (b.name === "*") {
      return [mod, ...[...info.decls.keys()].map((n) => `${b.file}#${n}`),
        ...[...info.reexports.values()].flatMap((t) => targets(t, seen)), ...info.stars.flatMap((s) => targets({ file: s, name: "*" }, seen))];
    }
    const local = info.exportsLocal.get(b.name) ?? (info.decls.has(b.name) ? b.name : undefined);
    if (local !== undefined) {
      if (info.decls.has(local)) return [mod, `${b.file}#${local}`];
      const imp = info.imports.get(local);
      if (imp) return [mod, ...targets(imp, seen)];
    }
    const re = info.reexports.get(b.name);
    if (re) return [mod, ...targets(re, seen)];
    for (const star of info.stars) {
      const found = targets({ file: star, name: b.name }, seen);
      if (found.length) return [mod, ...found];
    }
    return [mod];
  };
  // Where does a binding finally live? `{file, "*"}` is a module namespace (import * as / export * as / import()).
  const origin = (b: Binding, depth = 0): Binding | null => {
    const info = files.get(b.file);
    if (!info || depth > 20) return null;
    if (b.file === DB_MODULE || b.name === "*") return b;
    const local = info.exportsLocal.get(b.name);
    if (local !== undefined) { const imp = info.imports.get(local); return imp ? origin(imp, depth + 1) : { file: b.file, name: local }; }
    const re = info.reexports.get(b.name);
    if (re) return origin(re, depth + 1);
    for (const star of info.stars) { const found = origin({ file: star, name: b.name }, depth + 1); if (found && (found.file === DB_MODULE || found.name === "*")) return found; }
    return { file: b.file, name: b.name };
  };
  const dbFn = (b: Binding | undefined) => { const o = b ? origin(b) : null; return o && o.file === DB_MODULE && DB_FNS.has(o.name) ? o.name : null; };

  // Dynamic import: `const { a } = await import("x")` / `(await import("x")).a` → those names, otherwise the whole module.
  const dynamicNames = (call: ts.CallExpression): string[] | null => {
    const node = outerOf(call);
    const parent = node.parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer === node && ts.isObjectBindingPattern(parent.name)) {
      return parent.name.elements.map((el) => ((el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName : el.name) as ts.Identifier).text);
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return [parent.name.text];
    return null;
  };
  // Type positions (`typeof tx`, `Parameters<typeof many>`) neither execute nor reach anything.
  const inType = (n: ts.Node) => { for (let p = n.parent; p && !ts.isSourceFile(p); p = p.parent) if (ts.isTypeNode(p)) return true; return false; };
  const isNameSlot = (n: ts.Identifier) => {
    const p = n.parent;
    return (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isQualifiedName(p) && p.right === n)
      || ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && p.propertyName === n)
      || ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertySignature(p)
        || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isEnumMember(p) || ts.isJsxAttribute(p)
        || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isParameter(p) || ts.isVariableDeclaration(p)
        || ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) && p.name === n)
      || (ts.isBindingElement(p) && (p.propertyName === n || p.name === n));
  };

  // Graph edges per top-level declaration.
  const edges = new Map<string, Set<string>>();
  const link = (from: string, to: string[]) => { const set = edges.get(from) ?? new Set<string>(); for (const t of to) set.add(t); edges.set(from, set); };
  for (const info of files.values()) {
    link(`${info.file}#<module>`, info.moduleImports.map((f) => `${f}#<module>`));
    for (const [name, nodes] of info.decls) {
      const from = `${info.file}#${name}`;
      link(from, [`${info.file}#<module>`]);
      const visit = (n: ts.Node) => {
        if (ts.isIdentifier(n) && !isNameSlot(n) && !inType(n)) {
          const imp = info.imports.get(n.text);
          if (imp) {
            const p = n.parent;
            link(from, targets(imp.name === "*" && ts.isPropertyAccessExpression(p) && p.expression === n ? { file: imp.file, name: p.name.text } : imp));
          } else if (info.decls.has(n.text)) link(from, [`${info.file}#${n.text}`]);
        } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const target = importFile(n, info.file);
          if (target) link(from, (dynamicNames(n) ?? ["*"]).flatMap((name) => targets({ file: target, name })));
        }
        ts.forEachChild(n, visit);
      };
      for (const node of nodes) visit(node);
    }
  }

  // Roots: Next.js entry files under src/app (persona from the URL prefix) and the global entry points.
  const rootPersona = (file: string): Reach[] => {
    if (file === "src/middleware.ts" || file === "src/instrumentation.ts") return [...HUMAN, "service-cron"];
    const segs = file.slice("src/app/".length).split("/").slice(0, -1).filter((s) => !/^\(.*\)$/.test(s));
    const base = posix.basename(file).replace(/\.(ts|tsx)$/, "");
    const unknown: Reach = `?/${segs.slice(0, 2).join("/")}`;
    if (!segs.length) return ["layout", "error", "global-error", "not-found"].includes(base) ? [...HUMAN, unknown] : [unknown];
    const [a, b, c] = segs;
    if (a === "m" || (a === "api" && b === "m")) return ["staff"];
    if (a === "t") return ["tenant"];
    if (a === "o") return ["owner"];
    if (a === "v") return b && (/^\[.*\]$/.test(b) || (b === "documents" && c && /^\[.*\]$/.test(c))) ? ["public-token"] : b ? ["vendor"] : [unknown];
    if (a === "vendor-account" || (a === "api" && b === "vendor-account")) return ["vendor"];
    if (a === "api" && b === "cron") return ["service-cron"];
    if (["accept", "join", "s"].includes(a) && b && /^\[.*\]$/.test(b)) return ["public-token"];
    return [unknown];
  };
  const reach = new Map<string, Set<Reach>>();
  const roots: [string, Reach[]][] = [];
  for (const info of files.values()) {
    const isEntry = (info.file.startsWith("src/app/") && NEXT_ENTRY.test(posix.basename(info.file))) || ["src/middleware.ts", "src/instrumentation.ts"].includes(info.file);
    if (!isEntry) continue;
    const personas = rootPersona(info.file);
    roots.push([`${info.file}#<module>`, personas]);
    for (const name of info.decls.keys()) roots.push([`${info.file}#${name}`, personas]);
  }
  for (const persona of new Set(roots.flatMap(([, ps]) => ps))) {
    const queue = roots.filter(([, ps]) => ps.includes(persona)).map(([id]) => id);
    const seen = new Set(queue);
    while (queue.length) {
      const id = queue.pop()!;
      const set = reach.get(id) ?? new Set<Reach>(); set.add(persona); reach.set(id, set);
      for (const next of edges.get(id) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next); }
    }
  }

  // Sites.
  const sites: Record<string, Entry> = {};
  const fnName = (n: ts.Node): string | null => {
    if (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isClassExpression(n) || ts.isFunctionExpression(n)) return n.name?.text ?? null;
    if (ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isPropertyAssignment(n)) {
      return ts.isIdentifier(n.name) || ts.isStringLiteral(n.name) || ts.isPrivateIdentifier(n.name) ? n.name.text : "[computed]";
    }
    if (ts.isConstructorDeclaration(n)) return "constructor";
    if (ts.isVariableDeclaration(n)) return ts.isIdentifier(n.name) ? n.name.text : "{destructured}";
    return null;
  };
  const isStatementSlot = (n: ts.Node) => ts.isSourceFile(n.parent) || ts.isBlock(n.parent) || ts.isCaseClause(n.parent) || ts.isDefaultClause(n.parent) || ts.isModuleBlock(n.parent);
  for (const info of files.values()) {
    if (info.file === DB_MODULE) continue;
    const local = new Map<string, string>(); // local name → db fn
    const namespaces = new Map<string, string>(); // local name → module file it is a namespace of
    for (const [name, b] of info.imports) {
      const o = origin(b);
      if (o?.name === "*") namespaces.set(name, o.file);
      else { const fn = dbFn(b); if (fn) local.set(name, fn); }
    }
    const findDynamic = (n: ts.Node) => {
      if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const target = importFile(n, info.file);
        const decl = outerOf(n).parent;
        if (target && ts.isVariableDeclaration(decl) && decl.initializer === outerOf(n)) {
          if (ts.isIdentifier(decl.name)) namespaces.set(decl.name.text, target); // const db = await import("./db")
          else if (ts.isObjectBindingPattern(decl.name)) for (const el of decl.name.elements) {
            const imported = ((el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName : el.name) as ts.Identifier).text;
            const o = origin({ file: target, name: imported });
            if (o?.name === "*" && ts.isIdentifier(el.name)) namespaces.set(el.name.text, o.file);
            const fn = dbFn({ file: target, name: imported });
            if (fn && ts.isIdentifier(el.name)) local.set(el.name.text, fn);
          }
        }
      }
      ts.forEachChild(n, findDynamic);
    };
    findDynamic(info.sf);
    // Namespace expressions: `ns`, `(await import("x"))`, `ns.sub` where sub is itself `export * as`.
    const nsOf = (expr: ts.Expression): string | null => {
      const e = unwrap(expr);
      if (ts.isIdentifier(e)) return namespaces.get(e.text) ?? null;
      const imported = importFile(e, info.file);
      if (imported) return imported;
      if (ts.isPropertyAccessExpression(e)) {
        const f = nsOf(e.expression);
        const o = f ? origin({ file: f, name: e.name.text }) : null;
        return o?.name === "*" ? o.file : null;
      }
      return null;
    };
    const dbOf = (expr: ts.Expression): string | null => {
      if (ts.isIdentifier(expr)) return !isNameSlot(expr) && !inType(expr) ? local.get(expr.text) ?? null : null;
      if (ts.isPropertyAccessExpression(expr)) { const f = nsOf(expr.expression); return f ? dbFn({ file: f, name: expr.name.text }) : null; }
      return null;
    };
    if (!local.size && !namespaces.size && !/\bimport\s*\(/.test(info.sf.text)) continue;
    const counters = new Map<string, number>();
    const record = (node: ts.Node, callee: string) => {
      const chain: string[] = [];
      let top: ts.Node = node;
      let stmt: ts.Node | null = isStatementSlot(node) ? node : null;
      for (let p: ts.Node | undefined = node.parent; p && !ts.isSourceFile(p); p = p.parent) {
        const name = fnName(p); if (name) chain.unshift(name);
        if (!stmt && isStatementSlot(p)) stmt = p;
        top = p;
      }
      let decl = "<module>";
      if (ts.isFunctionDeclaration(top) || ts.isClassDeclaration(top)) decl = top.name?.text ?? "default";
      else if (ts.isExportAssignment(top)) decl = "default";
      else if (ts.isVariableStatement(top)) {
        const d = top.declarationList.declarations.find((v) => v.pos <= node.pos && node.end <= v.end);
        if (d) decl = bindingNames(d.name)[0];
      }
      const prefix = `${info.file}::${chain.join(".") || "<module>"}::${callee}`;
      const n = counters.get(prefix) ?? 0; counters.set(prefix, n + 1);
      const seed = seedApp(reach.get(`${info.file}#${decl}`) ?? new Set<Reach>());
      sites[`${prefix}#${n}`] = { ...seed, hash: digest(norm((stmt ?? top).getText(info.sf))) };
    };
    const visit = (n: ts.Node) => {
      const p = n.parent;
      const isCallee = p && ts.isCallExpression(p) && p.expression === n;
      if (ts.isCallExpression(n)) {
        const fn = dbOf(n.expression);
        if (fn) record(n, fn);
      } else if ((ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) && !isCallee) {
        const fn = dbOf(n);
        if (fn) record(n, `${fn}(ref)`);
      }
      ts.forEachChild(n, visit);
    };
    visit(info.sf);
  }
  return sites;
}

function seedApp(r: Set<Reach>): Omit<Entry, "hash"> {
  const personas = [...r].filter((p): p is Persona => !p.startsWith("?")).sort();
  const unknown = [...r].filter((p) => p.startsWith("?")).map((p) => p.slice(1)).sort();
  const why = !r.size ? "unreached from any route/middleware" : [personas.length ? `reached from ${personas.join(",")}` : "",
    unknown.length ? `unmapped roots ${unknown.slice(0, 6).join(",")}${unknown.length > 6 ? ` +${unknown.length - 6}` : ""}` : ""].filter(Boolean).join("; ");
  let seed: Persona = "unclassified";
  if (personas.length >= 2) seed = "multi";
  else if (personas.length === 1 && !unknown.length) seed = personas[0];
  return { class: seed, seed, why };
}

// ---------------------------------------------------------------------------------------------------------------- sql
type Stmt = { text: string; masked: string; literals: string[]; literalLines: number[]; line: number };
class SqlParseError extends Error {}
const parseError = (where: string, what: string) => new SqlParseError(`B041_SQL_PARSE: ${where}: ${what}. Extend the replay in ${SELF} (or fail closed is correct and the migration needs another form).`);
// Lex SQL into statements. `text` is the source with comments blanked (newlines kept, so offsets map to lines);
// `masked` additionally blanks the interior of every string / dollar-quoted literal; `line` is the first code line.
function splitSql(src: string, baseLine = 1, where = "sql"): Stmt[] {
  const out: Stmt[] = [];
  let text = "", masked = "", literals: string[] = [], literalLines: number[] = [], line = 0, cur = baseLine;
  const blank = (s: string) => s.replace(/[^\n]/g, " ");
  const add = (t: string, m: string) => {
    if (!line && /\S/.test(m)) line = cur + (t.slice(0, t.search(/\S/)).match(/\n/g)?.length ?? 0);
    cur += t.match(/\n/g)?.length ?? 0; text += t; masked += m;
  };
  const push = () => { if (masked.trim()) out.push({ text, masked, literals, literalLines, line }); text = ""; masked = ""; literals = []; literalLines = []; line = 0; };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (src.startsWith("--", i)) { const e = src.indexOf("\n", i); const end = e < 0 ? src.length : e; add(blank(src.slice(i, end)), blank(src.slice(i, end))); i = end; continue; }
    if (src.startsWith("/*", i)) {
      let depth = 1, j = i + 2;
      while (j < src.length && depth) { if (src.startsWith("/*", j)) { depth++; j += 2; } else if (src.startsWith("*/", j)) { depth--; j += 2; } else j++; }
      add(blank(src.slice(i, j)), blank(src.slice(i, j))); i = j; continue;
    }
    if (c === "'") {
      const escapes = /[eE]/.test(src[i - 1] ?? "") && !/[A-Za-z0-9_]/.test(src[i - 2] ?? "");
      let j = i + 1;
      for (;;) {
        if (j >= src.length) throw parseError(`${where}:${cur}`, "unterminated string");
        if (escapes && src[j] === "\\") { j += 2; continue; }
        if (src[j] === "'") { if (src[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      literals.push(src.slice(i + 1, j)); literalLines.push(cur); add(src.slice(i, j + 1), `'${blank(src.slice(i + 1, j))}'`); i = j + 1; continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && !(src[j] === '"' && src[j + 1] !== '"')) j += src[j] === '"' ? 2 : 1;
      add(src.slice(i, j + 1), src.slice(i, j + 1)); i = j + 1; continue;
    }
    if (c === "$" && !/[A-Za-z0-9_]/.test(src[i - 1] ?? "")) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i, i + 80));
      if (m) {
        const tag = m[0], end = src.indexOf(tag, i + tag.length);
        if (end < 0) throw parseError(`${where}:${cur}`, "unterminated dollar quote");
        literals.push(src.slice(i + tag.length, end)); literalLines.push(cur);
        add(src.slice(i, end + tag.length), tag + blank(src.slice(i + tag.length, end)) + tag); i = end + tag.length; continue;
      }
    }
    if (c === ";") { push(); i++; continue; }
    if (c === "\\" && (i === 0 || src[i - 1] === "\n")) { push(); const e = src.indexOf("\n", i); i = e < 0 ? src.length : e; continue; } // psql meta-command
    add(c, c); i++;
  }
  push();
  return out;
}
const lineAt = (stmt: Stmt, offset: number) => stmt.line + (stmt.text.slice(stmt.text.search(/\S/), offset).match(/\n/g)?.length ?? 0);

const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QNAME = String.raw`${IDENT}(?:\s*\.\s*${IDENT})?`;
const ident = (s: string) => s.startsWith('"') ? s.slice(1, -1).replaceAll('""', '"') : s.toLowerCase();
function qualify(name: string, schema: string) {
  const parts = name.match(new RegExp(IDENT, "g"))!.map(ident);
  return parts.length === 2 ? `${parts[0]}.${parts[1]}` : `${schema}.${parts[0]}`;
}
function splitTop(s: string): string[] {
  const out: string[] = []; let depth = 0, cur = "";
  for (const c of s) {
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") depth--;
    if (c === "," && depth === 0) { out.push(cur); cur = ""; } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}
function balanced(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) { if (s[i] === "(") depth++; else if (s[i] === ")" && --depth === 0) return i; }
  throw new SqlParseError("B041_SQL_PARSE: unbalanced parentheses");
}
const TYPE_ALIASES: Record<string, string> = {
  int: "integer", int4: "integer", int8: "bigint", int2: "smallint", bool: "boolean", float8: "double precision", float4: "real",
  varchar: "character varying", char: "character", timestamptz: "timestamp with time zone", timestamp: "timestamp without time zone",
  timetz: "time with time zone", time: "time without time zone", decimal: "numeric",
};
function normType(raw: string): string {
  let t = raw.trim().replace(/\s+/g, " ").replace(/\s*\(\s*[\d\s,]*\)/g, "").replace(/\s*\[\s*\d*\s*\]/g, "[]").toLowerCase();
  const array = (t.match(/(\[\])+$/) ?? [""])[0];
  t = t.slice(0, t.length - array.length).replace(/^public\./, "").replace(/"/g, "");
  return (TYPE_ALIASES[t] ?? t) + array;
}
// Identity argument types (OUT parameters excluded, names and defaults dropped), as pg_proc/oidvectortypes prints them.
function identityArgs(args: string): string {
  return splitTop(args).flatMap((raw) => {
    let a = raw.replace(/\s+(DEFAULT)\s+[\s\S]*$/i, "").replace(/\s*=[\s\S]*$/, "").trim();
    const mode = /^(IN|OUT|INOUT|VARIADIC)\s+/i.exec(a);
    if (mode) { if (/^OUT$/i.test(mode[1])) return []; a = a.slice(mode[0].length); }
    const multiword = /^(timestamp|time|double|character|bit|interval|national)\b/i.test(a);
    if (!multiword && /\s/.test(a)) a = a.replace(new RegExp(`^${IDENT}\\s+`), "");
    return [normType(a)];
  }).join(", ");
}

type Policy = { roles: string[]; using: string; check: string };
type Fn = { kind: "function" | "procedure"; secdef: boolean; body: string };
// The USING (…) and WITH CHECK (…) expressions of a CREATE/ALTER POLICY statement (ALTER replaces only what it names).
function policyClauses(stmt: Stmt): { using?: string; check?: string } {
  const out: { using?: string; check?: string } = {};
  const u = /\bUSING\s*\(/i.exec(stmt.masked);
  let after = 0;
  if (u) { const open = u.index + u[0].length - 1, close = balanced(stmt.masked, open); out.using = stmt.text.slice(open + 1, close); after = close; }
  const c = /\bWITH\s+CHECK\s*\(/i.exec(stmt.masked.slice(after));
  if (c) { const open = after + c.index + c[0].length - 1, close = balanced(stmt.masked, open); out.check = stmt.text.slice(open + 1, close); }
  return out;
}
const DYNAMIC_DDL = /\b(CREATE|DROP)\s+(OR\s+REPLACE\s+)?(POLICY|FUNCTION|PROCEDURE|ROUTINE)\b|\bALTER\s+(POLICY|ROUTINE)\b|\bALTER\s+(FUNCTION|PROCEDURE)\b[^\n;]*\b(RENAME|SECURITY|SET\s+SCHEMA)\b|\bALTER\s+TABLE\b[^\n;]*\b(RENAME\s+TO|SET\s+SCHEMA)\b|\bSECURITY\s+(DEFINER|INVOKER)\b/i;
// Leading whitespace and comments are stripped first (`EXECUTE '/* x */ CREATE POLICY …'` is still DDL).
const LEAD = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
const isDynamicDdl = (literal: string) => { const l = literal.replace(LEAD, ""); return /^(CREATE|DROP|ALTER)\b/i.test(l) && DYNAMIC_DDL.test(l); };
// Policy/routine DDL written as plain code (not a literal) inside a routine body runs at call time, not at migration time.
const STATIC_ROUTINE_DDL = /\b(CREATE\s+(OR\s+REPLACE\s+)?(POLICY|FUNCTION|PROCEDURE|ROUTINE)|(DROP|ALTER)\s+(POLICY|FUNCTION|PROCEDURE|ROUTINE))\b|\bALTER\s+TABLE\b[^;]*\b(RENAME\s+TO|SET\s+SCHEMA)\b/i;
// A single-quoted body ('…' after AS / DO / EXECUTE) holds its quotes doubled; undo that before lexing it again.
// Newlines are untouched, so line numbers still hold.
const unquote = (delim: string, body: string) => delim === "'" ? body.replaceAll("''", "'") : body;
const DYNAMIC_PINS: Record<string, string> = {
  "20261018120000_schema.sql": "5e4a6feb7b7f49ca", "20261020120000_auth.sql": "8fddd9a235e83d8a",
};
// DO blocks that rewrite an existing routine in place (pg_get_functiondef → replace → EXECUTE). The replay keeps the
// pre-rewrite body, so these blocks are hash-pinned: a new or changed rewrite fails closed (B041_SQL_PARSE) until it is
// reviewed, and the opt-in catalog check proves the persona seeds of the live (rewritten) bodies equal the replay's.
const REWRITE_PINS: Record<string, string> = {
  "20261107150000_s3_bounded_share_locks.sql": "ef9dae8d0fe358ab", "20261121200000_b124_lease_end_dunning_stop.sql": "165a6eec3dd7ae87",
  "20261121210000_b124_s2_bill_stop.sql": "a991a7aabbbbdc1e", "20261123100000_b124_s1_fail_closed_defaults.sql": "67b130ab39e476aa",
  "20261124190000_b001_s3a_line.sql": "ffee2a0e3291a70f", "20261203120000_b136_independent_rent_channels.sql": "9c4e527e587616f2",
};
const ROUTINE = String.raw`(FUNCTION|PROCEDURE)`;

type Migration = { file: string; sql: string };
const diskMigrations = (): Migration[] => readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql")).sort()
  .map((file) => ({ file, sql: readFileSync(`supabase/migrations/${file}`, "utf8") }));

function replayMigrations(migrations: Migration[] = diskMigrations()) {
  const policies = new Map<string, Policy>();
  const functions = new Map<string, Fn>();
  const dynamicSeen: Record<string, string> = {};
  const rewriteSeen: Record<string, string> = {};
  for (const { file, sql: source } of migrations) {
    let schema = "public";
    const at = (stmt: Stmt, offset = 0) => `${file}:${offset ? lineAt(stmt, offset) : stmt.line}`;
    const renameTable = (from: string, to: string) => {
      for (const [key, p] of [...policies]) if (key.startsWith(`${from}.`) && key.split(".").length === 3) { policies.delete(key); policies.set(`${to}.${key.slice(from.length + 1)}`, p); }
    };
    const routineRef = (item: string, stmt: Stmt, change: (sig: string, fn: Fn) => { sig: string; fn: Fn } | undefined) => {
      const r = new RegExp(`^(${QNAME})\\s*(?:\\((.*)\\))?$`, "s").exec(item.trim());
      if (!r) throw parseError(at(stmt), `routine reference ${item.trim()}`);
      const name = qualify(r[1], schema);
      const matches = r[2] === undefined ? [...functions.keys()].filter((k) => k.startsWith(`${name}(`)) : [`${name}(${identityArgs(r[2])})`];
      for (const sig of matches) {
        const fn = functions.get(sig);
        if (!fn) continue; // IF EXISTS on an object outside migrations (or already gone)
        functions.delete(sig);
        const next = change(sig, fn);
        if (next) functions.set(next.sig, next.fn);
      }
    };
    const apply = (stmt: Stmt) => {
      const m = stmt.masked.replace(/\s+/g, " ").trim();
      const t = stmt.text;
      let r: RegExpExecArray | null;
      if ((r = new RegExp(`^SET (?:LOCAL |SESSION )?search_path\\s*(?:=|TO)\\s*(${IDENT})`, "i").exec(m))) {
        const first = ident(r[1].replace(/^'|'$/g, ""));
        if (!["$user", "pg_catalog"].includes(first)) schema = first;
      } else if ((r = new RegExp(`^CREATE POLICY (${IDENT}) ON (${QNAME})(.*)$`, "i").exec(m))) {
        const roles = /\bTO (.+?)(?: USING\b| WITH CHECK\b|$)/i.exec(r[3])?.[1].split(",").map((x) => ident(x.trim())) ?? ["public"];
        const { using = "", check = "" } = policyClauses(stmt);
        policies.set(`${qualify(r[2], schema)}.${ident(r[1])}`, { roles, using, check });
      } else if ((r = new RegExp(`^DROP POLICY (?:IF EXISTS )?(${IDENT}) ON (${QNAME})`, "i").exec(m))) {
        policies.delete(`${qualify(r[2], schema)}.${ident(r[1])}`);
      } else if ((r = new RegExp(`^ALTER POLICY (${IDENT}) ON (${QNAME}) (.*)$`, "i").exec(m))) {
        const table = qualify(r[2], schema), key = `${table}.${ident(r[1])}`, old = policies.get(key);
        if (!old) throw parseError(at(stmt), `ALTER POLICY on unknown ${key}`);
        const rename = new RegExp(`^RENAME TO (${IDENT})`, "i").exec(r[3]);
        if (rename) { policies.delete(key); policies.set(`${table}.${ident(rename[1])}`, old); }
        else {
          const roles = /\bTO (.+?)(?: USING\b| WITH CHECK\b|$)/i.exec(r[3])?.[1].split(",").map((x) => ident(x.trim()));
          const { using, check } = policyClauses(stmt);
          policies.set(key, { roles: roles ?? old.roles, using: using ?? old.using, check: check ?? old.check });
        }
      } else if ((r = new RegExp(`^CREATE (?:OR REPLACE )?${ROUTINE} (${QNAME}) ?\\(`, "i").exec(m))) {
        const kind = r[1].toLowerCase() as Fn["kind"];
        const head = new RegExp(`^\\s*CREATE\\s+(?:OR\\s+REPLACE\\s+)?${ROUTINE}\\s+${QNAME}\\s*\\(`, "i").exec(stmt.masked);
        if (!head) throw parseError(at(stmt), "CREATE FUNCTION head");
        const open = head.index + head[0].length - 1;
        const close = balanced(stmt.masked, open);
        const sig = `${qualify(r[2], schema)}(${identityArgs(stmt.masked.slice(open + 1, close))})`;
        if (/\bBEGIN\s+ATOMIC\b/i.test(stmt.masked.slice(close))) throw parseError(at(stmt), `${sig}: BEGIN ATOMIC body`);
        const as = /\bAS\s+(\$[A-Za-z0-9_]*\$|')/i.exec(stmt.masked.slice(close));
        if (!as) throw parseError(at(stmt), `${sig}: no AS '…' / AS $$…$$ body (SQL-standard RETURN body?)`);
        const start = close + as.index + as[0].length - as[1].length;
        const delim = as[1];
        const end = delim === "'" ? start + 1 + stmt.masked.slice(start + 1).indexOf("'") : stmt.masked.indexOf(delim, start + delim.length);
        const body = unquote(delim, t.slice(start + delim.length, end));
        // DDL built at runtime inside a routine body (EXECUTE 'CREATE POLICY …') is invisible to a replay: fail closed.
        for (const inner of splitSql(body, lineAt(stmt, start), file)) {
          const li = inner.literals.findIndex(isDynamicDdl), lit = inner.literals[li];
          if (lit) throw parseError(`${file}:${inner.literalLines[li]}`, `${sig} builds policy/routine DDL at runtime (${norm(lit).slice(0, 60)})`);
          const kw = inner.masked.search(STATIC_ROUTINE_DDL);
          if (kw >= 0) throw parseError(`${file}:${lineAt(inner, kw)}`, `${sig} runs policy/routine DDL when called (${norm(inner.masked.slice(kw)).slice(0, 60)})`);
        }
        functions.set(sig, { kind, secdef: /\bSECURITY DEFINER\b/i.test(m), body });
      } else if ((r = new RegExp(`^DROP ${ROUTINE} (?:IF EXISTS )?(.*?)(?: CASCADE| RESTRICT)?$`, "i").exec(m))) {
        for (const item of splitTop(r[2])) routineRef(item, stmt, () => undefined);
      } else if ((r = new RegExp(`^ALTER ${ROUTINE} (${QNAME}\\s*(?:\\([^()]*\\))?) (.*)$`, "i").exec(m))) {
        const action = r[3];
        routineRef(r[2], stmt, (sig, fn) => {
          const rename = new RegExp(`^RENAME TO (${IDENT})`, "i").exec(action);
          const setSchema = new RegExp(`^SET SCHEMA (${IDENT})`, "i").exec(action);
          if (rename || setSchema) {
            const [qn, args] = [sig.slice(0, sig.indexOf("(")), sig.slice(sig.indexOf("("))];
            const [s, n] = qn.split(".");
            return { sig: `${setSchema ? ident(setSchema[1]) : s}.${rename ? ident(rename[1]) : n}${args}`, fn };
          }
          if (/\bSECURITY DEFINER\b/i.test(action)) return { sig, fn: { ...fn, secdef: true } };
          if (/\bSECURITY INVOKER\b/i.test(action)) return { sig, fn: { ...fn, secdef: false } };
          return { sig, fn };
        });
      } else if ((r = /^DROP TABLE (?:IF EXISTS )?(.*?)(?: CASCADE| RESTRICT)?$/i.exec(m))) {
        for (const item of splitTop(r[1])) {
          const table = qualify(item.trim(), schema);
          for (const key of [...policies.keys()]) if (key.startsWith(`${table}.`) && key.split(".").length === 3) policies.delete(key);
        }
      } else if ((r = new RegExp(`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${QNAME}) RENAME TO (${IDENT})$`, "i").exec(m))) {
        const from = qualify(r[1], schema);
        renameTable(from, `${from.split(".")[0]}.${ident(r[2])}`);
      } else if ((r = new RegExp(`^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(${QNAME}) SET SCHEMA (${IDENT})$`, "i").exec(m))) {
        const from = qualify(r[1], schema);
        renameTable(from, `${ident(r[2])}.${from.split(".")[1]}`);
      } else if (/^DO\b/i.test(m)) {
        const open = /\$[A-Za-z0-9_]*\$|'/.exec(stmt.masked);
        if (!open) throw parseError(at(stmt), "DO without body");
        const delim = open[0], start = open.index + delim.length;
        const body = unquote(delim, t.slice(start, stmt.masked.indexOf(delim, start)));
        const inner = splitSql(body, lineAt(stmt, start), file);
        // Dynamic DDL that changes the policy set, a routine's identity or its SECURITY mode (SET search_path is harmless).
        // A pinned format() loop is expanded; `EXECUTE <one literal>` is static DDL and is replayed; anything else fails.
        if (inner.some((s) => /\bpg_get_functiondef\s*\(/i.test(s.masked)) && inner.some((s) => /(^|\b(BEGIN|THEN|LOOP|ELSE))\s*EXECUTE\s+(?![$'])/i.test(s.masked))) {
          rewriteSeen[file] = digest(`${rewriteSeen[file] ?? ""}${digest(norm(body))}`);
        }
        if (file in DYNAMIC_PINS && inner.some((s) => s.literals.some(isDynamicDdl) && /\bformat\s*\(/i.test(s.masked))) {
          dynamicSeen[file] = digest(body.replace(/\r\n?/g, "\n"));
          for (const sql of expandDynamic(file, body)) for (const s of splitSql(sql, stmt.line, file)) apply(s);
          return;
        }
        for (const s of inner) {
          const exec = /^\s*EXECUTE\s+(\$[A-Za-z0-9_]*\$|')/i.exec(s.masked);
          if (exec) {
            const d = exec[1], from = exec.index + exec[0].length;
            const to = d === "'" ? s.masked.indexOf("'", from) : s.masked.indexOf(d, from);
            if (to >= 0 && !s.masked.slice(to + d.length).trim()) {
              for (const st of splitSql(unquote(d, s.text.slice(from, to)), lineAt(s, from), file)) apply(st);
              continue;
            }
          }
          const li = s.literals.findIndex(isDynamicDdl), lit = s.literals[li];
          if (lit) throw parseError(`${file}:${s.literalLines[li]}`, `dynamic policy/routine DDL in a DO block (${norm(lit).slice(0, 60)})`);
          // Static DDL inside the block (plpgsql runs utility statements directly), possibly after BEGIN / IF … THEN.
          const kw = s.masked.search(/\b(CREATE\s+(OR\s+REPLACE\s+)?(POLICY|FUNCTION|PROCEDURE|ROUTINE)|(DROP|ALTER)\s+(POLICY|FUNCTION|PROCEDURE|ROUTINE|TABLE|SCHEMA))\b/i);
          if (kw >= 0) apply({ text: s.text.slice(kw), masked: s.masked.slice(kw), literals: s.literals, literalLines: s.literalLines, line: lineAt(s, kw) });
        }
      } else if (/^(CREATE (OR REPLACE )?|ALTER |DROP )(POLICY|FUNCTION|PROCEDURE|ROUTINE)\b|^(ALTER|DROP) SCHEMA\b/i.test(m)) {
        throw parseError(at(stmt), `unrecognised form: ${m.slice(0, 80)}`);
      }
    };
    for (const stmt of splitSql(source, 1, file)) apply(stmt);
  }
  return { policies, functions, dynamicSeen, rewriteSeen };
}

// The two loops that create policies through EXECUTE format(). Their bodies are hash-pinned (DYNAMIC_PINS) so a change
// to them, or a new dynamic block anywhere, fails instead of being silently mis-expanded.
function expandDynamic(file: string, body: string): string[] {
  const out: string[] = [];
  const team = (tbl: string, roles: string, cmds: string[]) => {
    const check = `app.has_role(org_id, '${roles}'::org_role[])`;
    for (const cmd of cmds) {
      if (cmd === "read") out.push(`CREATE POLICY team_read ON ${tbl} FOR SELECT TO authenticated USING (app.is_member(org_id))`);
      if (cmd === "insert") out.push(`CREATE POLICY team_insert ON ${tbl} FOR INSERT TO authenticated WITH CHECK (${check})`);
      if (cmd === "update") out.push(`CREATE POLICY team_update ON ${tbl} FOR UPDATE TO authenticated USING (${check}) WITH CHECK (${check})`);
      if (cmd === "delete") out.push(`CREATE POLICY team_delete ON ${tbl} FOR DELETE TO authenticated USING (${check})`);
    }
  };
  if (file === "20261018120000_schema.sql") {
    for (const [, tbl, roles, insertOnly] of body.matchAll(/\(\s*'(\w+)'\s*,\s*'(\{[^']*\})'\s*,\s*(true|false)\s*\)/g)) {
      team(tbl, roles, roles === "{}" ? ["read"] : insertOnly === "true" ? ["read", "insert"] : ["read", "insert", "update", "delete"]);
    }
  } else if (file === "20261020120000_auth.sql") {
    const list = /FOREACH\s+\w+\s+IN\s+ARRAY\s+ARRAY\[([^\]]*)\]/i.exec(body);
    if (!list) throw parseError(file, "unexpected dynamic block");
    for (const tbl of list[1].split(",").map((s) => s.trim().replace(/^'|'$/g, ""))) {
      for (const cmd of ["insert", "update", "delete"]) out.push(`DROP POLICY IF EXISTS team_${cmd} ON ${tbl}`);
      team(tbl, "{admin,accountant}", ["insert", "update", "delete"]);
    }
  }
  if (!out.length) throw parseError(file, "dynamic block expanded to nothing");
  return out.map((s) => `${s};`);
}

// Inclusion markers for SECURITY DEFINER bodies (the brief's list), and persona evidence for classification.
const INCLUDE = /\bauth\.uid\s*\(\s*\)|app\.active_org_id|\bmy_contact_ids\b|\bis_my_contact\b|\bis_lease_tenant\b|\bis_property_owner\b|\bhas_role\b|\bis_member\b/i;
type Tag = Persona | "contact";
// Persona evidence. Helpers are followed transitively through `app.`/`public.` calls (can_see_ticket → is_member +
// is_lease_tenant + is_my_contact + is_property_owner), so a policy that only calls a wrapper still gets evidence.
// `contact` (my_contact_ids / is_my_contact) means "any persona holding this person's contact": never a persona alone.
const PERSONA_MARKERS: [Tag, RegExp][] = [
  ["staff", /\b(is_member|has_role)\s*\(/i],
  ["tenant", /\b(is_lease_tenant|my_tenant_leases|tenant_of_property)\s*\(/i],
  ["owner", /\b(is_property_owner)\s*\(/i],
  ["contact", /\b(my_contact_ids|is_my_contact)\s*\(/i],
];
const HELPER_TAGS: Record<string, Tag> = {
  "app.is_member": "staff", "app.has_role": "staff", "app.is_lease_tenant": "tenant", "app.my_tenant_leases": "tenant",
  "app.tenant_of_property": "tenant", "app.is_property_owner": "owner", "app.my_contact_ids": "contact", "app.is_my_contact": "contact",
};
function sqlTagger(functions: Map<string, Fn>) {
  const byName = new Map<string, string[]>();
  for (const [sig, fn] of functions) { const name = sig.slice(0, sig.indexOf("(")); byName.set(name, [...(byName.get(name) ?? []), fn.body]); }
  const memo = new Map<string, Map<Tag, string>>();
  const tags = (text: string, own: string | null, seen: Set<string>): Map<Tag, string> => {
    const out = new Map<Tag, string>();
    if (own && HELPER_TAGS[own]) out.set(HELPER_TAGS[own], own);
    for (const [tag, re] of PERSONA_MARKERS) if (re.test(text) && !out.has(tag)) out.set(tag, re.exec(text)![1]);
    for (const [, schema, fname] of text.matchAll(/\b(app|public)\s*\.\s*([a-z_][a-z0-9_]*)\s*\(/gi)) {
      const callee = `${schema.toLowerCase()}.${fname.toLowerCase()}`;
      if (callee === own || seen.has(callee) || !byName.has(callee)) continue;
      for (const [tag] of named(callee, seen)) if (!out.has(tag)) out.set(tag, `via ${callee}`);
    }
    return out;
  };
  const named = (name: string, seen: Set<string>): Map<Tag, string> => {
    const cached = memo.get(name);
    if (cached) return cached;
    const next = new Set(seen).add(name);
    const result = HELPER_TAGS[name] ? new Map<Tag, string>([[HELPER_TAGS[name], name]]) : tags((byName.get(name) ?? []).join("\n"), name, next);
    if (!seen.size) memo.set(name, result);
    return result;
  };
  return (text: string, own: string | null) => tags(text, own, new Set(own ? [own] : []));
}
// `text` is the object's own predicate/body (inline auth.uid() is looked for there, not in helpers it calls).
function seedSql(found: Map<Tag, string>, text: string, roles: string[] | null): Omit<Entry, "hash"> {
  const personas = new Set([...found.keys()].filter((p): p is Persona => p !== "contact"));
  const contact = found.has("contact");
  const why: string[] = [];
  if (roles) why.push(`to ${roles.join(",")}`);
  if (found.size) why.push([...found].map(([tag, from]) => `${tag}(${from})`).join(","));
  else why.push(/\bauth\.uid\s*\(/i.test(text) ? "auth.uid only" : "no persona marker");
  if (roles?.includes("anon")) personas.add("public-token");
  let seed: Persona = "unclassified";
  if (roles && roles.every((r) => ["service_role", "postgres", "supabase_admin"].includes(r))) seed = "service-cron";
  else if (personas.size >= 2 || (contact && personas.size >= 1)) seed = "multi"; // contact helpers span personas
  else if (personas.has("staff") && /\bauth\.uid\s*\(/i.test(text)) {
    why.push("inline auth.uid beside a staff helper"); // e.g. org_read: is_member(id) OR own contact row
  } else if (personas.size === 1) seed = [...personas][0];
  return { class: seed, seed, why: why.join("; ") };
}

function scanSql(migrations?: Migration[]) {
  const { policies, functions, dynamicSeen, rewriteSeen } = replayMigrations(migrations);
  const tagger = sqlTagger(functions);
  const out: Record<string, Entry> = {};
  for (const [key, p] of policies) {
    const text = `USING (${p.using}) WITH CHECK (${p.check})`;
    out[`policy:${key}`] = { ...seedSql(tagger(text, null), text, p.roles), hash: digest(norm(`${[...p.roles].sort().join(",")}|${p.using}|${p.check}`)) };
  }
  for (const [sig, fn] of functions) {
    if (!fn.secdef || !INCLUDE.test(fn.body)) continue;
    out[`${fn.kind}:${sig}`] = { ...seedSql(tagger(fn.body, sig.slice(0, sig.indexOf("("))), fn.body, null), hash: digest(norm(fn.body)) };
  }
  return { entries: out, policies, functions, dynamicSeen, rewriteSeen };
}

// ---------------------------------------------------------------------------------------------------------- manifest
function serialize(manifest: Manifest) {
  const section = (entries: Record<string, Entry>) => Object.keys(entries).sort().map((k) =>
    `    ${JSON.stringify(k)}: ${JSON.stringify({ class: entries[k].class, seed: entries[k].seed, why: entries[k].why, hash: entries[k].hash })}`).join(",\n");
  return `{\n  "readme": [\n${manifest.readme.map((l) => `    ${JSON.stringify(l)}`).join(",\n")}\n  ],\n  "regenerate": ${JSON.stringify(manifest.regenerate)},\n`
    + `  "app": {\n${section(manifest.app)}\n  },\n  "sql": {\n${section(manifest.sql)}\n  }\n}\n`;
}
const README = [
  "B-041 P2 exact-set access inventory. Generated, then human-owned: edit `class` only; `seed`/`why` are the heuristic at generation time, `hash` the body/statement it was reviewed against.",
  "Classes: staff, tenant, owner, vendor, service-cron (no human session), public-token (token-bearer routes), multi (>1 persona; S-a2.8 splits), unclassified (undecided).",
  `See the header of ${SELF} for keys, heuristics and how P3-P6 consume this file. Regenerate: ${REGENERATE}`,
];
function loadManifest(): Manifest | null {
  try { return JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest; } catch { return null; }
}
function diff(label: string, actual: Record<string, Entry>, pinned: Record<string, Entry>) {
  const missing = Object.keys(actual).filter((k) => !(k in pinned)).sort();
  const stale = Object.keys(pinned).filter((k) => !(k in actual)).sort();
  const changed = Object.keys(actual).filter((k) => k in pinned && pinned[k].hash !== actual[k].hash).sort();
  return [...missing.map((k) => `  + ${label} in code, not in manifest: ${k}`), ...stale.map((k) => `  - ${label} in manifest, not in code: ${k}`),
    ...changed.map((k) => `  ~ ${label} changed in place (re-check its persona class, then regenerate): ${k}`)];
}
function counts(entries: Record<string, Entry>) {
  const c = Object.fromEntries(CLASSES.map((k) => [k, 0])) as Record<Persona, number>;
  for (const e of Object.values(entries)) c[e.class]++;
  return c;
}

const app = scanApp();
const sql = scanSql();
const writing = process.env.B041_WRITE_INVENTORY === "1";
if (writing) {
  const previous = loadManifest();
  const keep = (fresh: Record<string, Entry>, old: Record<string, Entry> | undefined) => Object.fromEntries(Object.entries(fresh).map(([k, e]) =>
    [k, { ...e, class: old?.[k] && CLASSES.includes(old[k].class) ? old[k].class : e.seed }]));
  mkdirSync(posix.dirname(MANIFEST), { recursive: true });
  writeFileSync(MANIFEST, serialize({ readme: README, regenerate: REGENERATE, app: keep(app, previous?.app), sql: keep(sql.entries, previous?.sql) }));
}
const manifest = loadManifest();

test("B041 dynamic policy blocks are the pinned ones", () => {
  assert.deepEqual(sql.dynamicSeen, DYNAMIC_PINS, "B041_SQL_PARSE: a dynamic policy block changed; re-review expandDynamic() and update DYNAMIC_PINS");
  assert.deepEqual(sql.rewriteSeen, REWRITE_PINS, "B041_SQL_PARSE: an in-place routine rewrite (pg_get_functiondef + EXECUTE) is new or changed; review its effect on persona markers, run the B041_CATALOG_CHECK subtest, then update REWRITE_PINS");
});

test("B041 access inventory matches code exactly (app call sites + SQL policies/definer functions, keys and bodies)", () => {
  assert.ok(manifest, `B041_INVENTORY_DRIFT: ${MANIFEST} missing or invalid JSON. Regenerate: ${REGENERATE}`);
  const drift = [...diff("app site", app, manifest.app), ...diff("sql object", sql.entries, manifest.sql)];
  const invalid = [...Object.entries(manifest.app), ...Object.entries(manifest.sql)].filter(([, e]) => !CLASSES.includes(e.class)).map(([k, e]) => `  ! invalid class ${e.class}: ${k}`);
  assert.deepEqual([...drift, ...invalid], [], `B041_INVENTORY_DRIFT (${drift.length} drifted, ${invalid.length} invalid):\n${[...drift, ...invalid].slice(0, 60).join("\n")}\nReview (a changed body may change its persona class), then regenerate: ${REGENERATE}`);
});

test("B041 unclassified and multi counts stay at or under their ceilings", () => {
  assert.ok(manifest);
  const a = counts(manifest.app), s = counts(manifest.sql);
  console.log(`B041 inventory: app ${Object.keys(manifest.app).length} sites ${JSON.stringify(a)}; sql ${Object.keys(manifest.sql).length} objects ${JSON.stringify(s)}`);
  console.log(`B041 unclassified: app ${a.unclassified}, sql ${s.unclassified} (P3 makes this a hard zero); multi: app ${a.multi}, sql ${s.multi}`);
  const failures = [
    ...(a.unclassified > UNCLASSIFIED_CEILING.app || s.unclassified > UNCLASSIFIED_CEILING.sql ? [`B041_UNCLASSIFIED_CEILING: app ${a.unclassified}/${UNCLASSIFIED_CEILING.app}, sql ${s.unclassified}/${UNCLASSIFIED_CEILING.sql}. Classify the new entries in ${MANIFEST}; the ceiling may only go down.`] : []),
    ...(a.multi > MULTI_CEILING.app || s.multi > MULTI_CEILING.sql ? [`B041_MULTI_CEILING: app ${a.multi}/${MULTI_CEILING.app}, sql ${s.multi}/${MULTI_CEILING.sql}. Split the new multi-persona entries; the ceiling may only go down.`] : []),
  ];
  assert.deepEqual(failures, [], failures.join("\n"));
  if (a.unclassified < UNCLASSIFIED_CEILING.app || s.unclassified < UNCLASSIFIED_CEILING.sql || a.multi < MULTI_CEILING.app || s.multi < MULTI_CEILING.sql) {
    console.log("B041: a count is below its ceiling; lower the ceiling in this file to lock the gain in.");
  }
});

// ------------------------------------------------------------------------------------------------------- fixtures
const fxSql = (sql: string) => replayMigrations([{ file: "fx.sql", sql }]);
const parseFails = (sql: string, line: number) => assert.throws(() => fxSql(sql), (e: unknown) =>
  e instanceof SqlParseError && e.message.startsWith(`B041_SQL_PARSE: fx.sql:${line}:`));

test("B041 fixture: CREATE FUNCTION inside a DO block is replayed (static and via EXECUTE literal)", () => {
  const { functions } = fxSql(`DO $$ BEGIN
  CREATE OR REPLACE FUNCTION app.fx_do(p uuid) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $f$ SELECT auth.uid() $f$;
  EXECUTE $x$ CREATE FUNCTION app.fx_exec() RETURNS void LANGUAGE sql SECURITY DEFINER AS 'SELECT app.is_member(null)' $x$;
END $$;`);
  assert.deepEqual([...functions].map(([sig, f]) => [sig, f.kind, f.secdef]), [["app.fx_do(uuid)", "function", true], ["app.fx_exec()", "function", true]]);
});
test("B041 fixture: CREATE PROCEDURE … SECURITY DEFINER is inventoried as a procedure", () => {
  const { entries } = scanSql([{ file: "fx.sql", sql: "CREATE PROCEDURE app.fx_proc(p_org uuid) LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN PERFORM app.is_member(p_org); END $$;" }]);
  assert.deepEqual(Object.keys(entries), ["procedure:app.fx_proc(uuid)"]);
});
test("B041 fixture: BEGIN ATOMIC and RETURN-only bodies fail closed with file:line", () => {
  parseFails("SELECT 1;\n\nCREATE FUNCTION app.fx_atomic() RETURNS uuid LANGUAGE sql SECURITY DEFINER\nBEGIN ATOMIC SELECT auth.uid(); END;", 3);
  parseFails("CREATE FUNCTION app.fx_ret() RETURNS uuid LANGUAGE sql SECURITY DEFINER RETURN auth.uid();", 1);
});
test("B041 fixture: EXECUTE 'CREATE POLICY …' inside an ordinary plpgsql function fails closed with file:line", () => {
  parseFails(`CREATE FUNCTION app.fx_dyn(t text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'CREATE POLICY p ON ' || quote_ident(t) || ' USING (true)';
END $$;`, 3);
  parseFails("DO $$ BEGIN\n  EXECUTE 'DROP POLICY p ON ' || 't';\nEND $$;", 2);
});
test("B041 fixture: single-quoted bodies are unescaped before they are lexed again", () => {
  parseFails("CREATE FUNCTION app.fx(t text) RETURNS void LANGUAGE plpgsql AS 'BEGIN EXECUTE ''CREATE POLICY p ON '' || quote_ident(t); END';", 1);
  const { entries } = scanSql([{ file: "fx.sql", sql: "DO $$ BEGIN PERFORM 1; EXECUTE 'CREATE FUNCTION app.f() RETURNS uuid LANGUAGE sql SECURITY DEFINER AS ''SELECT auth.uid()'''; END $$;" }]);
  assert.deepEqual(Object.keys(entries), ["function:app.f()"]);
  const { functions } = fxSql("DO 'BEGIN CREATE FUNCTION app.g() RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $f$ SELECT ''x''::text $f$; END';");
  assert.equal(functions.get("app.g()")?.body.trim(), "SELECT 'x'::text");
  const { functions: quoted } = fxSql("CREATE FUNCTION app.h() RETURNS boolean LANGUAGE sql SECURITY DEFINER AS 'SELECT app.is_member(''x''::uuid)';");
  assert.equal(quoted.get("app.h()")?.body, "SELECT app.is_member('x'::uuid)", "AS '…' body is stored unescaped (hash + persona tags)");
});
test("B041 fixture: DDL hidden behind a leading comment, or written statically in a routine body, fails closed", () => {
  parseFails("DO $$ BEGIN\n  EXECUTE '/* why */ -- note\n CREATE POLICY p ON ' || 't' || ' USING (true)';\nEND $$;", 2);
  parseFails("CREATE FUNCTION app.fx_static() RETURNS void LANGUAGE plpgsql AS $$\nBEGIN\n  CREATE POLICY p ON t USING (true);\nEND $$;", 3);
});
test("B041 fixture: ALTER TABLE … RENAME TO / SET SCHEMA moves the table's policies (top level and in DO)", () => {
  const { policies } = fxSql(`CREATE POLICY p ON a USING (app.is_member(org_id));
ALTER TABLE a RENAME TO b;
DO $$ BEGIN ALTER TABLE public.b SET SCHEMA app; END $$;`);
  assert.deepEqual([...policies.keys()], ["app.b.p"]);
  parseFails("SELECT 1;\nALTER ROUTINE app.f() SECURITY DEFINER;", 2);
});
test("B041 fixture: an in-place routine rewrite (pg_get_functiondef + EXECUTE) is detected for the pin", () => {
  const { rewriteSeen } = fxSql(`DO $$ DECLARE d text; BEGIN
  d := pg_get_functiondef('app.f()'::regprocedure);
  EXECUTE replace(d, 'is_member', 'is_lease_tenant');
END $$;`);
  assert.deepEqual(Object.keys(rewriteSeen), ["fx.sql"]);
});
test("B041 fixture: an in-place body change under the same key is drift", () => {
  const before = scanSql([{ file: "fx.sql", sql: "CREATE POLICY p ON a USING (app.is_member(org_id));" }]).entries;
  const after = scanSql([{ file: "fx.sql", sql: "CREATE POLICY p ON a USING (app.is_member(org_id) OR user_id = auth.uid());" }]).entries;
  assert.deepEqual(diff("sql object", after, before), ["  ~ sql object changed in place (re-check its persona class, then regenerate): policy:public.a.p"]);
  const crlf = scanSql([{ file: "fx.sql", sql: "CREATE POLICY p ON a\r\n  USING (app.is_member(org_id));" }]).entries;
  assert.deepEqual(diff("sql object", crlf, before), [], "CRLF/whitespace is not drift");
});
test("B041 fixture: seedSql — contact helpers beside a persona are multi; a staff definer with inline auth.uid is not staff", () => {
  const seeds = scanSql([{ file: "fx.sql", sql: `
CREATE POLICY t ON leases USING (app.is_lease_tenant(id) AND app.is_my_contact(contact_id));
CREATE POLICY o ON properties USING (app.is_property_owner(id) OR id IN (SELECT app.my_contact_ids()));
CREATE FUNCTION app.fx_mixed(p_org uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER AS $$
  SELECT app.is_member(p_org) OR EXISTS (SELECT 1 FROM contacts WHERE user_id = auth.uid()) $$;` }]).entries;
  assert.deepEqual(Object.fromEntries(Object.entries(seeds).map(([k, e]) => [k, e.seed])),
    { "policy:public.leases.t": "multi", "policy:public.properties.o": "multi", "function:app.fx_mixed(uuid)": "unclassified" });
});
test("B041 fixture: app scanner sees dynamic imports, namespace barrels and stored references", () => {
  const sites = scanApp(new Map([
    ["src/server/db.ts", "export async function tx() {}\nexport async function query() {}"],
    ["src/server/fx-barrel.ts", 'export * as db from "./db";\nexport * from "./db";'],
    ["src/server/fx-sites.ts", `import * as barrel from "./fx-barrel";
import { db as nsDb } from "./fx-barrel";
export async function dynCall(u: string) { return (await import("./db")).tx(u, async () => 1); }
export async function dynNs() { const db = await import("./db"); return db.query("select 1"); }
export async function starBarrel(u: string) { return barrel.tx(u, async () => 1); }
export async function nestedNs() { return barrel.db.query("select 1"); }
export async function nsBarrel() { return nsDb.query("select 1"); }
export function stored() { const f = nsDb.tx; return f; }`],
  ]));
  assert.deepEqual(Object.keys(sites).sort(), [
    "src/server/fx-sites.ts::dynCall::tx#0", "src/server/fx-sites.ts::dynNs::query#0", "src/server/fx-sites.ts::nestedNs::query#0",
    "src/server/fx-sites.ts::nsBarrel::query#0", "src/server/fx-sites.ts::starBarrel::tx#0", "src/server/fx-sites.ts::stored.f::tx(ref)#0",
  ]);
});

// Opt-in: the static replay equals a FRESH migrated database's catalog. Run against a disposable local DB, e.g.
//   B041_CATALOG_CHECK=1 bash scripts/red-on-base-db.sh src/server/b041-access-inventory.test.ts
test("B041 static SQL replay equals the migrated catalog", { skip: process.env.B041_CATALOG_CHECK === "1" ? false : "opt in with B041_CATALOG_CHECK=1 on a fresh disposable DB" }, async () => {
  const { disposableDbUrl } = await import("./test-disposable-db");
  const { Client } = await import("pg");
  disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const pol = (await client.query<{ key: string }>(`SELECT schemaname||'.'||tablename||'.'||policyname AS key FROM pg_policies`)).rows.map((r) => r.key).sort();
    assert.deepEqual(pol, [...sql.policies.keys()].sort(), "policy set");
    const fns = (await client.query<{ sig: string; kind: string; secdef: boolean; src: string }>(`SELECT n.nspname||'.'||p.proname||'('||oidvectortypes(p.proargtypes)||')' AS sig,
        CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END AS kind, p.prosecdef AS secdef, p.prosrc AS src
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname NOT IN ('pg_catalog','information_schema','pg_toast') AND p.prokind IN ('f','p')`)).rows;
    const catalogDefiners = fns.filter((f) => f.secdef).map((f) => f.sig).sort();
    const parsedDefiners = [...sql.functions].filter(([, f]) => f.secdef).map(([sig]) => sig).sort();
    assert.deepEqual(catalogDefiners.filter((s) => !parsedDefiners.includes(s)), [], "definers in catalog, missing from replay");
    assert.deepEqual(parsedDefiners.filter((s) => !catalogDefiners.includes(s)), [], "definers in replay, missing from catalog");
    const catalogInventory = fns.filter((f) => f.secdef && INCLUDE.test(f.src)).map((f) => `${f.kind}:${f.sig}`).sort();
    assert.deepEqual(catalogInventory, Object.keys(sql.entries).filter((k) => !k.startsWith("policy:")).sort(), "inventoried definer set");
    // In-place rewrites (REWRITE_PINS) make the live body differ from the replayed one; the persona evidence must not.
    const tagger = sqlTagger(sql.functions);
    const seedDrift = fns.flatMap((f) => {
      const e = sql.entries[`${f.kind}:${f.sig}`];
      const live = e && seedSql(tagger(f.src, f.sig.slice(0, f.sig.indexOf("("))), f.src, null).seed;
      return e && live !== e.seed ? [`${f.kind}:${f.sig} replay=${e.seed} live=${live}`] : [];
    });
    assert.deepEqual(seedDrift, [], "B041_SQL_PARSE: a live definer body seeds a different persona than the replay");
    const bodyDrift = fns.filter((f) => f.secdef && sql.functions.get(f.sig) && norm(sql.functions.get(f.sig)!.body) !== norm(f.src)).map((f) => f.sig);
    console.log(`B041 catalog check: ${pol.length} policies, ${catalogDefiners.length} definers, ${catalogInventory.length} inventoried definers — equal to the replay; ${bodyDrift.length} definer bodies rewritten after CREATE (e.g. by pg_get_functiondef rewrites)`);
  } finally { await client.end(); }
});
