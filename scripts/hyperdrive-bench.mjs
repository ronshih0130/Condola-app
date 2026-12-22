// Node 20. The label describes the operator's deployment and never changes it.
import { Console } from "node:console";
import { pathToFileURL } from "node:url";

const samples = 50;
const skipped = {
  route: "POST /api/line/webhook",
  reason: "Requires a channel-specific signing secret. No signed staging fixture is available.",
};

// Never include transport exceptions, response bodies, redirect URLs or environment values in output.
class BenchError extends Error {}

function stagingOrigin(base) {
  let url;
  try { url = new URL(base); } catch { throw new BenchError("Set BASE_URL to the HTTPS staging origin."); }
  if (!url.hostname.includes("staging") || url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new BenchError("Refusing BASE_URL. Expected an HTTPS origin with staging in its hostname.");
  }
  return url.origin;
}

async function login(send, email, password) {
  const page = await send("/login");
  const form = page.body.match(/<form\b[^>]*>[\s\S]*?<\/form>/gi)?.find(html => html.includes('data-testid="login-email"'));
  // Use the deployed action ID from the email form, never a local build's ID or the LINE button.
  const action = form?.match(/<input\b[^>]*\bname="(\$ACTION_ID_[a-f0-9]+)"/i)?.[1];
  if (!action) throw new BenchError("Email login form unavailable.");
  const fields = new FormData();
  fields.set(action, "");
  fields.set("email", email);
  fields.set("password", password);
  fields.set("next", "");
  const { headers } = await send("/login", { method: "POST", body: fields }, 303);
  // Also support a staging deployment from before the cookie namespace change.
  const lines = headers.getSetCookie();
  const cookie = (lines.find(line => line.startsWith("staging_condola_session=")) ??
    lines.find(line => line.startsWith("condola_session=")))?.split(";")[0];
  if (!cookie || !cookie.slice(cookie.indexOf("=") + 1)) throw new BenchError("Login failed. Check the synthetic accounts and MFA.");
  return cookie;
}

function reminderValue(html) {
  const button = html.match(/<button\b[^>]*>/gi)?.find(tag =>
    tag.includes('data-block="me"') && tag.includes('data-field="leaseExpiry"'));
  const value = button?.match(/aria-checked="(true|false)"/)?.[1];
  if (!value) throw new BenchError("Personal reminder switch unavailable. Check brand_v3 and manager access.");
  return value === "true";
}

export async function benchmark(mode, env, fetchRequest = fetch) {
  const origin = stagingOrigin(env.BASE_URL);
  if (!["off", "on"].includes(mode)) throw new BenchError("Use --mode off or --mode on.");
  for (const name of ["DEMO_MANAGER_EMAIL", "DEMO_TENANT_EMAIL", "DEMO_PASSWORD"]) {
    if (!env[name]) throw new BenchError(`Missing ${name}.`);
  }
  if (env.DEMO_MANAGER_EMAIL === env.DEMO_TENANT_EMAIL) throw new BenchError("Use distinct synthetic personas.");

  async function send(path, options = {}, expected = 200) {
    const start = performance.now();
    try {
      const response = await fetchRequest(origin + path, {
        ...options, headers: { origin, ...options.headers }, redirect: "manual", signal: AbortSignal.timeout(30_000),
      });
      const body = await response.text();
      const elapsed = performance.now() - start;
      if (response.status !== expected) throw new BenchError(`${path} returned HTTP ${response.status}. Check login, consent and permissions.`);
      return { body, elapsed, headers: response.headers };
    } catch (error) {
      if (error instanceof BenchError) throw error;
      throw new BenchError(`Request failed for ${path}.`);
    }
  }

  const manager = await login(send, env.DEMO_MANAGER_EMAIL, env.DEMO_PASSWORD);
  const tenant = await login(send, env.DEMO_TENANT_EMAIL, env.DEMO_PASSWORD);
  const results = [];
  async function measure(route, request) {
    const times = [];
    for (let i = 0; i < samples; i++) times.push(await request());
    times.sort((a, b) => a - b);
    const percentile = p => Number(times[Math.ceil(p * times.length) - 1].toFixed(2));
    results.push({ route, n: times.length, p50_ms: percentile(0.50), p95_ms: percentile(0.95) });
  }

  for (const [path, cookie, marker] of [
    ["/m/tenants", manager, /data-testid="v3-tenant-list"/],
    ["/t", tenant, /data-testid="(tenant-home-v3|rent-due-notice|unsigned-rent-note|lease-picker)"/],
    ["/m/payments", manager, /data-testid="money-v3"/],
  ]) {
    await measure(`GET ${path}`, async () => {
      const { body, elapsed } = await send(path, { headers: { cookie } });
      if (!marker.test(body) || /NEXT_REDIRECT|data-testid="money-(bills|reports)-unavailable"/.test(body)) {
        throw new BenchError(`Unexpected page for ${path}. Check synthetic data, consent, brand_v3 and access.`);
      }
      return elapsed;
    });
  }

  let value;
  await measure("GET /m/notify", async () => {
    const { body, elapsed } = await send("/m/notify", { headers: { cookie: manager } });
    value = reminderValue(body);
    return elapsed;
  });
  await measure("POST /api/notify-settings", async () => {
    const { body, elapsed } = await send("/api/notify-settings", {
      method: "POST", headers: { cookie: manager, "content-type": "application/json" },
      body: JSON.stringify({ block: "me", field: "leaseExpiry", value }),
    });
    const saved = JSON.parse(body);
    if (saved?.block !== "me" || saved.toggles?.leaseExpiry !== value) throw new BenchError("Reminder save not confirmed.");
    return elapsed;
  });
  return { mode, results, skipped: [skipped] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const mode = process.argv.length === 4 && process.argv[2] === "--mode" ? process.argv[3] : undefined;
    const report = await benchmark(mode, process.env);
    console.log(JSON.stringify(report));
    console.error(`Skipped ${skipped.route}. ${skipped.reason}`);
    new Console(process.stderr).table(report.results);
  } catch (error) {
    console.error(error instanceof BenchError ? error.message : "Benchmark failed. Check the staging configuration and responses.");
    process.exitCode = 1;
  }
}
