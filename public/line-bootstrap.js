const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** Syntax allowlist only. Portal readers still authorize the logged-in org, party, source and version. */
function handoffReturnPath(persona, value) {
 if (typeof value === "string" && value.startsWith("/consent/portal?next=") && value.length <= 1500) {
  const encoded = value.slice("/consent/portal?next=".length);
  if (/[&#?\\\r\n]/.test(encoded)) return null;
  try {
   const inner = decodeURIComponent(encoded);
   // No recursion: a consent page may wrap one approved destination only.
   if (inner.startsWith("/consent")) return null;
   return handoffReturnPath(persona, inner) ? value : null;
  } catch { return null; }
 }
 if (!value || value.length > 500 || /[%\\#\r\n]/.test(value) || !value.startsWith("/") || value.startsWith("//")) return null;
 const [path, query = ""] = value.split("?");
 if (value.split("?").length > 2) return null;
 const params = new URLSearchParams(query);
 if ([...params.keys()].length !== new Set(params.keys()).size) return null;
 const exact = (keys) => [...params.keys()].every(k => keys.includes(k)) && keys.every(k => params.has(k));
 const id = (key) => new RegExp(`^${uuid}$`, "i").test(params.get(key) ?? "");
 // PLT-55-AC1: a payment that isn't for one single month. Exactly these two; the page asks the database who may see it.
 if (persona === "tenant" && path === "/t/pay" && exact(["lease", "payment"]) && id("lease") && id("payment")) return value;
 if (persona === "tenant" && path === "/t/pay" && exact(["lease", "payment", "month"]) && id("lease") && id("payment") && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.get("month"))) return value;
 // TEN-68-AC1: the bill a rent reminder is about. Exactly these three, no other `via`; the page asks the database who may see it.
 if (persona === "tenant" && path === "/t/pay" && exact(["lease", "via", "invoice"]) && id("lease") && id("invoice") && params.get("via") === "n") return value;
 if (persona === "tenant" && new RegExp(`^/t/handover/${uuid}$`, "i").test(path) && exact(["phase", "version"]) && id("version") && ["move_in", "move_out"].includes(params.get("phase"))) return value;
 if (persona === "tenant" && path === "/t/repair" && exact(["id"]) && id("id")) return value;
 if (persona === "tenant" && ["/t/pay", "/t/pay?report=1", "/t/messages", "/t/repair?new=1"].includes(value)) return value;
 if (persona === "tenant" && ["/t/helper", "/t/repair?new=helper", "/t/repair?view=list"].includes(value)) return value;
 // PLT-78-AC4: the helper's sheet names one group and, for a card, one repair. The page asks the database who may see them.
 if (persona === "tenant" && path === "/t/repair/new" && (exact(["group"]) || exact(["group", "card"]) && id("card")) && id("group")) return value;
 if (persona === "owner" && path === "/o" && exact(["property", "ticket", "version"]) && id("property") && id("ticket") && id("version")) return value;
 // PLT-55-AC8: the payment an owner is asked to confirm. The id is only asked for; the page reads it as this owner, in this company.
 if (persona === "owner" && path === "/o" && exact(["payment"]) && id("payment")) return value;
 // PLT-60: the two pages the helper in a group of owners points to. At most a month, never a home, a person or a report.
 if (persona === "owner" && (value === "/o" || path === "/o/statements" && exact(["month"]) && /^\d{4}-(0[1-9]|1[0-2])$/.test(params.get("month")))) return value;
 return null;
}

/** PLT-34-AC4 neutral startup. The reviewed SDK bundle must export its instance from the same-origin asset.
 * No token in URLs/storage; primary redirects are left entirely to the SDK. */
const lineRedirectKeys = ["code", "state", "liffClientId", "liffRedirectUri", "error", "error_description", "friendship_status_changed"];
const lineRetryKey = "condola-line-entry-retry";
function stripLineRedirectParams(url) {
 for (const key of [...url.searchParams.keys()]) {
  if (lineRedirectKeys.includes(key) || key.startsWith("liff.")) url.searchParams.delete(key);
 }
 return url;
}
/** PLT-78-AC4: the only two addresses a sign-in may come back to. Never taken from the page's own address. */
function entryPath(config) { return config.entry === "sheet" ? "/liff/sheet" : "/liff"; }
function entryLoginRedirect(config, restored) {
 const clean = stripLineRedirectParams(new URL(restored.href));
 for (const key of [...clean.searchParams.keys()]) {
  if (!["portal", "org", "next", "flow", "mode", "handoff"].includes(key)) clean.searchParams.delete(key);
 }
 if (config.alias) { clean.searchParams.delete("handoff"); if (!clean.searchParams.has("portal")) clean.searchParams.set("portal", config.alias); }
 return location.origin + entryPath(config) + clean.search;
}
/** Tenants and owners join by invitation. Anything else is not a portal of a join. */
function joinPortal(value) { return value === "owner" ? "owner" : "tenant"; }
function claimLineRetry() {
 try {
  const now = Date.now(), previous = Number(sessionStorage.getItem(lineRetryKey));
  if (Number.isFinite(previous) && previous > 0 && now - previous < 300000) return false;
  sessionStorage.setItem(lineRetryKey, String(now));
  return true;
 } catch { return false; }
}
function lineRetryKept() {
 try { return sessionStorage.getItem(lineRetryKey) !== null; } catch { return false; }
}
function clearLineRetry() {
 try { sessionStorage.removeItem(lineRetryKey); } catch { /* Storage can be unavailable. */ }
}
/** When a form here last sent somebody to LINE. At that moment LINE's file held no sign-in, so one that is there later is
 * newer. LINE's proof is good for an hour, but its file calls the person signed in for longer. Only this time is kept, where
 * LINE's file keeps its sign-in: LINE can come back in another window. */
const lineAskedKey = "condola-line-asked";
function noteLineAsked() {
 try {
  const now = String(Date.now());
  localStorage.setItem(lineAskedKey, now);
  return localStorage.getItem(lineAskedKey) === now;
 } catch { return false; }
}
function lineAskedLately() {
 try {
  const age = Date.now() - Number(localStorage.getItem(lineAskedKey));
  return age >= 0 && age < 50 * 60000;
 } catch { return false; }
}
function failUnifiedEntry(config) {
 const panel = document.getElementById("line-panel");
 if (panel && typeof config.fallbackPanel === "string") panel.innerHTML = config.fallbackPanel;
 return null;
}
/** Somebody else is signed in here, and signing in with LINE again wouldn't change that. Only the sentence and 「登出」 stay. */
function signedInAsOther(error) {
 const panel = document.getElementById("line-panel");
 if (error !== "account_mismatch" || !panel || typeof wayIn.otherAccountPanel !== "string") return false;
 panel.innerHTML = wayIn.otherAccountPanel;
 return true;
}
/** How this page was opened, kept for the ways in further down. */
let wayIn = {};
/** Back and a reload are no press. */
function openedAgain() {
 try { return ["back_forward", "reload"].includes(performance.getEntriesByType("navigation")[0]?.type); } catch { return false; }
}
/** On the way in, outside LINE: a trip belongs to a press. Opening the page counts for one. Whoever comes back without a sign-in
 * reads that here, and the button starts the next trip. Forms ask LINE from their own press, not here.
 * `joining`: somebody without a way in by Email reads the sentence that doesn't name it. */
function goToLine(sdk, redirectUri, joining = false) {
 const refused = sdk.isLoggedIn(), claimed = claimLineRetry(), panel = document.getElementById("line-panel");
 if (sdk.isInClient?.() === true) { if (refused && !claimed) return failUnifiedEntry(wayIn); }
 // Without a sign-in there is nothing to lose where the browser keeps no mark.
 else if (wayIn.again || (refused ? !claimed : wayIn.returned || !claimed && lineRetryKept())) {
  // LINE's proof was refused: that sign-in is given up. What the person does next is a press again.
  if (refused) sdk.logout();
  clearLineRetry();
  const incomplete = joining ? wayIn.incompleteJoinPanel : wayIn.incompletePanel;
  if (!panel || typeof incomplete !== "string") return failUnifiedEntry(wayIn);
  panel.innerHTML = incomplete;
  const press = document.getElementById("line-again");
  if (press) press.onclick = () => { claimLineRetry(); sdk.login({ redirectUri }); };
  return null;
 }
 if (refused) sdk.logout();
 sdk.login({ redirectUri });
 return null;
}
class LineSdkStartupError extends Error {}
async function runUnifiedEntry(config, sdk) {
 wayIn = { ...config, again: openedAgain(), returned: false };
 const opened = new URL(location.href);
 if (opened.searchParams.has("error") && !opened.searchParams.has("liff.state")) {
  // A "no" at LINE. LINE's file can stop at it, and then this page wouldn't open.
  wayIn.returned = true;
  history.replaceState(null, "", entryLoginRedirect(config, opened).slice(location.origin.length));
 }
 try { await sdk.init({ liffId: config.liffId }); }
 catch { throw new LineSdkStartupError(); }
 const restored = new URL(location.href);
 if (config.externalStaff && !restored.searchParams.has("handoff")) {
  if (sdk.isInClient()) sdk.openWindow({ url: location.origin + "/m", external: true });
  else location.assign("/m");
  return null;
 }
 if (restored.searchParams.has("liff.state")) return failUnifiedEntry(config);
 // The sheet takes neither a phone handoff nor a flow: whatever began at /liff ends there.
 if (config.entry === "sheet" && (restored.searchParams.has("handoff") || restored.searchParams.has("flow"))) return failUnifiedEntry(config);
 if (restored.searchParams.has("handoff")) {
  const code = restored.searchParams.get("handoff");
  const app = stripLineRedirectParams(new URL(restored.href));
  if (config.alias || app.searchParams.getAll("handoff").length !== 1 || [...app.searchParams.keys()].some(key => key !== "handoff") || !/^[A-Za-z0-9_-]{43}$/.test(code || "")) {
   history.replaceState(null, "", "/liff");
   return failUnifiedEntry(config);
  }
  if (!sdk.isLoggedIn()) return goToLine(sdk, entryLoginRedirect(config, restored), true);
  let csrf = config.recoveredProof ? "" : config.csrf;
  async function redeem(restart = false) {
   const response = await fetch("/api/line/handoff/redeem", { method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, csrf, idToken: sdk.getIDToken() || "", ...(restart ? { restart: "true" } : {}) }) });
   const error = response.status === 401 ? (await response.json().catch(() => null))?.error : null;
   if (error === "invalid_line_token") {
    // Refused before the invitation was looked at. It stays in the address for the next trip.
    const back = entryLoginRedirect(config, restored);
    history.replaceState(null, "", back.slice(location.origin.length));
    goToLine(sdk, back, true); return;
   }
   history.replaceState(null, "", "/liff");
   if (!response.ok) { failUnifiedEntry(config); return; }
   const result = await response.json();
   clearLineRetry();
   if (result.kind === "flow" && /^[\w-]{43}$/.test(result.flow)) {
    location.assign("/liff?" + new URLSearchParams({ portal: joinPortal(result.portal), flow: result.flow }));
    return;
   }
   if (result.kind === "home" && new RegExp("^" + uuid + "$", "i").test(result.orgId)) {
    location.assign("/liff?" + new URLSearchParams({ portal: joinPortal(result.portal), org: result.orgId }));
    return;
   }
   const panel = document.getElementById("line-panel");
   if (!panel || !["expired", "dead"].includes(result.kind) || typeof result.panel !== "string" || /<script\b/i.test(result.panel)) { failUnifiedEntry(config); return; }
   panel.innerHTML = result.panel;
   csrf = result.csrf;
   const button = document.getElementById("plt59-restart");
   if (button) {
    button.disabled = !result.restartAllowed;
    if (result.restartAllowed) button.onclick = async () => {
     button.disabled = true;
     try { await redeem(true); } catch { failUnifiedEntry(config); }
    };
   }
  }
  try { await redeem(); } catch { history.replaceState(null, "", "/liff"); return failUnifiedEntry(config); }
  return null;
 }
 if (!sdk.isLoggedIn() && !restored.searchParams.has("flow") && restored.searchParams.get("mode") !== "manage") return goToLine(sdk, entryLoginRedirect(config, restored));
 // A message or a chosen account names its company. Inside LINE the proof is new with each opening, so the sign-in that follows
 // is the only one to look at it there.
 const later = (restored.searchParams.has("org") || restored.searchParams.has("flow")) && sdk.isInClient?.() === true;
 const response = await fetch("/api/line/entry", { method: "POST", credentials: "same-origin", cache: "no-store",
  headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: restored.search, csrf: config.recoveredProof && !restored.searchParams.has("flow") ? "" : config.csrf, ...(later ? {} : { idToken: sdk.isLoggedIn() ? sdk.getIDToken() || "" : "" }), ...(config.alias ? { alias: config.alias } : {}), ...(config.entry === "sheet" ? { entry: "sheet" } : {}) }) });
 if (!response.ok) {
  const error = response.status === 401 ? (await response.json().catch(() => null))?.error : null;
  if (response.status === 409 && signedInAsOther((await response.json().catch(() => null))?.error)) return null;
  if (error === "invalid_line_token" && sdk.isLoggedIn()) return goToLine(sdk, entryLoginRedirect(config, restored));
  if (response.status === 401 && restored.searchParams.get("mode") === "manage"
      && ["tenant", "owner"].includes(restored.searchParams.get("portal") ?? config.alias)
      && error === "reauth_required") {
   const panel = document.getElementById("line-panel");
   if (panel && config.reauthCopy) {
    // The entry server has validated the selectors. Keep only app routing parameters, never SDK state.
    const params = new URLSearchParams({ portal: restored.searchParams.get("portal") ?? config.alias, org: restored.searchParams.get("org"), mode: "manage" });
    const next = restored.searchParams.get("next");
    if (next) params.set("next", next);
    const message = document.createElement("p"), login = document.createElement("a");
    message.textContent = config.reauthCopy.message;
    login.textContent = config.reauthCopy.login;
    login.className = "line-primary";
    login.href = "/login?next=" + encodeURIComponent("/liff?" + params);
    panel.replaceChildren(message, login);
    return null;
   }
  }
  return failUnifiedEntry(config);
 }
 const result = await response.json();
 if (result.kind === "vendor_job") {
  if (/^\/v\/[A-Za-z0-9_-]{43,497}$/.test(result.next)) { clearLineRetry(); location.assign(result.next); return null; }
  return failUnifiedEntry(config);
 }
 if (result.kind !== "portal" || !["tenant", "owner", "vendor"].includes(result.config?.persona)) return failUnifiedEntry(config);
 // Without a sign-in no proof was looked at yet, and a trip already made still counts.
 if (sdk.isLoggedIn()) clearLineRetry();
 if (config.alias) {
  const params = new URLSearchParams({ portal: result.config.persona });
  if (result.config.flow) params.set("flow", result.config.flow);
  else {
   params.set("org", result.config.orgId);
   if (result.config.returnPath) params.set("next", result.config.returnPath);
   if (result.config.purpose === "manage") params.set("mode", "manage");
  }
  location.assign("/liff?" + params);
  return null;
 }
 const panel = document.getElementById("line-panel");
 if (!panel || typeof result.panel !== "string" || /<script\b/i.test(result.panel)) return failUnifiedEntry(config);
 // Same-origin, server-escaped HTML only. Scripts from panels are never executed.
 panel.innerHTML = result.panel;
 return { ...result.config, unified: true, ...(config.entry === "sheet" ? { entry: "sheet" } : {}) };
}
/** What LINE added goes. The page keeps its own address, so Back and a reload open this page again and not the way in. A flow
 * (an invitation, a job, a chosen account) stays until LINE has signed the person in: a trip that ends in nothing leads back to
 * it. It is good for one sign-in; the server refuses a used one, and the page then shows the general sentence. */
