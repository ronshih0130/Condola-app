#!/usr/bin/env node
// Rule 12, report only. No npm dependencies, no execution of PR code or SQL.
// Offline: node scripts/merge-check.mjs --fixture context.json [receipt.md]
// Actions: node scripts/merge-check.mjs --github receipt.md
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  SPEC_CHANGE_RE, blockEvidence, checkVerification, isBugFix, proseLines,
  stripHtmlComments, verificationSection,
} from './check-pr-rules.mjs';

const SHA = /^[0-9a-f]{40}$/;
const MIGRATIONS = 'supabase/migrations/';
const INVENTORY = 'e2e-evidence/B-027/denial-inventory.md';
const MAC = 'shadow (self-hosted macOS)';
const MAC_WORKFLOW = '.github/workflows/ci-shadow.yml';
const CI_WORKFLOWS = new Set([MAC_WORKFLOW, '.github/workflows/ci.yml', '.github/workflows/ci-shadow-linux.yml']);
const TIER2 = 'CoS tier 2 (routine auto-merge) if full test:rls green + additive-only catalog DELTA';
const row = (name, status, evidence) => ({ name, status, evidence });

// SQL is an allowlist, not a keyword search. Mask literal contents, preserve
// quoted identifier case, and never treat comments as statement delimiters.
function statements(sql) {
  if (sql.includes('\0') || sql.includes('\ufffd')) throw Error('invalid SQL encoding');
  const tokens = [];
  const result = [];
  const token = /\s+|--[^\r\n]*|\/\*|"(?:[^"]|"")*"|'(?:[^']|'')*'|[a-z_][a-z_0-9]*|-?\d+(?:\.\d+)?|[(),.;]|\$(?:[a-z_]\w*)?\$/iy;
  let pos = 0;
  while (pos < sql.length) {
    token.lastIndex = pos;
    const part = token.exec(sql)?.[0];
    if (!part) throw Error('unknown token');
    pos = token.lastIndex;
    if (/^\s|^--/.test(part)) continue;
    if (part === '/*') {
      let depth = 1;
      while (depth && pos < sql.length) {
        if (sql.startsWith('/*', pos)) { depth++; pos += 2; }
        else if (sql.startsWith('*/', pos)) { depth--; pos += 2; }
        else pos++;
      }
      if (depth) throw Error('unterminated comment');
    } else if (part.startsWith('$')) {
      const end = sql.indexOf(part, pos);
      if (end < 0) throw Error('unterminated dollar quote');
      pos = end + part.length;
      tokens.push('?');
    } else if (part === ';') {
      if (tokens.length) result.push(tokens.splice(0));
    } else if (part.startsWith("'")) {
      tokens.push('?');
    } else {
      const word = part.startsWith('"') ? part : part.toLowerCase();
      if (/^(grant|revoke|drop|update|delete|insert|function|policy|truncate|merge|call|do|copy|execute|backfill)$/.test(word)) {
        return word.toUpperCase();
      }
      tokens.push(word);
    }
  }
  if (tokens.length) result.push(tokens);
  return result;
}

