// person-lock.ts: every place that starts or ends a session, or opens a second step, is known and takes the person first.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { connectionLost, HOLD_LIMIT, markOf, SignInAgain, tryAgain } from "./person-lock";

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? files(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]);
const WRITES = /\b(INSERT\s+INTO|MERGE\s+INTO|COPY|UPDATE(?:\s+ONLY)?|DELETE\s+FROM)\s+(?:"?public"?\s*\.\s*)?"?(auth_sessions|auth_challenges)\b"?/gi;
const START = /^(?:export )?(?:(?:async )?function (\w+)|const (\w+) =)|^CREATE (?:OR REPLACE )?FUNCTION ([\w.]+)/gm;

/** "file#function: what it does", with the text of that function up to the statement. */
function writes(file: string) {
  const source = readFileSync(file, "utf8"), starts = [...source.matchAll(START)];
  return [...source.matchAll(WRITES)].map(hit => {
    const start = starts.filter(one => one.index < hit.index).at(-1), verb = hit[1].toUpperCase().split(/\s/)[0], table = hit[2].toLowerCase();
    const what = verb === "UPDATE" ? "ends" : verb === "DELETE" ? "drops" : "makes";
    return { place: `${file.replace(/^src\/server\/|^supabase\/migrations\/\d+_/, "")}#${start?.[1] ?? start?.[2] ?? start?.[3]}: ${what} ${table}`,
      before: source.slice(start?.index ?? 0, hit.index) };
  });
}
const FIRST = /\blockPersonOn\(/;
/** Every place, with how the person's row is held there. FIRST: in the same function, before the statement. */
const PLACES: Record<string, RegExp | string> = {
  // Ways to a session.
  "auth.ts#createSessionOn: makes auth_sessions": FIRST,
  "b041-account-context.ts#switchOn: makes auth_sessions": FIRST,
  "auth.ts#openChallengeOn: makes auth_challenges": "called by openChallenge only, inside signInTx",
  "auth.ts#beginMfa: makes auth_challenges": FIRST,
  // Endings.
  "person-lock.ts#endSessionsOn: ends auth_sessions": FIRST,
  "auth.ts#revokeSession: ends auth_sessions": FIRST,
  "auth.ts#endSessionOf: ends auth_sessions": FIRST,
  "b041-account-context.ts#switchOn: ends auth_sessions": FIRST,
  "line/login-link.ts#lineSessionOn: ends auth_sessions": FIRST,
  "line/login-link.ts#revokeLineIdentity: ends auth_sessions": FIRST,
  "b017_custom_role_governance.sql#public.b017_change_member: ends auth_sessions": "b017-custom-role-governance.ts#changeCustomRoleMember",
  "b020_tenant_account.sql#app.b020_revoke_session: ends auth_sessions": "tenant-account.ts#revokeTenantSession",
  "unit_line_invite.sql#app.unit_line_remove: ends auth_sessions": "unit-line-invite.ts#removeBinding",
  "b041_sa2_member_status_cleanup.sql#app.b041_member_status_cleanup: ends auth_sessions": "takes the person's row itself; the callers above hold it already",
  "ven33_vendor_line_connect.sql#app.ven33_cancel: ends auth_sessions": "takes the person's row itself, before the company and the sessions; see below",
  // What waits for a code. Both helpers run under the lock of their caller.
  "person-lock.ts#dropStepsOn: drops auth_challenges": "with the lock of the caller",
  "person-lock.ts#dropSetUpsOn: drops auth_challenges": "with the lock of the caller",
  "auth.ts#completeSecondFactor: drops auth_challenges": FIRST,
  "auth.ts#confirmMfa: drops auth_challenges": FIRST,
  // Only when the device was last used.
  "session.ts#readSessionOn: ends auth_sessions": "last use of one device",
};

test("every place that writes sessions or second steps is listed and takes the person's row first", () => {
  const sources = [...files("src").filter(file => /\.tsx?$/.test(file) && !/\.test\.|fixture|test-auth-session/.test(file)),
    ...files("supabase/migrations").filter(file => file.endsWith(".sql"))];
  const found = sources.flatMap(writes);
  assert.deepEqual([...new Set(found.map(one => one.place))].sort(), Object.keys(PLACES).sort(),
    "A new way to start or end a session takes the person's row first, see src/server/person-lock.ts. Then list it here.");
  for (const one of found) {
    const how = PLACES[one.place];
    if (how instanceof RegExp) assert.match(one.before, how, one.place);
  }
});

test("the database functions that end sessions are called with the person's row held", () => {
  for (const [file, name] of [["b017-custom-role-governance.ts", "changeCustomRoleMember"], ["tenant-account.ts", "revokeTenantSession"], ["unit-line-invite.ts", "removeBinding"]]) {
    const source = readFileSync(`src/server/${file}`, "utf8"), from = source.indexOf(`export async function ${name}(`);
    assert.ok(from > 0, name);
    assert.match(source.slice(from, source.indexOf("\n}\n", from)), /first: async \(?client\)? => \{[\s\S]*\blockPersonOn\(client, /, name);
  }
  // VEN-33: this one takes the person itself, after the LINE account and the contact, and before the company and any session.
  const cancel = readFileSync("supabase/migrations/20261231235815_ven33_vendor_line_connect.sql", "utf8").split("CREATE FUNCTION app.ven33_cancel(")[1];
  const order = ["app.lock_line_owner(", "FROM public.contacts WHERE", "FROM auth.users WHERE id = k.user_id FOR NO KEY UPDATE", "app.b135b_admit_admin(", "UPDATE public.auth_sessions"].map(step => cancel.indexOf(step));
  assert.ok(order[0] > 0 && order.every((at, i) => !i || at > order[i - 1]), String(order));
  // `first` runs right after BEGIN, before the role changes.
  assert.equal(readFileSync("src/server/db.ts", "utf8").match(/client\.query\((?:svcBeginStatement\(options\)|`BEGIN[^;]*)\);\n\s*await options\?\.first\?\.\(client\);/g)?.length, 2);
  const auth = readFileSync("src/server/auth.ts", "utf8");
  assert.equal(auth.match(/openChallengeOn\(/g)?.length, 2);
  assert.match(auth, /return signInTx\(userId, relied, \(client\) => openChallengeOn\(/);
});

/** Statements that lock the person's row so that a sign-in has to wait: FOR UPDATE, FOR NO KEY UPDATE and FOR SHARE. */
const locks = (text: string) => [...text.matchAll(/(?:\bFROM|\bJOIN|,)\s+auth\.users\b(?:\s+(?:AS\s+)?(\w+))?[^;`]*?\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|SHARE)\b(?:\s+OF\s+(\w+(?:\s*,\s*\w+)*))?/gi)]
  .filter(([, alias, of]) => !of || of.split(",").some(one => one.trim() === alias));

test("every statement that takes the person's row limits how long a silent connection keeps it", () => {
  assert.match(HOLD_LIMIT, /^set_config\('idle_in_transaction_session_timeout', '5s', true\) AS \w+$/, "for the transaction only");
  let found = 0;
  for (const file of files("src").filter(one => /\.tsx?$/.test(one) && !/\.test\.|fixture/.test(one))) {
    const source = readFileSync(file, "utf8");
    for (const hit of locks(source)) {
      found += 1;
      assert.match(source.slice(source.lastIndexOf("SELECT", hit.index), hit.index), /\$\{HOLD_LIMIT\}/, `${file}: ${hit[0]}`);
    }
    // The pooler gives the connection to somebody else, so it is never set for the connection.
    assert.doesNotMatch(source, /\bSET (?!LOCAL\b)(?:SESSION )?idle_in_transaction|'idle_in_transaction_session_timeout'[^)]*false\)/i, file);
  }
  // Spec-Change: MGT-159, the confirmation of a sign-up (settlePasswordOn) takes the row with the limit.
  assert.equal(found, 8);
});

/** An UPDATE of the row without the limit, and why it needs none. The pattern stands in the same function, before the UPDATE. */
const UPDATES: Record<string, { before: RegExp; why: string }> = {
  "auth.ts#setUserPassword": { before: /await query\(\s*`$/, why: "one statement, no transaction" },
  "auth.ts#continueSignIn": { before: /await query\(\s*`$/, why: "one statement, no transaction" },
  "auth.ts#provisionAcceptedLogin": { before: /SELECT app\.provision_portal_user\(/, why: "a new row of this transaction; nobody else can wait for it" },
  "auth.ts#acceptPortalInvite": { before: /\$\{HOLD_LIMIT\}\s+FROM auth\.users WHERE id = \$1 FOR UPDATE`/, why: "the row is held with the limit" },
  "line/login-link.ts#acceptLineLink": { before: /\$\{HOLD_LIMIT\} FROM auth\.users [^`]*FOR UPDATE`/, why: "the row is held with the limit" },
  "portal-invite.ts#replaceWizardEmail": { before: /./, why: "called by correctWizardLoginOn only, see below" },
  "consent.ts#CONSENT_WRITE_SQL": { before: /./, why: "one statement, or finishInviteLinkOn, see below" },
};
/** Database functions that take the person's row. FOR KEY SHARE isn't meant: a sign-in doesn't wait for it. */
const FUNCTIONS: Record<string, string> = {
  "app.b101_match": "limit", "app.b101_review": "limit",
  "app.b041_lock_principal": "called by the two triggers below only",
  "app.b041_member_status_cleanup": "trigger: whoever ends a membership holds the row with the limit, see above",
  "app.b041_staff_binding_guard": "trigger on app.staff_line_bindings: the app doesn't write that table",
  "app.b005_unit_qr_complete": "limit", "app.b028_claim_scheduled": "limit", "app.ven33_cancel": "limit",
};
const appFiles = () => files("src").filter(one => /\.tsx?$/.test(one) && !/\.test\.|fixture|\/seed\.ts$/.test(one));

test("an UPDATE of the person's row has the limit too, or needs none", () => {
  const without = new Set<string>();
  let limited = 0;
  for (const file of appFiles()) {
    const source = readFileSync(file, "utf8"), starts = [...source.matchAll(START)];
    for (const hit of source.matchAll(/\b(?:UPDATE(?:\s+ONLY)?|MERGE\s+INTO|DELETE\s+FROM)\s+"?auth"?\s*\.\s*"?users\b[^;`]*/gi)) {
      if (hit[0].includes("${HOLD_LIMIT}")) { limited += 1; continue; }
      const start = starts.filter(one => one.index < hit.index).at(-1), place = `${file.replace(/^src\/server\//, "")}#${start?.[1] ?? start?.[2]}`;
      without.add(place);
      assert.ok(UPDATES[place], `${place}: add HOLD_LIMIT, see src/server/person-lock.ts`);
      assert.match(source.slice(start?.index ?? 0, hit.index), UPDATES[place].before, `${place}: ${UPDATES[place].why}`);
    }
  }
  // Spec-Change: MGT-159, as above.
  assert.equal(limited, 6);
  assert.deepEqual([...without].sort(), Object.keys(UPDATES).sort());
  const all = appFiles().map(file => readFileSync(file, "utf8")).join("\n");
  assert.equal(all.match(/\breplaceWizardEmail\(/g)?.length, 2);
  assert.match(all, /await pristineWizardUserOn\([^)]*\)\) \{[\s\S]{0,900}await replaceWizardEmail\(/);
  // With a client: where a person joins by LINE, after acceptLineLink or invite-email-code.ts has taken the row, and
  // where a person joins by Email with a code (saveProvedJoinOn), for an account that the same transaction has made or taken.
  // Spec-Change: VEN-33, where a vendor agrees after LINE. app.b101_match has made or taken the account, with the limit.
  assert.deepEqual([...all.matchAll(/\bwriteConsentSql\((\w+, \w+(?:, \w+)?)\)/g)].map(call => call[1]).sort(), ["id, row", "userId, record, c", "userId, record, c", "userId, record, client"]);
});

test("a database function that takes the person's row is called with the limit", () => {
  const latest = new Map<string, string>();
  for (const file of files("supabase/migrations").filter(one => one.endsWith(".sql")).sort()) {
    for (const [, name, , , body] of readFileSync(file, "utf8").matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([\w.]+)\s*\(([\s\S]*?)\bAS\s+(\$\w*\$)([\s\S]*?)\3/gi)) {
      latest.set(name.toLowerCase(), body.replace(/--.*$/gm, ""));
    }
  }
  const takes = (body: string) => /\b(UPDATE|DELETE\s+FROM)\s+auth\.users\b|\bapp\.b041_lock_principal\s*\(/i.test(body)
    || locks(body).length > 0;
  assert.deepEqual([...latest].filter(([, body]) => takes(body)).map(([name]) => name).sort(), Object.keys(FUNCTIONS).sort(),
    "A database function that takes the person's row is called with HOLD_LIMIT in the same statement. Then list it here.");
  let calls = 0;
  for (const file of appFiles()) {
    const source = readFileSync(file, "utf8");
    for (const [name, how] of Object.entries(FUNCTIONS)) {
      for (const hit of source.matchAll(new RegExp(`\\b${name.replace(".", "\\.")}\\(`, "g"))) {
        assert.equal(how, "limit", `${file}: ${name}`);
        calls += 1;
        assert.match(source.slice(source.lastIndexOf("SELECT", hit.index), hit.index), /^SELECT \$\{HOLD_LIMIT\}, (?:\w+\.\* FROM )?$/, `${file}: ${name}`);
      }
    }
    assert.doesNotMatch(source, /\b(?:INSERT\s+INTO|UPDATE)\s+app\.staff_line_bindings\b/i, file);
  }
  // Spec-Change: VEN-33 matches a vendor in two more places and cancels in one.
  assert.equal(calls, 8);
});

test("LINE is asked before the LINE account and the person are taken", () => {
  const TAKES = /\b(lockLineAccountOn|lockPersonOn|credentialsOn|sessionFromFlowOn|lineSessionOn|vendorMatchReviewOn)\(/, ASKS = /\b(verifyFlowOn|restoreSubjectOn|exchange|resolve|fetch|sendMail)\(/;
  let asks = 0;
  for (const file of ["login-link.ts", "invite-email-code.ts", "entry.ts", "invite-handoff.ts", "vendor-match-routes.ts", "vendor-connect-routes.ts"]) {
    for (const part of readFileSync(`src/server/line/${file}`, "utf8").split(/^(?=export |async function |function |const )/m)) {
      const body = part.slice(part.indexOf("{")), first = body.search(TAKES);
      if (!ASKS.test(body) || first < 0) continue;
      asks += 1;
      assert.doesNotMatch(body.slice(first), ASKS, `${file}: ${part.slice(0, 60)}`);
    }
  }
  assert.ok(asks >= 4, String(asks));
});

test("a changed password and a busy row have the same answer", () => {
  assert.ok(tryAgain(new SignInAgain()) && tryAgain({ code: "55P03" }) && tryAgain({ code: "40P01" }));
  for (const gone of [{ code: "25P03" }, new Error("Connection terminated unexpectedly"), new Error("Client has encountered a connection error and is not queryable")]) {
    assert.ok(connectionLost(gone) && tryAgain(gone));
  }
  assert.ok(!tryAgain(new Error("other")) && !tryAgain({ code: "23505" }) && !tryAgain(null));
  assert.equal(markOf(null), markOf(""));
  assert.notEqual(markOf("a"), markOf("b"));
});