function cleanLineAppQuery(config, signedIn) {
 if (!config.flow || !signedIn) { history.replaceState(null, "", unifiedRedirect(config).slice(location.origin.length)); return; }
 const url = stripLineRedirectParams(new URL(location.href));
 for (const key of ["portal", "org", "next", "flow", "mode", "handoff"]) url.searchParams.delete(key);
 history.replaceState(null, "", url.pathname + url.search + url.hash);
}
function unifiedRedirect(config) {
 const params = new URLSearchParams({ portal: config.persona });
 if (config.flow) params.set("flow", config.flow);
 else {
  params.set("org", config.orgId);
  if (config.purpose === "manage") params.set("mode", "manage");
  if (config.returnPath) params.set("next", config.returnPath);
 }
 return location.origin + entryPath(config) + "?" + params;
}

function failUnifiedLoad(config) {
 const panel = document.getElementById("line-panel");
 if (panel && typeof config.loadFailedPanel === "string") {
  panel.innerHTML = config.loadFailedPanel;
  const retry = document.getElementById("line-load-retry");
  const url = stripLineRedirectParams(new URL(location.href));
  if (retry) retry.href = (["/t/liff", "/o/liff", "/v/liff"].includes(url.pathname) ? url.pathname : entryPath(config)) + url.search;
 }
 return null;
}
async function recoverUnifiedStartup(config) {
 if (config.entry === "sheet") return failUnifiedLoad(config);
 try {
  const resumed = await resumeUnifiedFlow(config);
  if (resumed) { clearLineRetry(); return { config: resumed, sdk: null }; }
 } catch { /* SDK unavailable and flow could not resume. */ }
 return failUnifiedLoad(config);
}
async function startUnifiedEntry(config, loadSdk) {
 // PLT-75: this is our own completed web OAuth redirect, never a LIFF primary URL.
 const slot = !config.alias && config.entry !== "sheet" && /^\?join=([a-f0-9]{24})$/.exec(location.search)?.[1];
 if (slot) {
  try {
   const prefix = config.joinCsrfPrefix + slot + "=";
   const csrf = document.cookie.split(";").map(s => s.trim()).find(s => s.startsWith(prefix))?.slice(prefix.length);
   if (csrf) {
    const resumed = await resumeUnifiedFlow({ csrf }, slot);
    if (resumed?.verified && resumed.lineJoin && resumed.purpose === "invite" && ["tenant", "owner"].includes(resumed.persona)) {
     return { config: resumed, sdk: null };
    }
   }
  } catch { return failUnifiedLoad(config); }
  location.replace("/accept/line-" + slot);
  return null;
 }
 let sdk;
 try { sdk = await loadSdk(); }
 catch { return recoverUnifiedStartup(config); }
 try {
  const resolved = await runUnifiedEntry(config, sdk);
  return resolved ? { config: resolved, sdk } : null;
 } catch (error) {
  if (error instanceof LineSdkStartupError) return recoverUnifiedStartup(config);
  return failUnifiedEntry(config);
 }
}
(async function () {
  const node = document.getElementById("line-bootstrap");
  if (!node) return;
  let config;
  try { config = JSON.parse(node.textContent); } catch { return; }
  let sdk = window.liff; // Compatibility endpoints retain their existing SDK adapter.
  if (config.unified) {
    // Deliberately fails closed until the separately approved SDK bundle is supplied. No CDN fallback.
    const started = await startUnifiedEntry(config, async () => (await import("/line-liff-sdk.js")).default);
    if (!started) return;
    ({ config, sdk } = started);
  }
  await runLinePortal(config, sdk);
})();