const privateData = /name|national_id|id_number|bank_account|account_number|birthday|birth_date|dob|address|phone|email|line_|passport|outbox|deliveries|notification|handoff/i;
const moneyRule = /(?:^|[_"])(?:rent|payment|bill|tax|fee|interest|commission|payout|amount|price|balance|prorat|discount|rounding|calculation|formula|rate)/i;
const identifier = /^(?:[a-z_]\w*|"[a-z_0-9]+")$/i;
const simpleType = /^(?:uuid|text|bool(?:ean)?|bigint|smallint|int(?:eger|2|4|8)?|(?:big|small)?serial|date|timestamptz|jsonb?|bytea|real|interval)$/;

// Parse a deliberately small subset. A recognized prefix never suffices:
// consume the whole statement, including all comma-separated ALTER actions.
function additiveStatement(tokens, tables, enabled) {
  let i = 0;
  function take(word) {
    if (tokens[i] !== word) return false;
    i++;
    return true;
  }
  const need = word => { if (!take(word)) throw Error('unexpected token'); };
  function id() {
    const value = tokens[i++];
    if (!identifier.test(value ?? '')) throw Error('expected identifier');
    return value.replaceAll('"', '');
  }
  const name = () => { const first = id(); return take('.') ? first + '.' + id() : first; };
  function ifNew() { if (take('if')) { need('not'); need('exists'); } }
  function columns(index = false) {
    need('(');
    do {
      id();
      if (index && !take('asc')) take('desc');
    } while (take(','));
    need(')');
  }
  function type() {
    const kind = tokens[i++];
    if (simpleType.test(kind)) return;
    if (kind === 'double') return need('precision');
    if (kind === 'time' || kind === 'timestamp') {
      if (take('with') || take('without')) { need('time'); need('zone'); }
      return;
    }
    if (kind === 'character') need('varying');
    else if (!['decimal', 'numeric', 'varchar'].includes(kind)) throw Error('unsupported column type');
    if (take('(')) {
      if (!/^\d+$/.test(tokens[i++])) throw Error('type length');
      if (['decimal', 'numeric'].includes(kind) && take(',') && !/^\d+$/.test(tokens[i++])) throw Error('scale');
      need(')');
    }
  }
  function column(added) {
    if (!added) {
      const named = take('constraint');
      if (named) id();
      if (take('primary')) { need('key'); columns(); return; }
      if (take('unique')) { columns(); return; }
      if (named) throw Error('unsupported table constraint');
    }
    id();
    if (added && /^(?:big|small)?serial$/.test(tokens[i])) throw Error('ADD COLUMN sequence');
    type();
    let nullable = true;
    let hasDefault = false;
    while (i < tokens.length && ![',', ')'].includes(tokens[i])) {
      if (take('not')) { need('null'); nullable = false; }
      else if (take('null')) continue;
      else if (added && ['unique', 'primary', 'references', 'constraint', 'generated', 'identity'].includes(tokens[i])) {
        throw Error('ADD COLUMN constraint or identity');
      } else if (take('unique')) continue;
      else if (take('primary')) { need('key'); nullable = false; }
      else if (take('references')) { name(); if (tokens[i] === '(') columns(); }
      else if (take('default')) {
        if (hasDefault) throw Error('duplicate default');
        if (!/^(?:\?|true|false|-?\d+(?:\.\d+)?)$/.test(tokens[i++])) throw Error('nonconstant DEFAULT');
        hasDefault = true;
      } else throw Error('column constraint');
    }
    if (added && !nullable && !hasDefault) throw Error('NOT NULL without default');
  }

  if (take('create')) {
    if (take('table')) {
      ifNew();
      const table = name();
      if (table.includes('.') && !/^(?:app|public)\./.test(table)) throw Error('CREATE TABLE outside public/app');
      if (tables.has(table)) throw Error('duplicate table');
      tables.add(table);
      need('(');
      do { column(false); } while (take(','));
      need(')');
    } else {
      take('unique');
      need('index');
      if (take('concurrently')) throw Error('CREATE INDEX CONCURRENTLY');
      ifNew();
      if (tokens[i] !== 'on') id();
      need('on'); name();
      if (take('using')) need('btree');
      columns(true);
    }
  } else if (take('alter')) {
    need('table');
    const table = name();
    if (take('enable')) {
      need('row'); need('level'); need('security');
      if (!tables.has(table)) throw Error('RLS on existing or different table');
      enabled.add(table);
    } else {
      do { need('add'); need('column'); ifNew(); column(true); } while (take(','));
    }
  } else {
    need('comment'); need('on');
    if (take('column')) { id(); need('.'); name(); }
    else { if (!take('index')) need('table'); name(); }
    need('is'); if (!take('null')) need('?');
  }
  if (i !== tokens.length) throw Error('trailing SQL');
}

export function migrationRisk(sql) {
  try {
    const list = statements(sql);
    if (typeof list === 'string') return 'restricted SQL (' + list + ')';
    if (list[0]?.join(' ') === 'begin' && list.at(-1).join(' ') === 'commit') {
      list.shift();
      list.pop();
    }
    if (!list.length) return 'empty migration';
    const tables = new Set(), enabled = new Set();
    for (const tokens of list) {
      if (tokens.some(t => privateData.test(t))) return 'personal or outbound data indicator';
      if (tokens.some(t => moneyRule.test(t))) return 'possible money calculation';
      additiveStatement(tokens, tables, enabled);
    }
    return tables.size === enabled.size ? null : 'new table missing ENABLE ROW LEVEL SECURITY';
  } catch (err) {
    return 'unrecognized or non-additive SQL (' + err.message + ')';
  }
}

function sensitivePath(file) {
  if (file.startsWith(MIGRATIONS)) return 'migration';
  if (/^\.github\/(?:workflows|actions)\//.test(file)) return 'CI security';
  if (file === 'supabase/config.toml') return 'Supabase config';
  if (file.startsWith('supabase/functions/')) return 'Supabase function security';
  if (file === 'ops/flags.yaml') return 'feature flags';
  if (/(?:^|\/)wrangler(?:\.[\w-]+)?\.jsonc$/i.test(file)) return 'Worker config/secrets';
  if (/(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/.test(file)) return 'dependencies';
  if (/(?:^|[./_-])secrets?|(?:^|\/)\.env(?:\.|$)/i.test(file)) return 'secrets';
  if (/auth|middleware|session|polic(?:y|ies)|permissions?|(?:^|[./_-])(?:perms?|roles?|rls|access|login|password|totp|otp)(?:[./_-]|$)/i.test(file)) return 'auth/permissions';
  if (/outbound|outbox|send(?:er)?|deliver(?:y|ies)|notification|(?:^|[./_-])(?:line|sms|e?mail|mailer|twilio|push(?:es)?)(?:[./_-]|$)/i.test(file)) return 'outbound';
  return null;
}

// Script-only edits and key reordering leave the dependency graph untouched.
function dependencies(bytes) {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('invalid package manifest');
  const keys = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
    'peerDependenciesMeta', 'bundledDependencies', 'bundleDependencies', 'overrides', 'resolutions',
    'workspaces', 'packageManager', 'pnpm'];
  return Object.fromEntries(keys.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
}

function gitReader(cwd) {
  function git(...args) {
    const r = spawnSync('git', ['--no-replace-objects', ...args], {
      cwd, maxBuffer: 32 * 1024 * 1024, timeout: 30_000,
      env: { PATH: process.env.PATH, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
    });
    if (r.status === 1 && ['merge-tree', 'merge-base'].includes(args[0])) return null;
    if (r.status !== 0 || r.error) throw Error('git ' + args[0] + ' failed');
    return r.stdout;
  }
  const read = (...args) => new TextDecoder('utf-8', { fatal: true }).decode(git(...args));
  function changes(from, to) {
    const fields = read('diff', '--raw', '--no-renames', '--no-ext-diff', '--no-abbrev', '-z', from, to, '--').split('\0');
    const changes = [];
    for (let i = 0; i < fields.length - 1; i += 2) {
      const [oldMode, mode, old, oid, status] = fields[i].split(' ');
      changes.push({ file: fields[i + 1], oldMode, mode, old, oid, status });
    }
    return changes;
  }
  return {
    read, changes,
    blob: oid => git('cat-file', 'blob', oid),
    ancestor: (a, b) => git('merge-base', '--is-ancestor', a, b) !== null,
    base(a, b) {
      const base = read('merge-base', '--all', a, b).trim();
      if (!SHA.test(base)) throw Error('missing or ambiguous merge base');
      return base;
    },
    merge: (a, b) => git('merge-tree', '--write-tree', a, b)?.toString().trim(),
  };
}

const stamp = path => /^supabase\/migrations\/(\d{14})_[^/]+\.sql$/.exec(path)?.[1];

function classify(repo, main, changes) {
  const risks = [], issues = [], hashes = [];
  const migrations = changes.filter(c => c.file.startsWith(MIGRATIONS));
  for (const { file, old, oid, status } of changes) {
    const risk = sensitivePath(file);
    if (!risk || risk === 'migration') continue;
    if (/(?:^|\/)package\.json$/.test(file) && status === 'M') {
      try {
        if (isDeepStrictEqual(dependencies(repo.blob(old)), dependencies(repo.blob(oid)))) continue;
      } catch { /* uncertain dependencies need GO */ }
    }
    risks.push(risk + ' ' + file);
  }
  let newest = '';
  if (migrations.length) {
    const existing = repo.read('ls-tree', '-r', '-z', '--name-only', main, '--', MIGRATIONS).split('\0').filter(Boolean);
    newest = existing.map(stamp).filter(Boolean).sort().at(-1) ?? '';
    if (existing.some(file => !stamp(file))) issues.push('unrecognized migration filename on main');
    const seen = new Set();
    for (const { file, oid, mode, status } of migrations) {
      if (status !== 'A' || existing.includes(file)) {
        issues.push('existing migration changed ' + file);
        risks.push('migration history changed ' + file);
        if (status !== 'A') continue;
      }
      const prefix = stamp(file);
      if (!prefix) issues.push('invalid migration filename ' + file);
      else if (seen.has(prefix)) issues.push('duplicate timestamp ' + file);
      else if (prefix <= newest) issues.push('timestamp not newer than main ' + file);
      if (prefix) seen.add(prefix);
      if (!mode.startsWith('100')) {
        issues.push('non-file migration ' + file);
        risks.push('unreadable migration ' + file);
        continue;
      }
      const bytes = repo.blob(oid);
      hashes.push({ file, sha256: createHash('sha256').update(bytes).digest('hex') });
      const risk = !prefix ? 'unrecognized migration path' : migrationRisk(bytes.toString('utf8'));
      if (risk) risks.push(risk + ' in ' + file);
    }
  }
  const tier = risks.length ? 'Ron GO' : migrations.length ? TIER2 : 'routine';
  const tierCheck = row('Tier', tier === TIER2 ? 'WARN' : 'PASS',
    risks.length ? tier + ' — ' + risks.slice(0, 3).join(', ') : tier);
  const filenames = row('Migrations', !migrations.length ? 'N-A' : issues.length ? 'FAIL' : 'PASS',
    !migrations.length ? 'no migration changes' :
      (issues.length ? issues.join(', ') : hashes.length + ' addition(s), history intact') + ' / newest on main ' + (newest || 'none'));
  return { tier, tierCheck, filenames, hashes };
}

function mergeCheck(repo, main, head) {
  const tree = repo.merge(main, head);
  if (!tree) return row('Merge tree', 'FAIL', 'merge-tree reports conflicts');
  const current = repo.read('rev-parse', head + '^{tree}').trim();
  if (repo.ancestor(main, head)) return row('Merge tree', tree === current ? 'PASS' : 'FAIL',
    'main included, merge ' + tree + ' / head ' + current);
  const delta = repo.changes(head, tree);
  return row('Merge tree', 'WARN', 'head behind main, merge ' + tree + ' changes ' + delta.length +
    ' path(s) ' + delta.slice(0, 5).map(c => c.file).join(', '));
}

const goRef = /^GO-REF:[ \t]+(hub#[1-9]\d*)$/i;

function ownerDirective(comments, ownerId) {
  if (!Number.isSafeInteger(ownerId)) return {};
  // Creation order, newest directive wins. The account may also be used by agents.
  const latest = comments.findLast(c => c.user?.id === ownerId && /^GO-SHA:/i.test(c.body?.trim()));
  if (!latest) return {};
  const [line, ...rest] = latest.body.trim().split(/\r?\n/);
  if (/^GO-SHA:[ \t]+revoked$/i.test(line)) return { error: 'GO-SHA revoked' };
  const sha = /^GO-SHA:[ \t]+([a-f0-9]{40})$/i.exec(line)?.[1].toLowerCase();
  if (!sha || rest.some(s => !goRef.test(s.trim()))) return { error: 'malformed owner-account GO-SHA directive' };
  return { sha };
}

export function ownerGo(comments, ownerId) {
  return ownerDirective(comments, ownerId).sha ?? null;
}

function hubReferences({ body, authorId, comments, ownerId }) {
  if (!Number.isSafeInteger(ownerId) || ownerId < 1) return '';
  const refs = new Set();
  const texts = (comments ?? []).filter(c => c.user?.id === ownerId).map(c => c.body);
  if (authorId === ownerId) texts.unshift(body);
  for (const text of texts) {
    for (const line of proseLines(stripHtmlComments(text ?? ''))) {
      const ref = goRef.exec(line.trim())?.[1];
      if (ref) refs.add(ref.toLowerCase());
    }
  }
  return [...refs].map(ref => 'GO-REF: ' + ref).join(', ');
}

// Compare actual path/mode/blob deltas. For unrelated main edits within a
// touched file, also allow a clean replay with identical added/removed lines.
function unchangedDelta(repo, go, head, oldBase, base, original, changes) {
  const relevant = change => change.file !== INVENTORY;
  const before = original.filter(relevant);
  const after = changes.filter(relevant);
  if (JSON.stringify(before) === JSON.stringify(after)) return true;
  const expected = repo.merge(base, go);
  if (!expected || repo.changes(expected, head).some(relevant)) return false;
  function patch(a, b) {
    return repo.read('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--binary', '-U0',
      a, b, '--', '.', ':(exclude)' + INVENTORY)
      .replace(/^(?:index [0-9a-f]+\.\.[0-9a-f]+.*|@@ .*@@.*)$/gm, '');
  }
  return patch(oldBase, go) === patch(base, head);
}

function prChanges(repo, { main, head }, go, base, changes) {
  const fail = why => row('PR changes since GO', 'FAIL', why);
  if (!SHA.test(go) || !repo.ancestor(go, head)) return fail('GO is not an ancestor of head');
  let count = 0;
  if (head !== go) {
    // A topic merged *into* main is not necessarily a former main tip.
    const history = new Set(repo.read('rev-list', '--first-parent', main).trim().split('\n'));
    const chain = repo.read('log', '--first-parent', '--format=%H %P', go + '..' + head).trim().split('\n');
    let cursor = head;
    for (const line of chain) {
      const [commit, first, second, extra] = line.split(' ');
      if (cursor !== commit || !second || extra || !history.has(second)) {
        return fail('non-merge or non-main second parent at ' + commit);
      }
      cursor = first;
      count++;
    }
    if (cursor !== go) return fail('GO is outside the first-parent chain');
    const oldBase = repo.base(main, go);
    const original = repo.changes(oldBase, go);
    const sensitivePaths = new Set(original.map(c => c.file).filter(sensitivePath));
    const sensitive = repo.changes(go, head).find(c => sensitivePaths.has(c.file));
    if (sensitive) return fail('sensitive bytes or mode changed in ' + sensitive.file);
    if (!unchangedDelta(repo, go, head, oldBase, base, original, changes)) return fail('PR diff changed');
  }
  return row('PR changes since GO', 'PASS', count + ' main merge(s), unchanged PR diff and sensitive files');
}

function goChecks(repo, ctx, tier, base, changes, ci, merge) {
  const refs = hubReferences(ctx);
  const binding = (status, reason) => row('GO-SHA binding', status, refs ? reason + ' · ' + refs : reason);
  if (tier !== 'Ron GO') return [binding('N-A', 'Ron GO not indicated by tier')];
  if (!ctx.comments) return [binding('WARN', 'owner comments unavailable')];
  const { sha, error } = ownerDirective(ctx.comments, ctx.ownerId);
  if (error) return [binding('FAIL', error)];
  if (!sha) return [refs ? binding('WARN', 'CoS must verify SHA and provenance against the cited hub GO record')
    : binding('FAIL', 'missing owner-account GO-SHA directive')];
  let history;
  try { history = prChanges(repo, ctx, sha, base, changes); }
  catch { return [binding('WARN', 'cannot verify GO history for ' + sha)]; }
  if (history.status === 'FAIL') return [binding('FAIL', sha + ' — ' + history.evidence), history];
  const status = ci.status === 'FAIL' || merge.status === 'FAIL' ? 'FAIL' : 'WARN';
  return [binding(status, sha + ' — SHA matches an owner-account directive; provenance (Ron vs agent) must be confirmed ' +
    'by the CoS against the hub GO record. CI ' + ci.status + ', merge tree ' + merge.status), history];
}

export function bodyChecks(body, title) {
  const clean = stripHtmlComments(body);
  const spec = proseLines(clean).some(line => SPEC_CHANGE_RE.test(line));
  const section = verificationSection(clean);
  const prompted = section.blocks.some(block => {
    const start = block.findIndex(line => line.trimStart().startsWith('$ ') && blockEvidence([line]).commands.length);
    return start >= 0 && blockEvidence(block.slice(start)).ok;
  });
  const fix = isBugFix(clean, title).length > 0;
  const verified = checkVerification(body, title).pass;
  return [
    row('Spec-Change', spec ? 'PASS' : 'FAIL', spec ? 'visible line present' : 'missing Spec-Change line in prose'),
    row('Verification', verified && prompted ? 'PASS' : 'FAIL',
      !prompted ? 'need fenced $ command and output under ## Verification' :
        !verified ? 'R4 evidence invalid' + (fix ? ' (check Red-On-Base and final RED-ON-BASE summary)' : '') :
          'fenced $ command and output' + (fix ? ', fix proof passes R4' : '')),
  ];
}

// Attempt numbers restart at 1 for each new run. Neither API page order nor
// the check's database ID identifies the latest attempt.
function latestRuns(runs) {
  const latest = new Map();
  for (const run of runs) {
    const prior = latest.get(run.path);
    if (!prior || BigInt(run.id) > BigInt(prior.id) ||
        (String(run.id) === String(prior.id) && (run.run_attempt ?? 1) > (prior.run_attempt ?? 1))) {
      latest.set(run.path, run);
    }
  }
  return latest;
}

const failedState = state => /^(FAILURE|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED|STARTUP_FAILURE|STALE)$/.test(state);

// The rollup identifies requirements. Only jobs joined to Actions metadata
// from this repository can satisfy them.
export function ciCheck(head, ci, changed = new Set()) {
  if (ci?.oid !== head || !Array.isArray(ci.nodes)) {
    return { check: row('CI', 'WARN', 'exact-head check data unavailable'), runIds: [] };
  }
  const required = new Set([MAC, ...(ci.required ?? [])]);
  const jobs = new Map();
  const excluded = [...CI_WORKFLOWS].filter(path => changed.has(path));
  const trusted = path => CI_WORKFLOWS.has(path) && !changed.has(path);
  const runs = (ci.runs ?? []).filter(run => run.head_sha === head && trusted(run.path));
  const candidates = [];
  for (const node of ci.nodes) {
    if (node.headSha && node.headSha !== head) continue;
    if (node.isRequired) required.add(node.name ?? node.context);
    const { name, workflowPath: path } = node;
    const app = node.checkSuite?.app?.slug;
    if (!name || app !== 'github-actions' || !trusted(path)) continue;
    if (name === MAC && path !== MAC_WORKFLOW) continue;
    candidates.push({ path, name, app, id: String(node.runId), run_attempt: node.runAttempt ?? node.run_attempt ?? 1,
      job: node.databaseId, state: node.conclusion ?? node.status ?? 'UNKNOWN', steps: node.steps });
  }
  // Include successes even for optional jobs, so they can supersede failures.
  const latest = latestRuns([...runs, ...candidates]);
  const current = item => String(latest.get(item.path).id) === String(item.id) &&
    (latest.get(item.path).run_attempt ?? 1) === (item.run_attempt ?? 1);
  const notes = [];
  for (const item of candidates) {
    const { path, name, app, id: run, run_attempt: attempt, state, job } = item;
    if (!current(item)) {
      if (failedState(state)) {
        const step = item.steps?.find(s => s.conclusion === 'timed_out' || s.conclusion === 'failure');
        const detail = step ? ': ' + (step.conclusion === 'timed_out' ? 'step-timeout ' : '') + step.name : '';
        notes.push(path + ' / ' + name + ' run ' + run + ' attempt ' + attempt + ' failed' + detail);
      }
      continue;
    }
    if (!required.has(name) && state !== 'FAILURE') continue;
    const key = [path, name, app].join('\0');
    const prior = jobs.get(key);
    if (prior && (failedState(prior.state) || (!failedState(state) && job < prior.job))) continue;
    jobs.set(key, { path, name, state, run, job, attempt });
  }
  const rows = [...jobs.values()];
  // Workflow metadata can arrive before a job is created, or a workflow
  // can fail without ever scheduling a job.
  for (const run of runs) {
    const id = String(run.id);
    if (!current(run)) {
      const attempt = run.run_attempt ?? 1;
      if (run.conclusion === 'failure' && !candidates.some(c => c.id === id && c.run_attempt === attempt && failedState(c.state))) {
        notes.push(run.path + ' / workflow run ' + id + ' attempt ' + attempt + ' failed');
      }
      continue;
    }
    if (run.conclusion === 'failure' && !rows.some(r => r.run === id && r.state === 'FAILURE')) {
      rows.push({ path: run.path, name: 'workflow', state: 'FAILURE', run: id });
    } else if (!run.conclusion && run.path === MAC_WORKFLOW && !rows.some(r => r.run === id && r.state !== 'SUCCESS')) {
      rows.push({ path: run.path, name: 'workflow', state: 'PENDING', run: id });
    }
  }
  for (const name of required) {
    if (!rows.some(r => r.name === name)) rows.push({ name, state: 'MISSING' });
  }
  const failed = rows.some(r => failedState(r.state));
  const partial = ci.partial || runs.some(run => current(run) && run.partialAttempts);
  const green = !partial && rows.every(r => r.state === 'SUCCESS');
  const evidence = rows.map(r => (r.path ? r.path + ' / ' : '') + r.name + ' ' + r.state +
    (r.run ? ' run ' + r.run : '') + (r.attempt ? ' attempt ' + r.attempt : ''));
  evidence.push(...notes);
  for (const path of excluded) evidence.push('ignored PR-modified workflow ' + path);
  if (partial) evidence.push('incomplete GitHub requirements or check data');
  return {
    check: row('CI', failed ? 'FAIL' : green ? 'PASS' : 'WARN', evidence.join(', ')),
    runIds: [...new Set(rows.map(r => r.run).filter(Boolean))],
  };
}

export function report(ctx, cwd = '.') {
  const { number, head, main, title, body, ci } = ctx;
  if (!SHA.test(head) || !SHA.test(main) || !Number.isSafeInteger(number)) throw Error('invalid PR context');
  const repo = gitReader(cwd);
  const base = repo.base(main, head);
  const changes = repo.changes(base, head);
  const { tier, tierCheck, filenames, hashes } = classify(repo, main, changes);
  const { check, runIds } = ciCheck(head, ci, new Set(changes.map(c => c.file)));
  let merge;
  try { merge = mergeCheck(repo, main, head); }
  catch { merge = row('Merge tree', 'WARN', 'merge simulation unavailable'); }
  const go = goChecks(repo, ctx, tier, base, changes, check, merge);
  return { number, head, main, tier, hashes, runIds,
    checks: [tierCheck, ...go, filenames, merge, ...bodyChecks(body ?? '', title), check] };
}

// Only emit selected fields. Escape paths and context names as single-line
// Markdown code, including pipe delimiters, controls and bidirectional markers.
const code = value => '\x60' + String(value).replace(/[\p{C}\p{Zl}\p{Zp}\x60|]/gu, c =>
  '\\u' + c.codePointAt(0).toString(16).padStart(4, '0')) + '\x60';

export function receipt({ number, head, main, tier, checks, hashes, runIds }) {
  return [
    '## condola/merge-check · PR #' + number + ' (report only)', '',
    'Head ' + code(head) + ' · main ' + code(main), '',
    '**Tier** ' + code(tier), '',
    '| Check | Result | Evidence |', '| --- | --- | --- |',
    ...checks.map(r => '| ' + r.name + ' | ' + r.status + ' | ' + code(r.evidence) + ' |'),
    '', '**CI run IDs** ' + (runIds.map(code).join(', ') || 'none observed'), '',
    '**Added migrations · SHA-256**', '',
    ...(hashes.length ? hashes.map(h => '- ' + code(h.sha256) + ' ' + code(h.file)) : ['N-A']),
    '', 'Snapshot only. Confirm SHAs, independent review and any DB evidence before merge.', '',
  ].join('\n');
}

// Thin GitHub adapter. Only static endpoints, validated SHAs and numeric IDs.
// Never send a token to a URL obtained from PR metadata, or log API payloads.
const query = `query($owner:String!, $repo:String!, $number:Int!, $sha:GitObjectID!, $cursor:String) {
  repository(owner:$owner, name:$repo) {
    ref(qualifiedName:"refs/heads/main") {
      branchProtectionRule { requiresStatusChecks requiredStatusCheckContexts }
    }
    object(oid:$sha) { ... on Commit {
      oid
      statusCheckRollup { contexts(first:100, after:$cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on CheckRun { name isRequired(pullRequestNumber:$number) }
          ... on StatusContext { context isRequired(pullRequestNumber:$number) }
        }
      } }
    } }
  }
}`;

export async function githubContext({ repository, number, ownerId, token, expectedHead, cwd = '.' }, request = fetch) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isSafeInteger(number) || number < 1 || !token) {
    throw Error('invalid GitHub context');
  }
  const [owner, repo] = repository.split('/');
  const main = gitReader(cwd).read('rev-parse', '--verify', 'refs/remotes/origin/main^{commit}').trim();
  async function api(path, variables) {
    const response = await request('https://api.github.com' + path, {
      headers: { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(15_000),
      ...(variables ? { method: 'POST', body: JSON.stringify({ query, variables }) } : {}),
    });
    if (!response.ok) throw Error('GitHub read failed');
    return response.json();
  }
  const path = '/repos/' + repository;
  const pr = await api(path + '/pulls/' + number);
  if (pr.state !== 'open' || pr.base.ref !== 'main' || !SHA.test(pr.head.sha) || (expectedHead && expectedHead !== pr.head.sha)) {
    throw Error('stale or inapplicable PR');
  }
  const head = pr.head.sha;
  async function comments() {
    const result = [];
    for (let page = 1; page <= 50; page++) {
      const batch = await api(path + '/issues/' + number + '/comments?per_page=100&page=' + page);
      result.push(...batch);
      if (batch.length < 100) return result;
    }
    throw Error('incomplete comments');
  }
  async function requirements() {
    const required = new Set([MAC]);
    let partial = false;
    let cursor = null;
    for (let page = 1; page <= 50; page++) {
      const { data, errors } = await api('/graphql', { owner, repo, number, sha: head, cursor });
      // Some repos hide branch rules from the read-only token. Keep any
      // observed runs but do not infer a complete green set on partial data.
      if (errors?.length) partial = true;
      const { object, ref } = data.repository;
      if (object.oid !== head) throw Error('wrong commit');
      const contexts = object.statusCheckRollup?.contexts;
      for (const node of contexts?.nodes ?? []) {
        if (node?.isRequired) required.add(node.name ?? node.context);
      }
      if (!contexts?.pageInfo.hasNextPage) {
        const rule = ref?.branchProtectionRule;
        if (rule?.requiresStatusChecks) for (const name of rule.requiredStatusCheckContexts) required.add(name);
        return { required: [...required], partial };
      }
      cursor = contexts.pageInfo.endCursor;
    }
    throw Error('incomplete checks');
  }
  // Commit rollups can hide earlier attempts. Query all checks and join by
  // suite ID, never by job display name, target URL or user-supplied text.
  async function list(endpoint, key) {
    const items = [];
    try {
      for (let page = 1; page <= 50; page++) {
        const response = await api(path + endpoint + '&per_page=100&page=' + page);
        const batch = response[key];
        items.push(...batch);
        if (batch.length < 100) return { items, partial: items.length !== response.total_count };
      }
    } catch { /* keep observed failures even if a later page was denied */ }
    return { items, partial: true };
  }
  const [messages, rules, workflows, checks] = await Promise.all([
    comments().catch(() => null),
    requirements().catch(() => ({ required: [], partial: true })),
    list('/actions/runs?head_sha=' + head, 'workflow_runs'),
    list('/commits/' + head + '/check-runs?filter=all', 'check_runs'),
  ]);
  const runs = workflows.items.filter(run => run.head_sha === head &&
    Number.isSafeInteger(run.id) && Number.isSafeInteger(run.check_suite_id)).map(run => ({ ...run }));
  const suites = new Map(runs.map(run => [run.check_suite_id, run]));
  // Commit check runs share a suite across retries. The Actions jobs endpoint
  // supplies each job's actual attempt and failed step, without reading logs.
  const retries = new Map();
  for (const run of runs) {
    if (!CI_WORKFLOWS.has(run.path) || !(run.run_attempt > 1) || retries.has(run.id)) continue;
    const jobs = await list('/actions/runs/' + run.id + '/jobs?filter=all', 'jobs');
    run.partialAttempts = jobs.partial;
    retries.set(run.id, new Map(jobs.items
      .filter(job => job.head_sha === head && job.run_id === run.id && Number.isSafeInteger(job.run_attempt))
      .map(job => [job.id, job])));
  }
  const nodes = [];
  for (const job of checks.items) {
    const run = suites.get(job.check_suite?.id);
    if (!run || job.head_sha !== head) continue;
    const retry = retries.get(run.id)?.get(job.id);
    if (retries.has(run.id) && !retry) {
      run.partialAttempts = true;
      continue;
    }
    nodes.push({
      name: job.name, headSha: job.head_sha, workflowPath: run.path, checkSuite: { app: job.app },
      runId: String(run.id), databaseId: job.id, runAttempt: retry?.run_attempt ?? 1, steps: retry?.steps,
      status: job.status?.toUpperCase(), conclusion: job.conclusion?.toUpperCase(),
    });
  }
  const ci = { oid: head, nodes, runs, required: rules.required, partial: rules.partial || workflows.partial || checks.partial };
  return { number, ownerId, authorId: pr.user?.id, head, main, body: pr.body, title: pr.title, comments: messages, ci };
}

async function cli([mode, input, output]) {
  let md;
  if (mode === '--github') {
    output = input;
    const number = Number(process.env.PR_NUMBER);
    let head = process.env.MERGE_CHECK_HEAD;
    try {
      const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      head ??= event.pull_request?.head.sha ?? event.workflow_run?.head_sha;
      const ctx = await githubContext({
        repository: process.env.GITHUB_REPOSITORY, number, expectedHead: head,
        ownerId: event.repository.owner.id, token: process.env.GITHUB_TOKEN,
      });
      head = ctx.head;
      md = receipt(report(ctx));
    } catch {
      md = '## condola/merge-check · PR #' + (Number.isSafeInteger(number) ? number : 'unknown') + ' (report only)\n\n' +
        'Head ' + (SHA.test(head) ? code(head) : 'unavailable') + '\n\n' +
        '**WARN** Report unavailable. Check current PR head, fetched refs and read permissions.\n';
    }
  } else if (mode === '--fixture' && input) {
    md = receipt(report(JSON.parse(readFileSync(input, 'utf8'))));
  } else {
    throw Error('invalid usage');
  }
  if (output) writeFileSync(output, md);
  else process.stdout.write(md);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(process.argv.slice(2)).catch(() => {
    process.stderr.write('Merge report unavailable. Check PR context, refs and read permissions.\n');
    if (process.argv[2] !== '--github') process.exitCode = 1;
  });
}
