// Read Git objects, never execute code from the compared revisions.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { posix as path } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import ts from 'typescript';

export const manifest = JSON.parse(readFileSync(new URL('../ci/core-manifest.json', import.meta.url))).entries;
export const authPaths = [
  /^src\/server\/session[^/]*\.ts$/, // session identity
  /^src\/server\/auth/, // authentication and auth actions
  /^src\/server\/[^/]*rls/, // row-level security clients
  /^src\/middleware\.ts$/, // request boundary
  /^src\/server\/portal-role/, // portal role resolution
  /^src\/server\/b017-/, // admission and entry permission inventories
  /^src\/server\/consent-gate/, // consent before data access
  /^src\/server\/b041-session-context\.ts$/, // LINE session creation and binding
  /^src\/server\/staff-entry-session\.ts$/, // staff getSession and admission redirect
  /^src\/server\/b041-account-context\.ts$/, // account switch and session rotation
  /^src\/server\/org-guard\.ts$/, // enforce the session organization
  /^src\/server\/org-scope\.ts$/, // resolve organization and environment cookies
  /^src\/server\/db\.ts$/, // project request session identity into RLS
  /^src\/server\/perms\.ts$/, // role and path authorization
  /^src\/server\/cron-auth\.ts$/, // authenticate scheduled requests
  /^src\/server\/public-origin\.ts$/, // session cookie scope and options
  /^src\/server\/sign-out\.ts$/, // expire authentication cookies
  /^src\/lib\/cookie-names\.ts$/, // authentication cookie names
  /^src\/server\/consent(-actions)?\.ts$/, // current consent validation and acceptance
  /^src\/server\/partner-consent(-gate|-rules)?\.ts$/, // staff partner consent checks
  /^src\/server\/(page-)?flag-gate\.ts$/, // consent and session checks before flag access
  /^src\/server\/payee(-action-context|-consent)?\.ts$/, // payee session fallback and consent checks
  /^src\/server\/tenant-account(-actions)?\.ts$/, // tenant session access and revocation
  /^src\/server\/vendor-(accounts|notification-access|workbench)\.ts$/, // vendor account cookie admission
  /^src\/server\/notification-preferences\.ts$/, // portal session and consent checks
  /^src\/server\/signup(-actions|-admission|-gotrue|-v3)?\.ts$/, // signup identity, admission and session issuance
  /^src\/server\/reset-limit\.ts$/, // password reset throttling
  /^src\/server\/unit-qr-(cookie|signup)\.ts$/, // signup cookie and token validation
  /^src\/server\/line\/oauth-[^/]*\.ts$/, // LINE OAuth authorization and exchange
  /^src\/server\/line\/login-(link|routes|token)\.ts$/, // verify login claims and issue sessions
  /^src\/server\/line\/(bootstrap|entry|portal|switch)\.ts$/, // bind LINE entry and portal choice to a session
  /^src\/server\/line\/invite-handoff-route\.ts$/, // handoff browser and CSRF checks
  /^src\/server\/line\/vendor-(entry|job-routes|match-routes|scope)\.ts$/, // vendor sign-in and job cookies
  /^src\/server\/actions\.ts$/, // bind ID photo access to the signed-in session
  /^src\/server\/line\/webhook\.ts$/, // authenticate LINE callbacks
  /^src\/server\/esign\/(access|line-identity|line-routes)\.ts$/, // signer access and LINE identity checks
  /^src\/app\/api\/auth\//, // authentication endpoints
  /^src\/app\/api\/(account\/contexts?|env)\/route\.ts$/, // active account and environment selection
  /^src\/app\/api\/line\/session\/route\.ts$/, // exchange LINE proof for a session
  /^src\/app\/api\/line\/(login\/(start|callback)|reauth|bind|flows|identity|links(\/\[id\])?)\/route\.ts$/, // LINE login and account links
  /^src\/app\/api\/line\/(portal|switch|entry|invites\/accept|handoff\/redeem)\/route\.ts$/, // LINE portal admission
  /^src\/app\/api\/line\/vendor-job\/route\.ts$/, // vendor job cookie authorization
  /^src\/app\/api\/vendor-account\/(address|issuer-type|stamp)\/route\.ts$/, // cookie and workbench admission
  /^src\/app\/api\/id-documents\/photo\/route\.ts$/, // validate the photo token against the session
  /^src\/app\/api\/demo\/reset\/route\.ts$/, // admin authorization and session cookie removal
  /^src\/app\/api\/line\/webhook\/route\.ts$/, // signed LINE webhook entry
  /^src\/app\/api\/esign\/line\/(start|callback)\/route\.ts$/, // signer reauthentication
];
const code = /\.[cm]?[jt]sx?$/;
const testFile = /\.test\.[^/]+$/;
const infrastructure = [
  /^scripts\/(run-test-lists|test-chunks|rls-shards|ci-shard-rls)\.mjs$/,
  /^scripts\/(red-on-base[^/]*|ci-rls-shards[^/]*)\.(mjs|sh)$/,
  /^scripts\/db-(setup|reset|migrate)\./,
  /^(scripts|src|e2e)\/(.*\/)?[^/]*seed[^/]*\.(sh|[cm]?[jt]s)$/,
  /^(supabase\/stub|tests\/helpers)\//, /^src\/(.*\/)?test-/,
];