// LINE Login v2.1 WEB OAuth fallback used whenever the host did not inject a LIFF SDK.
function startOAuth(flow) { location.assign("/api/line/login/start?flow=" + encodeURIComponent(flow)); }

// On private pages use an empty Referer and retain Origin for CSRF validation.
function recoverPhoneJoin(flow, error) {
 if (!/^line-[a-f0-9]{24}$/.test(flow)) return false;
 // PLT-76-AC11: someone else is signed in here. Their invitation page says so and offers to sign out.
 if (error?.message === "account_mismatch") { location.replace("/accept/" + flow + "?line=incomplete"); return true; }
 if (!["csrf", "flow_expired", "not_found", "already_consumed", "invite_expired"].includes(error?.message)) return false;
 location.replace("/accept/" + flow);
 return true;
}

function phonePostOptions(flow) {
 return /^line-[a-f0-9]{24}$/.test(flow) ? { referrer: "", referrerPolicy: "origin", redirect: "error" } : {};
}

/** PLT-55. Inside LINE only the page can ask whether this person has added the official account. One question beside the
 * sign-in: nothing waits for it and nothing fails with it. Only LINE's own yes or no is sent, with the ID token that
 * proves who it is and with the time since the question. An error, no permission or no answer within three seconds sends nothing. */
