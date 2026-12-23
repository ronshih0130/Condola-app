// PLT-75-AC7. Run the actual routes against an in-memory attempt store, never a provider or database.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { TestContext } from "node:test";
import ts from "typescript";
import { randomProof, type BrowserProof } from "./login-link";
import { lineAuthorizationUrl } from "./oauth-authorize";
import { LineError, lineHash } from "./login-token";
import { phoneSlot, sealPhoneAttempt, sealPhoneReturn } from "./phone-return";

function load<T>(file: string, mocks: Record<string, unknown>) {
 const requireHere = createRequire(import.meta.url);
 const code = ts.transpileModule(readFileSync("src/server/line/" + file + ".ts", "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
 const output = {};
 new Function("require", "exports", code)((name: string) => mocks[name] ?? requireHere(name), output);
 return output as T;
}

export function phoneFixture(t: TestContext) {
 const old = process.env.ESIGN_EMAIL_SECRET;
 process.env.ESIGN_EMAIL_SECRET = randomProof();
 t.after(() => { if (old === undefined) delete process.env.ESIGN_EMAIL_SECRET; else process.env.ESIGN_EMAIL_SECRET = old; });
 const token = randomProof();
 const attempts = new Map<string, { proof: BrowserProof; verifier: string; flow: string }>();
 const live = new Map<string, string>(), ended = new Set<string>();
 const issue = (state: string) => live.set(lineHash(state), phoneSlot(state));
 const calls = { lookups: 0, exchanges: 0, callbacks: 0, mints: 0 };
 const config = { readLineConfig: () => ({ platformEnabled: true }) };
 const channel = { id: "channel", mode: "unified", tenant_config_verified_at: true, login_channel_id: "local",
  login_channel_secret_ref: "local", liff_id: "local" };
 const expires_at = new Date(Date.now() + 900000);
 const invite = { id: "invite", org_id: "org", contact_id: "contact", kind: "tenant", status: "pending", expires_at };
 const flow = { id: "flow", invitation_id: invite.id, invitation_hash: lineHash(token), org_id: invite.org_id,
  contact_id: invite.contact_id, kind: "invite", persona: "tenant", entry_unified: true, line_channel_id: channel.id,
  expires_at, oauth_started_at: new Date(), attempts: 0, consumed_at: null as Date | null, verified_hash: null as string | null };
 const statements: string[] = [];
 const client = { query: async (sql: string, [hash]: string[] = []) => {
  statements.push(sql);
  if (sql.includes("FOR UPDATE OF i")) {
   calls.lookups++;
   return { rows: live.has(hash) ? [{ ...flow, state_hash: hash }] : [] };
  }
  if (sql.includes("FROM line_channels")) return { rows: [channel] };
  if (sql.includes("SET return_seal=NULL")) {
   if (flow.verified_hash || flow.consumed_at || !live.has(hash)) return { rows: [] };
   const return_seal = sealPhoneAttempt(live.get(hash)!, token);
   live.delete(hash);
   if (/SET [^()]*consumed_at=/.test(sql)) ended.add(hash);
   return { rows: [{ return_seal }] };
  }
  if (sql.includes("FROM invitations")) return { rows: [invite] };
  return { rows: [] };
 } };
 const { recoverPhoneInvite } = load<typeof import("./login-link")>("login-link", {
  "./config": config, "../db": { withClient: (work: (c: typeof client) => unknown) => work(client) },
  "./invite-join": { lineJoinEnabledOn: async () => true }, "./invite-handoff": { lineHandoffBrandOn: async () => true },
  "./liff-url": { unifiedChannelOn: async () => channel }, "../portal-tenant-gate": { portalTenantPartyAllowedOn: async () => true },
 });
 const link = {
  randomProof,
  async preparePhoneLogin(invite: string, proof: BrowserProof, origin: string, retry: boolean, card = false) {
   if (invite !== token || (retry && !card)) throw Error("unexpected invitation or web retry");
   const state = "p75_" + randomProof(), verifier = randomProof(), flow = randomProof();
   attempts.set(state, { proof, verifier, flow });
   // PLT-76-AC11: a second trip stores no seal and finishes only in its own window.
   if (!card) issue(state);
   calls.mints++;
   const url = lineAuthorizationUrl({ state, verifier, nonce: randomProof(), channelId: "fixture", redirectUri: origin + "/api/line/login/callback", disableAutoLogin: retry });
   return { url, state, verifier, flow, cookieMaxAge: 900, recovery: sealPhoneReturn(phoneSlot(state), token, Date.now(), card ? 2 : 0) };
  },
  lineTransaction: (work: (c: typeof client) => unknown) => work(client),
  flowOn: async (_: unknown, handle: string, proof: BrowserProof) => {
   const attempt = [...attempts.values()].find(a => a.flow === handle);
   if (!attempt || attempt.proof.browser !== proof.browser || attempt.proof.csrf !== proof.csrf) throw new LineError(404, "not_found");
   return { verified_hash: null };
  },
  recoverPhoneInvite,
  async callbackLineLogin(input: { state: string; flow: string; verifier: string; error?: string }, proof: BrowserProof) {
   calls.callbacks++;
   const attempt = attempts.get(input.state);
   if (!attempt || attempt.flow !== input.flow || attempt.verifier !== input.verifier ||
    proof.browser !== attempt.proof.browser || proof.csrf !== attempt.proof.csrf || proof.phoneSlot !== phoneSlot(input.state)) throw Error("wrong proof");
   if (input.error) throw new LineError(400, "cancelled");
   if (ended.has(lineHash(input.state))) throw new LineError(409, "already_consumed");
   live.delete(lineHash(input.state));
   calls.exchanges++;
   return { next: "/liff?join=" + proof.phoneSlot, cookieMaxAge: 900 };
  },
 };
 const routes = load<typeof import("./login-routes")>("login-routes", { "./login-link": link, "./config": config });
 const handlers = routes.createLineHandlers({ exchangeCode: async () => { calls.exchanges++; throw Error(); } });
 return { token, issue, live, flow, invite, statements, calls, handlers };
}