function withoutTestScripts(text) {
  const pkg = JSON.parse(text);
  for (const key of Object.keys(pkg.scripts ?? {})) {
    if (/^test(:|$)/.test(key)) delete pkg.scripts[key];
  }
  return pkg;
}

export function trigger(file, before, after) {
  if (/^(\.github|\.depot)\//.test(file)) return 'workflow';
  if (file.startsWith('supabase/migrations/') || /\.sql$/i.test(file)) return 'sql';
  if (/^(docs|e2e-evidence|tests\/lists)\/|\.md$/i.test(file) || testFile.test(file)) return;
  if (file === 'scripts/check-function-privileges.sh') return 'privileges';
  if (authPaths.some(pattern => pattern.test(file))) return 'permissions';
  if (infrastructure.some(pattern => pattern.test(file))) return 'test-infrastructure';
  if (file === 'package-lock.json') return 'lockfile';
  if (file === 'package.json') {
    try {
      if (isDeepStrictEqual(withoutTestScripts(before), withoutTestScripts(after))) return;
    } catch { /* Invalid or missing manifest. */ }
    return 'package';
  }
}

// Explicit list overrides take precedence over the collector defaults. Mirror
// run-test-lists on a historical tree without checking out or importing it.
export function inventory(files) {
  const excluded = new Set((files.get('tests/lists/not-in-ci.txt') ?? '').split('\n')
    .map(line => line.split('#')[0].trim()));
  const suites = new Map();
  for (const [file, text] of files) {
    const match = /^tests\/lists\/(unit|rls)\/.*\.txt$/.exec(file);
    if (match) for (const test of text.trim().split(/\r?\n/).slice(1)) {
      if (files.has(test)) suites.set(test, match[1]);
    }
  }
  for (const file of files.keys()) {
    if (!/^(src|scripts)\/.*\.test\.(tsx?|mjs)$/.test(file) || suites.has(file) ||
        excluded.has(file) || file === 'src/server/id-worker.integration.test.ts') continue;
    suites.set(file, file.includes('.integration.test.') ? 'rls' : 'unit');
  }
  return suites;
}

function dependencies(files, suites, reasons) {
  const config = ts.parseConfigFileTextToJson('tsconfig.json', files.get('tsconfig.json') ?? '{}').config;
  const alias = config?.compilerOptions?.paths?.['@/*']?.[0]?.replace(/\*$/, '') ?? 'src/';
  const edges = new Map();
  function resolve(file, spec) {
    const base = spec.startsWith('@/') ? path.join(alias, spec.slice(2)) : path.join(path.dirname(file), spec);
    for (const root of [base, base.replace(/\.[cm]?jsx?$/, '')]) {
      for (const ext of ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.d.ts', '.json',
        '/index.ts', '/index.tsx', '/index.js', '/index.mjs']) {
        if (files.has(root + ext)) return root + ext;
      }
    }
  }
  function parse(file) {
    if (edges.has(file) || !code.test(file)) return;
    const deps = new Set();
    const reads = new Set();
    edges.set(file, deps);
    const tree = ts.createSourceFile(file, files.get(file), ts.ScriptTarget.Latest);
    function visit(node) {
      const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
        : ts.isCallExpression(node) && ['import', 'require', 'require.resolve'].includes(node.expression.getText(tree))
          ? node.arguments[0] : ts.isExternalModuleReference(node) ? node.expression
          : ts.isImportTypeNode(node) ? node.argument.literal : undefined;
      if (spec && ts.isStringLiteralLike(spec) && /^(?:@\/|\.)/.test(spec.text)) {
        const dep = resolve(file, spec.text);
        if (dep) deps.add(dep);
        else reasons.add('unresolved-import');
      }
      if (suites.has(file) && ts.isStringLiteralLike(node)) {
        const ref = node.text.replace(/^\.\//, '');
        if (files.has(ref)) reads.add(ref);
        if (/^(?:\.\.?\/|@\/)/.test(node.text)) {
          const relative = resolve(file, node.text);
          if (relative) reads.add(relative);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    for (const dep of deps) parse(dep);
    for (const ref of reads) deps.add(ref);
  }
  for (const test of suites.keys()) parse(test);
  return edges;
}

export function select(files, changed, before, full = false, entries = manifest) {
  const suites = inventory(files);
  const core = { unit: [], rls: [] };
  for (const { file, suite } of entries) {
    if (files.has(file)) {
      core[suite].push(file);
      suites.set(file, suite);
    }
  }
  const reasons = new Set(full ? ['full-ci'] : []);
  const selected = new Set([...core.unit, ...core.rls]);
  // These two tests scan inventories without importing individual files.
  for (const file of changed) {
    const reason = trigger(file, before, files.get(file));
    if (reason) reasons.add(reason);
    if (testFile.test(file)) selected.add('scripts/test-chunks.test.mjs');
    if (/^src\/(app|server)\/.*\.tsx?$/.test(file)) selected.add('src/server/consent-entrypoints.test.ts');
  }
  const edges = dependencies(files, suites, reasons);
  const touched = new Set(changed);
  const mapped = new Set();
  for (const test of suites.keys()) {
    const reachable = new Set([test]);
    for (const file of reachable) {
      if (touched.has(file)) {
        selected.add(test);
        mapped.add(file);
      }
      for (const dep of edges.get(file) ?? []) reachable.add(dep);
    }
  }
  for (const file of changed) {
    if (!mapped.has(file) && !testFile.test(file) && !/^(docs|e2e-evidence|tests\/lists)\/|\.md$/i.test(file)
        && (code.test(file) || file.startsWith('src/') || /\.(?:sh|py|css)$/.test(file))
        && !trigger(file, before, files.get(file))) reasons.add('unmapped-code');
  }
  const result = { escalate: reasons.size > 0, reasons: [...reasons].sort(), unit: [], rls: [], core };
  for (const [file, suite] of suites) if (result.escalate || selected.has(file)) result[suite].push(file);
  return result;
}

function git(args, input) {
  return execFileSync('git', args, { input, maxBuffer: 128 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
}

function snapshot(head) {
  const files = new Map();
  const blobs = [];
  for (const record of git(['ls-tree', '-rz', head]).toString().split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    const file = record.slice(tab + 1);
    files.set(file, '');
    if (code.test(file) || /^(tests\/lists\/|(?:package|tsconfig)\.json$)/.test(file)) {
      blobs.push([file, record.slice(0, tab).split(' ')[2]]);
    }
  }
  const data = git(['cat-file', '--batch'], blobs.map(([, id]) => id + '\n').join(''));
  let offset = 0;
  for (const [file] of blobs) {
    const start = data.indexOf(10, offset) + 1;
    const size = Number(data.toString('ascii', offset, start).split(' ')[2]);
    if (!Number.isSafeInteger(size)) throw Error('Invalid Git blob');
    files.set(file, data.toString('utf8', start, start + size));
    offset = start + size + 1;
  }
  return files;
}

export function compareRefs(base, head, full) {
  if (![base, head].every(ref => /^[a-f\d]{7,40}$/i.test(ref))) throw Error('Expected commit IDs');
  const start = git(['merge-base', base, head]).toString().trim();
  const changed = git(['diff', '--no-renames', '--name-only', '-z', start, head, '--']).toString().split('\0').filter(Boolean);
  const before = changed.includes('package.json') && git(['ls-tree', start, '--', 'package.json']).length
    ? git(['show', start + ':package.json']).toString() : undefined;
  return select(snapshot(head), changed, before, full);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, label] = process.argv.slice(2);
  const result = compareRefs(base, head, label === 'full-ci');
  console.log(JSON.stringify(result));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `Unit ${result.unit.length}, RLS ${result.rls.length}, full ${Number(result.escalate)} ${result.reasons.join(', ')}\n`);
  }
}