function askFriendship(config, sdk) {
 let answer = Promise.resolve(null), age = () => -1;
 try {
  if (config.askFriend === true && sdk && sdk.isLoggedIn()) {
   // One of the two clocks can stand still while the phone sleeps, the other can be set.
   const ticks = performance.now(), clock = Date.now();
   age = () => Math.ceil(Math.max(performance.now() - ticks, Date.now() - clock));
   answer = Promise.race([
    Promise.resolve(sdk.getFriendship()).then(result => result?.friendFlag),
    new Promise(resolve => setTimeout(resolve, 3000)),
   ]).catch(() => null);
  }
 } catch { /* No answer. */ }
 return flow => {
  void answer.then(friend => {
   if (typeof friend !== "boolean" || !flow) return;
   return fetch("/api/line/friendship", { method: "POST", credentials: "same-origin", cache: "no-store", keepalive: true,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ flow, csrf: config.csrf, idToken: sdk.getIDToken() || "", friend: String(friend), age: String(age()) }) });
  }).catch(() => {});
 };
}

async function runLinePortal(config, sdk) {
 // A page that waits for a form asks when the form is sent: an answer from the opening of the page would be too old by then.
 const form = !config.verified && (config.purpose === "invite" && !config.lineJoin
  || config.persona !== "vendor" && ["bind", "manage"].includes(config.purpose));
 const reportFriendship = form ? () => {} : askFriendship(config, sdk);
 // LINE has already confirmed the person and the page waits for them to agree. Otherwise the sign-in below reports.
 if (config.verified) reportFriendship(config.flow);
 if (config.lineJoin && (config.joinDead || config.joinContactCompany)) return;
 if (config.lineJoin && (config.joinExpired || config.verified && config.emailCode)) return runInviteEmailCode(config);
  const init = async value => { if (!value.unified) await sdk.init({ liffId: value.liffId }); };
  if (config.persona === "tenant" || (config.persona === "owner" && ["invite", "bind", "manage"].includes(config.purpose))) await tenant(config);
  else if (config.persona === "vendor") await vendor(config);
  else if (config.persona === "owner") await owner(config);

  async function tenant(config) {
    const liff = config.verified && ["invite", "bind"].includes(config.purpose) ? null : sdk;
    const status = document.getElementById("line-status");
    const showError = error => showLineStatus(status, error);
    async function post(path, body, method = "POST") {
      const response = await fetch(path, { method, credentials: "same-origin", cache: "no-store", ...phonePostOptions(config.flow),
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, csrf: config.csrf }) });
      if (!response.ok) throw Object.assign(lineResponseError(await response.json().catch(() => null)), { status: response.status });
      return response.json();
    }
    async function confirmSession() {
      const response = await fetch("/api/line/links", { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) throw new Error("cookie_unavailable");
    }
    function next(path) {
      if (config.unified) { location.assign(signedInLanding(config.persona, path)); return; }
      // The server picks the landing route; guard navigation even against a malformed response.
      if (["/t", "/t/notifications", "/o/statements", "/o/notifications", "/vendor-account", "/t/liff", "/v/liff", "/o/liff", "/login", "/consent/portal?next=%2Ft", "/consent/portal?next=%2Fo%2Fstatements", "/consent?next=%2Fvendor-account"].includes(path) || signingLanding(config.persona, path) || handoffReturnPath(config.persona, path)) location.assign(path);
      else showError();
    }
    async function verifyPassword(form) {
      return post("/api/line/reauth", { orgId: config.orgId, persona: config.persona,
        password: form.elements.password?.value, secondFactor: form.elements.secondFactor?.value });
    }
    const form = document.getElementById("line-confirm");
    let busy = false;
    async function once(work) {
      if (busy) return;
      busy = true;
      try { await work(); } catch (error) { if (!askTermsAgain(config, form, error?.terms) && !recoverPhoneJoin(config.flow, error)) showError(error); } finally { busy = false; }
    }
    async function finishTicked() {
      const waiting = document.getElementById("line-finishing");
      let joined = false;
      try {
        const result = await post("/api/line/invites/accept", { flow: config.flow, ticked: "true" });
        joined = true;
        await confirmSession();
        next(result.next || "/t");
      } catch (error) {
        if (recoverPhoneJoin(config.flow, error)) return;
        if (waiting) waiting.hidden = true;
        if (askTermsAgain(config, form, error?.terms)) { form.hidden = false; return; }
        showError(error);
        // Another person's LINE cannot be helped by asking again. Anything else can: show the last step.
        if (!joined && !["identity_conflict", "contact_company", "join_by_email", "staff_account", "staff_line"].includes(error?.message)) form.hidden = false;
      }
    }
    // Recovery management remains usable without a LINE SDK or live provider availability.
    if (config.purpose === "manage") {
      for (const [id, global] of [["line-unlink", false], ["line-revoke", true]]) {
        const button = document.getElementById(id);
        if (button) button.onclick = () => once(async () => {
          await verifyPassword(form);
          const response = await fetch("/api/line/links", { credentials: "same-origin", cache: "no-store" });
          if (!response.ok) throw new Error("unavailable");
          const data = await response.json();
          const link = data.links.find(item => item.orgId === config.orgId && item.persona === config.persona && item.status === "linked");
          if (!link) throw new Error("unavailable");
          await post(global ? "/api/line/identity" : `/api/line/links/${encodeURIComponent(link.id)}`, global ? { identityId: link.identityId } : { reason: "user_request" }, "DELETE");
          next("/login");
        });
      }
    }
    if (!liff) {
      // No LIFF SDK: drive the LINE Login v2.1 WEB OAuth redirect instead.
      if ((config.purpose === "invite" || config.purpose === "bind") && config.verified) {
        // The OAuth callback already verified the LINE identity; bind without an id_token.
        const missing = document.getElementById("line-consent-missing"), changed = document.getElementById("line-terms-changed");
        form.onsubmit = event => {
          event.preventDefault();
          return once(async () => {
            if (!form.elements.consent.checked || (config.lineJoin && config.joinWithoutCredentials && !form.elements.portalConsent?.checked)) {
              if (missing) missing.hidden = false;
              if (changed) changed.hidden = true; // Only the newest sentence.
              return;
            }
            const result = await post(config.purpose === "invite" ? "/api/line/invites/accept" : "/api/line/bind", {
              flow: config.flow, password: form.elements.password?.value,
              secondFactor: form.elements.secondFactor?.value, consentTextKey: "line.binding.v1",
              ...(config.lineJoin && config.joinWithoutCredentials ? { portalConsent: "true", shownTerms: form.elements.shownTerms?.value } : {}),
            });
            if (form.elements.password) form.elements.password.value = "";
            if (form.elements.secondFactor) form.elements.secondFactor.value = "";
            await confirmSession();
            next(result.next || (config.persona === "tenant" ? "/t" : config.persona === "owner" ? "/o/statements" : "/vendor-account"));
          });
        };
        const submit = document.getElementById("line-submit");
        if (submit) {
          if (config.purpose === "invite" && config.joinWithoutCredentials) {
            // R38-LINE-NEW / hub #324: tapping join is never consent. PLT-76-AC2: the button can always be pressed,
            // and an empty box gets our sentence instead of the browser's own bubble.
            form.noValidate = true;
            const consent = form.elements.consent;
            const syncConsent = () => { if (missing && consent.checked && (!config.lineJoin || form.elements.portalConsent?.checked)) missing.hidden = true; };
            consent.onchange = syncConsent;
            if (form.elements.portalConsent) form.elements.portalConsent.onchange = syncConsent;
          }
          submit.disabled = false;
        }
        if (config.termsChange && changed) sayTermsChanged(form, changed, config.termsChange);
        // PLT-76-AC11: both boxes were ticked in this window before LINE. The server holds them; finish without a card.
        if (config.joinTicked === true && config.purpose === "invite" && config.joinWithoutCredentials) await finishTicked();
        return;
      }
      if (config.flow) { startOAuth(config.flow); return; }
      if (config.purpose === "login") {
        try {
          const flow = (await post("/api/line/flows", { purpose: "login", orgId: config.orgId, persona: config.persona, ...(config.returnPath ? { returnPath: config.returnPath } : {}) })).flow;
          startOAuth(flow);
        } catch {
          showError();
        }
        return;
      }
      showError();
      return;
    }
    try {
      await init(config);
      // SDK redirect processing must finish first. Strip every provider/query fragment afterward.
      if (config.unified) cleanLineAppQuery(config, liff.isLoggedIn()); else history.replaceState(null, "", location.pathname);
      if (!liff.isLoggedIn() && config.purpose !== "manage") {
        const context = config.flow ? `flow=${encodeURIComponent(config.flow)}` : `org=${encodeURIComponent(config.orgId)}${config.purpose === "manage" ? "&mode=manage" : ""}`;
        if (config.unified) { goToLine(liff, unifiedRedirect(config), config.purpose === "invite" && !document.getElementById("email-login")); return; }
        liff.login({ redirectUri: `${location.origin}${location.pathname}?${context}${handoffReturnPath(config.persona, config.returnPath) ? "&next=" + encodeURIComponent(config.returnPath) : ""}` });
        return;
      }
      if (config.lineJoin && config.purpose === "invite" && !config.verified) {
        await post("/api/line/session", { flow: config.flow, idToken: liff.getIDToken() });
        reportFriendship(config.flow);
        // Re-render only after this proof-bound flow has verified LINE. No account hints in the URL.
        location.assign(config.unified ? unifiedRedirect(config) : location.pathname + "?flow=" + encodeURIComponent(config.flow));
        return;
      }
      if (["invite", "bind", "manage"].includes(config.purpose)) {
        // Inside LINE the sign-in is LINE's own and new with each opening.
        const settingsOutside = config.purpose === "manage" && !liff.isInClient?.();
        // Straight from the press: a phone opens the LINE app only then. LINE may answer with another account, so the
        // person confirms again afterwards, and nothing typed stays behind.
        const askLine = () => {
          for (const name of ["password", "secondFactor"]) if (form.elements[name]) form.elements[name].value = "";
          form.elements.consent.checked = false;
          noteLineAsked();
          liff.login({ redirectUri: config.unified ? unifiedRedirect(config) : `${location.origin}${location.pathname}?org=${encodeURIComponent(config.orgId)}&mode=manage` });
        };
        form.onsubmit = event => {
          event.preventDefault();
          return once(async () => {
            if (!form.elements.consent.checked || (config.lineJoin && config.joinWithoutCredentials && !form.elements.portalConsent?.checked)) return;
            if (!liff.isLoggedIn()) { askLine(); return; }
            // Without a time to go by, once. Where none can be kept the server decides, or every press would lead to LINE.
            if (settingsOutside && !lineAskedLately() && noteLineAsked()) { liff.logout(); askLine(); return; }
            const reportFriendship = askFriendship(config, sdk);
            let handle = config.flow;
            if (config.purpose === "manage") {
              await verifyPassword(form);
              const flow = await post("/api/line/flows", { purpose: "bind", orgId: config.orgId, contactId: config.contactId, persona: config.persona });
              handle = flow.flow;
            }
            const result = await post(config.purpose === "invite" ? "/api/line/invites/accept" : "/api/line/bind", {
              flow: handle, idToken: liff.getIDToken(), password: form.elements.password?.value,
              secondFactor: form.elements.secondFactor?.value, consentTextKey: "line.binding.v1",
              ...(config.lineJoin && config.joinWithoutCredentials ? { portalConsent: "true", shownTerms: form.elements.shownTerms?.value } : {}),
            }).catch(error => {
              // Only this answer is about LINE's proof. The sentence shows, and the next press asks LINE.
              if (settingsOutside && error.status === 401 && error.message === "invalid_line_token") liff.logout();
              throw error;
            });
            reportFriendship(handle);
            if (form.elements.password) form.elements.password.value = "";
            if (form.elements.secondFactor) form.elements.secondFactor.value = "";
            await confirmSession();
            next(result.next || (config.persona === "tenant" ? "/t" : config.persona === "owner" ? "/o/statements" : "/vendor-account"));
          });
        };
        const submit = document.getElementById("line-submit");
        if (submit) {
          if (config.lineJoin && config.joinWithoutCredentials) {
            const syncConsent = () => { submit.disabled = !form.elements.consent.checked || !form.elements.portalConsent?.checked; };
            form.elements.consent.onchange = syncConsent;
            if (form.elements.portalConsent) form.elements.portalConsent.onchange = syncConsent;
            syncConsent();
          } else submit.disabled = false;
        }
        return;
      }
      let flow = config.flow;
      if (!flow) flow = (await post("/api/line/flows", { purpose: "login", orgId: config.orgId, persona: config.persona, ...(config.returnPath ? { returnPath: config.returnPath } : {}) })).flow;
      const result = await post("/api/line/session", { flow, idToken: liff.getIDToken() });
      reportFriendship(flow);
      if (result.next) await confirmSession();
      next(result.next || "/login");
    } catch (error) { if (config.purpose !== "login" || !signedInAsOther(error?.message)) showError(error); }
  }

  async function vendor(config) {
    // VEN-31 first binding requires state/nonce/PKCE even inside a LIFF host.
    if (config.vendorMatch) {
      try {
        let flow = config.flow;
        if (!flow) {
          const response = await fetch("/api/line/flows", { method: "POST", credentials: "same-origin", cache: "no-store",
            headers: { "Content-Type": "application/json" }, body: JSON.stringify({ purpose: "login", persona: "vendor", orgId: config.orgId, vendorMatch: "true", csrf: config.csrf }) });
          if (!response.ok) throw new Error("unavailable");
          flow = (await response.json()).flow;
        }
        startOAuth(flow);
      } catch {
        // A failure before any flow exists lands on the static V-LINK error; its retry restarts this same org entry.
        location.assign("/v/link?error=1" + (config.flow ? "" : "&org=" + encodeURIComponent(config.orgId)));
      }
      return;
    }
    // Exactly the landings /api/line/session can return for a vendor flow: job claim, return path
    // (/vendor-account or /v/liff), or the vendor consent entry wrapping either return path.
    const landings = ["/v/liff/job", "/vendor-account", "/v/liff", "/consent?next=%2Fvendor-account", "/consent?next=%2Fv%2Fliff"];
    if (!sdk) {
      // No LIFF SDK: start the WEB OAuth redirect from an existing or freshly minted login flow.
      try {
        if (config.flow) { if (!config.verified) startOAuth(config.flow); return; }
        if (config.orgId) {
          const response = await fetch("/api/line/flows", { method: "POST", credentials: "same-origin", cache: "no-store",
            headers: { "Content-Type": "application/json" }, body: JSON.stringify({ purpose: "login", orgId: config.orgId, persona: config.persona, ...(config.returnPath ? { returnPath: config.returnPath } : {}), csrf: config.csrf }) });
          if (response.ok) { const flow = (await response.json()).flow; if (flow) startOAuth(flow); }
        }
      } catch { /* Existing Email entry remains available; no tokens enter URLs/storage/logs. */ }
      return;
    }
    try {
      await init(config);
      // SDK redirect processing must finish before the URL is normalized to the opaque flow/org hint.
      const redirect = location.pathname + (config.flow ? "?flow=" + encodeURIComponent(config.flow) : config.orgId ? "?org=" + encodeURIComponent(config.orgId) : "");
      if (config.unified) cleanLineAppQuery(config, sdk.isLoggedIn()); else history.replaceState(null, "", redirect);
      if (!sdk.isLoggedIn() && config.unified) { goToLine(sdk, unifiedRedirect(config)); return; }
      if (!sdk.isLoggedIn()) { sdk.login({ redirectUri: location.origin + redirect }); return; }
      const post = async (path, value) => {
        const response = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
        if (!response.ok) throw new Error(response.status === 409 ? (await response.json().catch(() => null))?.error : "authentication_required");
        return response.json();
      };
      const flow = config.flow || (await post("/api/line/flows", { purpose: "login", orgId: config.orgId, persona: config.persona, ...(config.returnPath ? { returnPath: config.returnPath } : {}), csrf: config.csrf })).flow;
      const result = await post("/api/line/session", { flow, idToken: sdk.getIDToken(), csrf: config.csrf });
      reportFriendship(flow);
      if (landings.includes(result.next) || handoffReturnPath(config.persona, result.next)) {
        if (config.unified && result.next !== "/v/liff/job" && !(await fetch("/api/line/links", { credentials: "same-origin", cache: "no-store" })).ok) throw new Error("unavailable");
        location.assign(result.next);
      } else if (config.unified && result.next && (await fetch("/api/line/links", { credentials: "same-origin", cache: "no-store" })).ok) {
        location.assign(signedInLanding(config.persona, result.next));
      } else if (config.unified) throw new Error("unavailable"); // This LINE account has no way in here.
    } catch (error) { if (!signedInAsOther(error?.message)) showLineStatus(document.getElementById("line-status"), error); } // Beside it stands the way by Email.
  }

  async function owner(config) {
    try {
      const post = async function (path, body) {
        const response = await fetch(path, { method: "POST", credentials: "same-origin",
          headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        if (!response.ok) {
          if (response.status === 409) throw new Error((await response.json().catch(() => null))?.error);
          return null;
        }
        return response.json();
      };
      const navigate = function (result) {
        if (config.unified) { if (result?.next) location.assign(signedInLanding(config.persona, result.next)); return; }
        if (result && typeof result.next === "string" &&
            (/^\/(t|o\/statements|vendor-account)$/.test(result.next) ||
             /^\/consent(?:\/portal)?\?next=%2F(?:t|o%2Fstatements|vendor-account)$/.test(result.next) || handoffReturnPath(config.persona, result.next))) {
          location.assign(result.next);
        }
      };
      const buttons = !config.unified && document.querySelectorAll ? document.querySelectorAll("[data-line-portal]") : [];
      for (const button of buttons) button.addEventListener("click", async function () {
        button.disabled = true;
        try {
          navigate(await post("/api/line/portal", { orgId: button.dataset.lineOrg, persona: button.dataset.linePortal, csrf: config.csrf }));
        } catch {
          // Keep the existing Email entry available after cookie/network failure.
        } finally { button.disabled = false; }
      });
      // An existing account can select its portal without another SDK login.
      if (buttons.length) return;
      if (!sdk) {
        // No LIFF SDK: owner login via the WEB OAuth redirect.
        if (config.flow) { if (!config.verified) startOAuth(config.flow); return; }
        if (config.orgId) {
          const flow = await post("/api/line/flows", { purpose: "login", orgId: config.orgId, persona: config.persona, ...(config.returnPath ? { returnPath: config.returnPath } : {}), csrf: config.csrf });
          if (flow && flow.flow) startOAuth(flow.flow);
        }
        return;
      }
      await init(config);
      const entry = location.pathname + (config.flow ? "?flow=" + encodeURIComponent(config.flow) : handoffReturnPath(config.persona, config.returnPath) ? "?org=" + encodeURIComponent(config.orgId) + "&next=" + encodeURIComponent(config.returnPath) : "");
      if (config.unified) cleanLineAppQuery(config, sdk.isLoggedIn()); else history.replaceState(null, "", entry);
      if (!sdk.isLoggedIn()) {
        if (config.unified) goToLine(sdk, unifiedRedirect(config)); else sdk.login({ redirectUri: location.origin + entry });
        return;
      }
      const flow = config.flow ? { flow: config.flow } : await post("/api/line/flows", {
        purpose: "login", orgId: config.orgId, persona: config.persona, ...(config.returnPath ? { returnPath: config.returnPath } : {}), csrf: config.csrf
      });
      const result = flow && await post("/api/line/session", { flow: flow.flow, idToken: sdk.getIDToken(), csrf: config.csrf });
      if (!result) throw new Error("unavailable");
      reportFriendship(flow.flow);
      // Server and client allowlists apply; never copy tokens to navigation or storage.
      if (config.unified && !(result.next && (await fetch("/api/line/links", { credentials: "same-origin", cache: "no-store" })).ok)) throw new Error("unavailable");
      navigate(result);
    } catch (error) { if (!signedInAsOther(error?.message)) showLineStatus(document.getElementById("line-status"), error); } // Beside it stands the way by Email.
  }
}

/** OWN-37-AC4 / TEN-60-AC8: a join that came with a pending signing lands on that signing, with or without the consent page. */
function signingLanding(persona, value) {
 const own = path => persona === "tenant" ? new RegExp(`^/t/lease/signing\\?caseId=${uuid}&versionId=${uuid}$`).test(path) : persona === "owner" && new RegExp(`^/o/leases/${uuid}/esign$`).test(path);
 if (typeof value !== "string") return false;
 if (own(value)) return true;
 const inner = /^\/consent\/portal\?next=([^&]+)(?:&v=3)?$/.exec(value)?.[1];
 try { return !!inner && own(decodeURIComponent(inner)); } catch { return false; }
}
/** No cross-portal landing, even if a malformed server response reaches the adapter. */
function lineLandingAllowed(persona, value) {
 const landings = persona === "tenant" ? ["/t", "/t/liff", "/t/notifications"] : persona === "owner" ? ["/o/statements", "/o/liff", "/o/notifications"] : persona === "vendor" ? ["/vendor-account", "/v/liff", "/v/liff/job"] : [];
 if (value === "/login" || landings.includes(value) || signingLanding(persona, value) || handoffReturnPath(persona, value)) return true;
 const prefix = persona === "vendor" ? "/consent?next=" : "/consent/portal?next=";
 return landings.some(path => value === prefix + encodeURIComponent(path) || (persona !== "vendor" && value === prefix + encodeURIComponent(path) + "&v=3"));
}
/** The person IS signed in here. An address this page does not know leads to their own start page, never to
 * "sign in again" and never to that address. Tenant and owner start pages check the session and the terms
 * themselves; the vendor's does not ask for the terms, so a vendor goes through the terms page, which forwards when they are current. */
function signedInLanding(persona, value) {
 if (lineLandingAllowed(persona, value)) return value;
 return persona === "tenant" ? "/t" : persona === "owner" ? "/o/statements" : "/consent?next=%2Fvendor-account";
}
/** A known flow can retain the existing web OAuth path when the SDK is unavailable.
 * Pending SDK state and bare discovery must not resume as web OAuth. */
async function resumeUnifiedFlow(config, slot) {
 const url = new URL(location.href);
 if (slot) {
  if (url.search !== "?join=" + slot) return null;
 } else if ([...url.searchParams.keys()].some(key => key.startsWith("liff.")) || !/^[\w-]{43}$/.test(url.searchParams.get("flow") || "")) return null;
 const response = await fetch("/api/line/entry", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" },
  ...(slot ? phonePostOptions("line-" + slot) : {}), body: JSON.stringify({ query: url.search, csrf: config.csrf, ...(config.alias ? { alias: config.alias } : {}) }) });
 if (slot && (response.status === 429 || response.status >= 500)) throw new Error("line_unavailable");
 if (!response.ok) return null;
 const result = await response.json(), panel = document.getElementById("line-panel");
 if (result.kind !== "portal" || !["tenant", "owner", "vendor"].includes(result.config?.persona) || !panel || typeof result.panel !== "string" || /<script\b/i.test(result.panel)) return null;
 panel.innerHTML = result.panel;
 return { ...result.config, unified: true };
}

