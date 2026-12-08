import { readFileSync } from "node:fs";

// Match individual values, not the remainder of an inspected pg error object.
// In particular code: '23505' is SQLSTATE, not an OAuth authorization code.
const credential = /\b(?:set-cookie|cookie|authorization|password|passwd|secret|token|nonce|state|flow|condola_[\w-]+|[\w-]+[_-](?:password|secret|token|nonce|state|code|cookie)|(?:id|access|refresh|invite|session|client)[Tt]oken|clientSecret|inviteToken|authCode|lineCode|lineState|code)(?:[_-][\w-]+)?["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\[[^\]\r\n]*\]|[^\s,}\]\"']+)/gi;
const diagnosticIdentifier = /\b(?:routine|table|column|constraint|key)["']?\s*:\s*['"]?[a-z_][a-z0-9_.]{0,62}['"]?/gi;
const opaque = /\b[A-Za-z0-9_-]{32,}(?:\.[A-Za-z0-9_-]+)*/g;

// Local evidence must not retain credential-bearing URLs, headers or values.
export function safeDiagnostic(value) {
  return String(value)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .map(line => {
      const cleaned = line
        .replace(/(?:postgres(?:ql)?:\/\/)[^\s"'<>]+/gi, "[redacted database URL]")
        .replace(/\/accept\/[^\s"'<>?#]+/g, "/accept/[redacted]")
        .replace(/\?[^\s"'<>},\]]*/g, "[query redacted]")
        .replace(/\b(Bearer|Basic)\s+[^\s,"'<>]+/gi, "$1 [redacted]")
        // Raw header lines may hold several cookie pairs; suppress all values.
        .replace(/^([\s\w[\]-]*\b(?:set-cookie|cookie|authorization)\s*:)\s*.+$/i, "$1 [redacted]")
        .replace(credential, field => {
          if (/^code["']?\s*:\s*['"]?(?:[0-9A-Z]{5}|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_[A-Z_]+)['"]?$/.test(field)) return field;
          return field.replace(/([:=]\s*).+$/, "$1[redacted]");
        });
      // Long pg identifiers are diagnostic, not opaque credentials. Preserve
      // only explicitly named identifier values; still scan all message text.
      let result = "", offset = 0;
      for (const match of cleaned.matchAll(diagnosticIdentifier)) {
        result += cleaned.slice(offset, match.index).replace(opaque, "[redacted value]") + match[0];
        offset = match.index + match[0].length;
      }
      return result + cleaned.slice(offset).replace(opaque, "[redacted value]");
    })
    .join("\n");
}

/** Do not retain credential-bearing selectors or fragments in probe evidence.
 * @param {string} raw */
export function safeFinalUrl(raw) {
  const url = new URL(raw);
  const keys = new Set(["handoff", "flow", "state", "code", "token", "id_token", "liffClientId", "liffRedirectUri", "error", "error_description", "friendship_status_changed",
    "invite", "session", "nonce", "access_token", "refresh_token"]);
  // set replaces all occurrences of the key, including repeated values.
  for (const key of [...url.searchParams.keys()]) {
    if (key.startsWith("liff.") || keys.has(key)) url.searchParams.set(key, "[redacted]");
  }
  url.hash = "";
  if (url.pathname.startsWith("/accept/")) url.pathname = "/accept/[redacted]";
  return safeDiagnostic(url.toString());
}

export function readServerLog() {
  const text = readFileSync("test-results/plt59-dev-server.log", "utf8");
  // No phantom trailing line; indexes correspond to nl -ba output.
  return text.replace(/\n$/, "").split("\n");
}

/** Copy exact numbered, already-redacted server log lines, including multi-line pg metadata. */
export function serverLogReport(lines, afterLine, testStartAfterLine = afterLine) {
  const fullReloads = [], serverErrors = [], signOutRequests = [];
  for (let i = afterLine; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes("Fast Refresh had to perform a full reload")) fullReloads.push({ line: i + 1, text: line });
    if (i < testStartAfterLine) continue;
    if (/\bPOST \/api\/auth\/sign-out(?:\[query redacted\])? \d{3}\b/.test(line)) signOutRequests.push({ line: i + 1, text: line });
    if (!/\bdatabase failed\b/.test(line)) continue;
    const entry = { line: i + 1, lines: [line] };
    // Node's inspect prints either a one-line object or indented fields and a
    // closing brace on separate lines. Do not swallow the next log event.
    if (line.includes("{") && !/\}\s*$/.test(line)) {
      for (let j = i + 1; j < lines.length && /^\[(?:stdout|stderr)\] (?:\s+|\})/.test(lines[j]); j++) {
        entry.lines.push(lines[j]);
        if (/^\[(?:stdout|stderr)\] \}/.test(lines[j])) break;
      }
    }
    serverErrors.push(entry);
  }
  return { fullReloads, serverErrors, signOutRequests };
}

// Build a fresh Error tree: never expose Playwright's original stack, cause,
// matcherResult, or other properties to the reporter. Bound nested causes too.
/** @param {unknown} value */
export function safeSpecError(value, depth = 0) {
  const original = value instanceof Error ? value : null;
  const message = safeDiagnostic(original ? original.message : value);
  if (depth < 3 && original?.cause !== undefined) {
    return new Error(message, { cause: safeSpecError(original.cause, depth + 1) });
  }
  return new Error(message);
}