/** PLT-59 AC1–AC6: explicit sends only; both OAuth and LIFF use the verified server flow. */
function runInviteEmailCode(config) {
 let busy = false, timer;
 const node = id => document.getElementById(id);
 const form = node("line-confirm"), submit = node("line-submit"), send = node("plt59-send");
 function sync() {
  if (submit) submit.disabled = busy || !form.elements.consent.checked || !form.elements.portalConsent?.checked || !/^\d{6}$/.test(form.elements.emailCode.value)
   || !!form.elements.secondFactor && !/^\d{6}$/.test(form.elements.secondFactor.value);
  if (send) {
   const seconds = Math.max(0, Math.ceil(((config.emailCode?.resendAt || 0) - Date.now()) / 1000));
   send.disabled = busy || config.emailCode?.state === "send_locked" || config.emailCode?.resendBlocked === true || seconds > 0;
   send.textContent = seconds ? `重新寄送（${seconds} 秒後）` : config.emailCode?.state === "send" ? "寄送驗證碼" : "重新寄送驗證碼";
  }
 }
 async function post(fields) {
  const res = await fetch("/api/line/invites/accept", { method: "POST", credentials: "same-origin", cache: "no-store", ...phonePostOptions(config.flow),
   headers: { "Content-Type": "application/json" }, body: JSON.stringify({ flow: config.flow, csrf: config.csrf, ...fields }) });
  const result = await res.json();
  if (!res.ok) throw lineResponseError(result);
  return result;
 }
 function reload() {
  location.assign(config.unified ? unifiedRedirect(config) : location.pathname + "?flow=" + encodeURIComponent(config.flow)); }
 function install(result) {
  const root = node("plt59-join-panel");
  if (!root || typeof result.panel !== "string" || /<script\b/i.test(result.panel)) throw new Error("line_unavailable");
  if (timer) clearInterval(timer);
  root.outerHTML = result.panel;
  runInviteEmailCode({ ...config, emailCode: result.emailCode });
 }
 async function work(task) {
  if (busy) return;
  busy = true; sync();
  try { await task(); }
  catch (error) {
   if (askTermsAgain(config, form, error.terms) || recoverPhoneJoin(config.flow, error)) return;
   if (error.message === "flow_expired") { reload(); return; }
   if (["code_locked", "send_locked", "code_expired", "resend_wait"].includes(error.message)) {
    try { install(await post({ emailAction: "view", emailError: error.message })); } catch (error) {
     if (recoverPhoneJoin(config.flow, error)) return;
     if (error.message === "flow_expired") reload(); else showLineStatus(node("line-status"), error);
    }
   } else if (error.message === "code_wrong") {
    const message = node("plt59-code-error"); message.textContent = "驗證碼不正確，請再試一次。"; message.hidden = false;
   } else showLineStatus(node("line-status"), error);
  } finally { busy = false; sync(); }
 }
 if (send) send.onclick = () => { if (!send.disabled) return work(async () => install(await post({ emailAction: "send" }))); };
 const notMine = node("plt59-not-mine");
 if (notMine) notMine.onclick = () => { node("plt59-send-actions").hidden = true; node("plt59-correct-email").hidden = false; };
 const restart = node("plt59-restart");
 if (restart) restart.onclick = () => work(async () => { const result = await post({ emailAction: "restart" }); startOAuth(result.flow); });
 if (form) {
  form.elements.consent.onchange = sync; form.elements.portalConsent.onchange = sync; form.elements.emailCode.oninput = sync;
  if (form.elements.secondFactor) form.elements.secondFactor.oninput = sync;
  form.onsubmit = event => {
   event.preventDefault(); sync(); if (submit.disabled) return;
   return work(async () => {
    const result = await post({ emailCode: form.elements.emailCode.value, secondFactor: form.elements.secondFactor?.value, consentTextKey: "line.binding.v1", portalConsent: "true", shownTerms: form.elements.shownTerms?.value });
    form.elements.emailCode.value = ""; if (form.elements.secondFactor) form.elements.secondFactor.value = "";
    if (!result.next) throw new Error("line_unavailable");
    if (!(await fetch("/api/line/links", { credentials: "same-origin", cache: "no-store" })).ok) throw new Error("line_unavailable");
    location.assign(signedInLanding(config.persona, result.next));
   });
  };
 }
 sync(); if (send) timer = setInterval(sync, 1000);
}

/** Nothing was saved: the texts are other ones now, or the page didn't say which it showed. Everything stays in place but
 * the tick, and the next click names the current texts. A panel of an earlier release has no room for that: load it anew. */
function askTermsAgain(config, form, terms) {
 if (!terms) return false;
 const { portalConsent, shownTerms } = form?.elements ?? {}, sentence = document.getElementById("line-terms-changed");
 if (!portalConsent || !shownTerms || !sentence) { location.reload(); return true; }
 shownTerms.value = terms.shown;
 portalConsent.checked = false;
 portalConsent.onchange?.();
 sayTermsChanged(form, sentence, terms.change);
 return true;
}
function sayTermsChanged(form, sentence, change) {
 for (const id of ["line-consent-missing", "line-status", "plt59-code-error"]) { const other = document.getElementById(id); if (other) other.hidden = true; }
 // Screen readers read an alert when its text is put in.
 sentence.textContent = sentence.dataset[change] ?? sentence.dataset.unknown;
 sentence.hidden = false;
 form.elements.portalConsent.addEventListener("change", () => { sentence.hidden = true; }, { once: true });
}

function lineResponseError(result) {
 const error = new Error(result?.error || "line_unavailable");
 if (["contact_company", "cannot_join", "join_by_email", "staff_account", "staff_line"].includes(result?.error) && typeof result.company === "string") error.company = result.company;
 if (/^line-[a-f0-9]{24}$/.test(result?.way)) error.way = result.way;
 if (result?.linked === true) error.linked = true;
 if (result?.error === "terms_changed" && /^[0-9a-f]{64}\.[0-9a-f]{64}$/.test(result.terms?.shown)) error.terms = result.terms;
 return error;
}
/** Nothing else on this card can help: only the sentence and the way to Email stay. */
function onlyEmailWay(status) {
 for (const part of status.parentElement?.children ?? []) if (part !== status) part.hidden = part.id !== "line-email-way";
}
function showLineStatus(status, error) {
 if (!status) return;
 const copy = status.dataset;
 if (error?.message === "join_by_email" && copy?.byEmail) {
  status.textContent = copy.byEmail;
  // Inside LINE the page has no address of the invitation until this answer brings one.
  if (!document.getElementById("line-email-way") && error.way) {
   const way = document.createElement("a");
   way.id = "line-email-way"; way.className = "inv-v3-btn pri"; way.href = "/accept/" + error.way + "?mode=create"; way.textContent = copy.emailWay;
   status.after(way);
  }
  onlyEmailWay(status);
 } else if (["contact_company", "join_by_email"].includes(error?.message) && error.company?.trim() && copy?.contactCompany) {
  status.textContent = copy.contactCompany.replace("{company}", () => error.company);
 } else if (error?.message === "staff_line" && error.linked && copy?.staffLinked) {
  status.textContent = copy.staffLinked;
  onlyEmailWay(status);
 } else if (["cannot_join", "staff_account", "staff_line"].includes(error?.message) && error.company?.trim() && copy?.cannotJoin) {
  status.textContent = ({ staff_account: copy.staffAccount, staff_line: copy.staffLine }[error.message] || copy.cannotJoin).replace("{company}", () => error.company);
  // Nothing on this card can help.
  for (const part of status.parentElement?.children ?? []) if (part !== status) part.hidden = true;
 } else if (error?.message === "password_wrong" && copy?.passwordWrong) status.textContent = copy.passwordWrong;
 else if (error?.message === "identity_conflict" && error.linked && copy?.otherAccount) status.textContent = copy.otherAccount;
 else if (error?.message === "identity_conflict" && error.linked && copy?.linked) {
  status.textContent = copy.linked;
  onlyEmailWay(status);
 } else if (error?.message === "rate_limited" && copy?.wait) status.textContent = copy.wait;
 else if (copy?.unavailable) status.textContent = copy.unavailable;
 status.hidden = false;
}
